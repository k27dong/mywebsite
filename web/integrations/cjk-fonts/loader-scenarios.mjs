import { spawn } from "node:child_process"
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { createInterface } from "node:readline"
import { parseArgs } from "node:util"

import { launchChrome, serveDir } from "./cdp.mjs"
import { LOADER_CONSTANTS } from "./faces.ts"

const USAGE =
  "usage: node --experimental-strip-types loader-scenarios.mjs <dir or base URL> <page A> <page B> <page C> [--only 1,2,…] [--browser chrome|safari]"
const RECORD_KEY = "cjk-fonts:v1"
const C = LOADER_CONSTANTS
const PHONE = { width: 390, height: 844, mobile: true }
const DESKTOP = { width: 1440, height: 900, mobile: false }
const HOLD_MS = 2000
// How long after T its fallback may start: timer and request latency, far below HOLD_MS.
const TIMER_SLACK_MS = 200
const CHROME_ONLY = new Set([4, 5, 8, 9, 10, 13, 14])
const LOADER = await readFile(new URL("./loader.js", import.meta.url), "utf8")
// T comes from the loader itself, so the checks follow it when it changes.
const CACHED_FONT_TIMEOUT_MS = Number(LOADER.match(/CACHED_FONT_TIMEOUT_MS = (\d+)/)?.[1])
if (!CACHED_FONT_TIMEOUT_MS) throw new Error("loader.js sets no CACHED_FONT_TIMEOUT_MS")

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const kindOf = (path) =>
  path.includes("/cjk-page-")
    ? "page"
    : path.includes("/cjk-site-")
      ? "site"
      : path.includes("/cjk-manifest.")
        ? "manifest"
        : null
const unique = (list) => [...new Set(list)]
const sameSet = (a, b) => unique(a).length === unique(b).length && a.every((x) => b.includes(x))
const show = (value) => JSON.stringify(value)
const canonical = (value) =>
  value && typeof value === "object"
    ? Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((k) => [k, canonical(value[k])]),
      )
    : value
const facesOf = (contract) =>
  unique([...Object.keys(contract.page.mobile), ...Object.keys(contract.page.desktop)])
const bucketOf = (state) => (state.mobile ? "mobile" : "desktop")
const otherBucket = (bucket) => (bucket === "mobile" ? "desktop" : "mobile")
const recordedFaces = (record, contract) =>
  Object.keys(record ?? {}).filter((id) => record[id] === contract.site[id])

// Runs in the page, which cannot import: everything it needs comes in through `faces`.
function helpers(faces) {
  const families = new Set(Object.values(faces).map((f) => f.family))
  const faceOf = (fontFamily, fontWeight) => {
    const family = fontFamily
      .split(",")
      .map((name) => name.trim().replace(/^["']|["']$/g, ""))
      .find((name) => families.has(name))
    if (!family) return null
    const candidates = Object.keys(faces).filter((id) => faces[id].family === family)
    if (candidates.length === 1) return candidates[0]
    const w = Number(fontWeight)
    const by = (pick, direction) =>
      candidates
        .filter((id) => pick(Number(id)))
        .sort((x, y) => direction * (Number(x) - Number(y)))
    const order =
      w >= 400 && w <= 500
        ? [...by((x) => x >= w && x <= 500, 1), ...by((x) => x < w, -1), ...by((x) => x > 500, 1)]
        : w < 400
          ? [...by((x) => x <= w, -1), ...by((x) => x > w, 1)]
          : [...by((x) => x >= w, 1), ...by((x) => x < w, -1)]
    return order[0]
  }
  // Built pages may write a link's href percent-encoded or not, so links are found by path.
  const linkTo = (path) => {
    const link = [...document.querySelectorAll("a[href]")].find(
      (a) => a.origin === location.origin && decodeURI(a.pathname) === decodeURI(path),
    )
    if (!link) throw new Error(`no link to ${path} on ${location.pathname}`)
    return link
  }
  const isHan = (char) => {
    const cp = char.codePointAt(0)
    return (
      /\p{Script=Han}/u.test(char) ||
      (cp >= 0x3000 && cp <= 0x303f) ||
      (cp >= 0xff00 && cp <= 0xffef)
    )
  }
  return {
    state(mobileMedia, recordKey) {
      let record
      try {
        record = JSON.parse(localStorage.getItem(recordKey)) || {}
      } catch (error) {
        record = null
      }
      return {
        path: location.pathname,
        mobile: matchMedia(mobileMedia).matches,
        record,
        styles: [...document.querySelectorAll("style[data-cjk-face]")].map((s) => ({
          face: s.dataset.cjkFace,
          media: s.media,
        })),
        preloads: [...document.querySelectorAll('link[rel="preload"][as="font"]')].map((l) =>
          l.getAttribute("href"),
        ),
        fonts: [...document.fonts].map((f) => ({
          family: f.family.replace(/^["']|["']$/g, ""),
          weight: f.weight,
          status: f.status,
        })),
      }
    },
    fontsBusy() {
      document.body.getBoundingClientRect()
      return (
        document.fonts.status === "loading" ||
        [...document.fonts].some((f) => f.status === "loading")
      )
    },
    widths() {
      const out = []
      for (const el of document.querySelectorAll("[data-probe]")) {
        const style = getComputedStyle(el)
        const size = parseFloat(style.fontSize)
        const face = faceOf(style.fontFamily, style.fontWeight)
        const text = el.firstChild
        const range = document.createRange()
        for (let i = 0; i < text.data.length; i++) {
          range.setStart(text, i)
          range.setEnd(text, i + 1)
          out.push({ face, chars: text.data[i], em: range.getBoundingClientRect().width / size })
        }
      }
      return out
    },
    addProbes() {
      const groups = new Map()
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const el = node.parentElement
        if (!el || el.closest("script, style, template, noscript, [data-cjk-probe]")) continue
        const han = [...node.data].filter(isHan)
        if (!han.length) continue
        const style = getComputedStyle(el)
        const face = faceOf(style.fontFamily, style.fontWeight)
        if (!face) continue
        const key = [style.fontFamily, style.fontWeight, style.fontStyle].join("|")
        if (!groups.has(key)) groups.set(key, { face, style, chars: new Set() })
        for (const char of han) groups.get(key).chars.add(char)
      }
      const out = []
      for (const { face, style, chars } of groups.values()) {
        const probe = document.createElement("span")
        probe.dataset.cjkProbe = face
        probe.style.cssText = "position:absolute;left:-10000px;top:0;white-space:nowrap"
        probe.style.fontFamily = style.fontFamily
        probe.style.fontWeight = style.fontWeight
        probe.style.fontStyle = style.fontStyle
        probe.textContent = [...chars].join("")
        document.body.append(probe)
        out.push({ face, chars: probe.textContent })
      }
      return out
    },
    dropProbes() {
      for (const probe of document.querySelectorAll("[data-cjk-probe]")) probe.remove()
    },
    async beforeSwap(path) {
      const html = await (await fetch(path)).text()
      const next = new DOMParser().parseFromString(html, "text/html")
      const event = new Event("astro:before-swap")
      event.newDocument = next
      document.dispatchEvent(event)
      window.cjkNextDocument = next
      return [...next.querySelectorAll("style[data-cjk-face]")].map((s) => ({
        face: s.dataset.cjkFace,
        media: s.media,
      }))
    },
    // The fixtures carry no ClientRouter, so this does to the head and body what its swap does.
    swap(path) {
      const next = window.cjkNextDocument
      for (const el of [...document.head.children]) {
        const kept =
          el.tagName === "STYLE"
            ? [...next.head.querySelectorAll("style")].find((s) => s.textContent === el.textContent)
            : el.matches('link[rel="preload"][as="font"]')
              ? next.head.querySelector(
                  `link[rel="preload"][as="font"][href="${el.getAttribute("href")}"]`,
                )
              : null
        if (kept) kept.remove()
        else el.remove()
      }
      document.head.append(...next.head.children)
      document.body.replaceWith(document.adoptNode(next.body))
      history.pushState(null, "", path)
    },
    countPageLoads() {
      if (!("cjkPageLoads" in window)) {
        document.addEventListener("astro:page-load", () => window.cjkPageLoads++)
      }
      window.cjkPageLoads = 0
    },
    pageLoads: () => window.cjkPageLoads ?? 0,
    center(path) {
      const link = linkTo(path)
      link.scrollIntoView({ block: "center" })
      const rect = link.getBoundingClientRect()
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
    },
    click(path) {
      linkTo(path).click()
    },
    history(step) {
      history.go(step)
    },
    async setRecord(record, recordKey, warm) {
      for (const url of warm) await (await fetch(url)).arrayBuffer()
      const stored = JSON.parse(localStorage.getItem(recordKey)) || {}
      localStorage.setItem(recordKey, JSON.stringify(Object.assign(stored, record)))
    },
  }
}

const callExpression = (name, args) =>
  `(${helpers})(${JSON.stringify(C.faces)}).${name}(...${JSON.stringify(args)})`

const once = (page, event, ms = 30000) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      off()
      reject(new Error(`timed out waiting for ${event}`))
    }, ms)
    const off = page.on(event, (params) => {
      clearTimeout(timer)
      off()
      resolve(params)
    })
  })

const chromeRequest = (r) => ({
  path: new URL(r.url).pathname,
  start: r.timestamp * 1000,
  end: r.finished != null ? r.finished * 1000 : r.failed ? r.failed.timestamp * 1000 : null,
  // The loader cancels the body of its cache check once the response is in.
  ok: r.status >= 200 && r.status < 300 && (!r.failed || r.failed.canceled),
  failed: r.failed?.error ?? null,
  cached: r.fromDiskCache || r.fromMemoryCache,
  priority: r.initialPriority,
  preload: r.isLinkPreload,
  bytesBefore: (t) =>
    r.chunks.filter((c) => c.timestamp * 1000 < t).reduce((n, c) => n + c.bytes, 0),
})

function chromeSession(base) {
  const browser = launchChrome()
  // tab() reports a failed launch; this only keeps it from counting as unhandled before then.
  browser.catch(() => {})
  return {
    async tab(options) {
      const page = await (await browser).newPage({ ...options, stripLocal: true })
      let documentStart = 0
      const tab = {
        browser: "chrome",
        page,
        loadTs: 0,
        responseTs: 0,
        async goto(path) {
          const loaded = once(page, "Page.loadEventFired")
          documentStart = page.requests().length
          const { errorText } = await page.send("Page.navigate", { url: new URL(path, base).href })
          if (errorText) throw new Error(`navigate ${path}: ${errorText}`)
          tab.loadTs = (await loaded).timestamp * 1000
          const requests = page.requests().slice(documentStart)
          const navigation = requests.find((r) => r.type === "Document")
          if (navigation?.responded == null) throw new Error(`navigate ${path}: no response`)
          tab.responseTs = navigation.responded * 1000
        },
        call: (name, ...args) => page.evaluate(callExpression(name, args)),
        requests: async () => page.requests().slice(documentStart).map(chromeRequest),
        mark: async () => page.requests().length,
        since: async (mark) => page.requests().slice(mark).map(chromeRequest),
        async press(path) {
          const { x, y } = await tab.call("center", path)
          if (options.mobile) {
            await page.send("Input.dispatchTouchEvent", {
              type: "touchStart",
              touchPoints: [{ x, y }],
            })
            return (click) =>
              page.send("Input.dispatchTouchEvent", {
                type: click ? "touchEnd" : "touchCancel",
                touchPoints: [],
              })
          }
          const mouse = { x, y, button: "left", clickCount: 1 }
          await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y })
          await page.send("Input.dispatchMouseEvent", { type: "mousePressed", ...mouse })
          return (click) =>
            page.send("Input.dispatchMouseEvent", {
              type: "mouseReleased",
              ...(click ? mouse : { ...mouse, x: 0, y: 0 }),
            })
        },
        async tap(path) {
          const release = await tab.press(path)
          await release(true)
        },
        async platformFonts(groups) {
          const { root } = await page.send("DOM.getDocument", { depth: 0 })
          const { nodeIds } = await page.send("DOM.querySelectorAll", {
            nodeId: root.nodeId,
            selector: "[data-cjk-probe]",
          })
          const out = []
          for (let i = 0; i < groups.length; i++) {
            const { fonts } = await page.send("CSS.getPlatformFontsForNode", { nodeId: nodeIds[i] })
            out.push({ ...groups[i], fonts })
          }
          return out
        },
      }
      return tab
    },
    close: async () => (await browser).close(),
  }
}

const SAFARI_BRIDGE = `
import json, sys
from selenium import webdriver
driver = webdriver.Safari()
try:
    print(json.dumps({"ok": True}), flush=True)
    for line in sys.stdin:
        cmd = json.loads(line)
        op, value = cmd["op"], None
        if op == "quit":
            break
        try:
            if op == "get":
                driver.get(cmd["url"])
            elif op == "script":
                value = driver.execute_async_script(cmd["script"])
            elif op == "size":
                driver.set_window_size(cmd["width"], cmd["height"])
            elif op == "new-tab":
                driver.switch_to.new_window("tab")
                value = driver.current_window_handle
            elif op == "handle":
                value = driver.current_window_handle
            elif op == "switch":
                driver.switch_to.window(cmd["handle"])
            print(json.dumps({"ok": value}), flush=True)
        except Exception as error:
            print(json.dumps({"error": repr(error)}), flush=True)
finally:
    driver.quit()
print(json.dumps({"ok": None}), flush=True)
`

async function safariBridge() {
  const child = spawn("uv", ["run", "--with", "selenium", "python", "-I", "-c", SAFARI_BRIDGE], {
    stdio: ["pipe", "pipe", "pipe"],
  })
  let stderr = ""
  child.stderr.on("data", (chunk) => (stderr += chunk))
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const next = async () => {
    const { value, done } = await lines.next()
    if (done) throw new Error(`the Safari bridge exited: ${stderr.trim()}`)
    const reply = JSON.parse(value)
    if (reply.error) throw new Error(`Safari: ${reply.error}`)
    return reply.ok
  }
  await next()
  let queue = Promise.resolve()
  return {
    call(command) {
      const result = queue.then(() => {
        child.stdin.write(JSON.stringify(command) + "\n")
        return next()
      })
      queue = result.catch(() => {})
      return result
    },
  }
}

function safariSession(base) {
  const bridge = safariBridge()
  bridge.catch(() => {})
  let closed
  let current = null
  let opened = 0
  return {
    async tab(options) {
      if (options.block || options.hold) {
        throw new Error("Safari takes no block or hold from a tab: serveDir holds instead")
      }
      const b = await bridge
      const handle = await b.call({ op: opened++ ? "new-tab" : "handle" })
      current = handle
      const run = async (source) => {
        if (current !== handle) await b.call({ op: "switch", handle })
        current = handle
        const result = await b.call({
          op: "script",
          script: `const done = arguments[arguments.length - 1]
Promise.resolve().then(() => ${source}).then((value) => done({ value }), (error) => done({ error: String((error && error.stack) || error) }))`,
        })
        if (result.error) throw new Error(`evaluate: ${result.error}`)
        return result.value
      }
      await b.call({ op: "size", width: options.width, height: options.height })
      const timeline = () =>
        run(`({
          load: performance.getEntriesByType("navigation")[0].loadEventStart,
          response: performance.getEntriesByType("navigation")[0].responseStart,
          now: performance.now(),
          entries: performance.getEntriesByType("resource").map((e) => ({
            url: e.name, start: e.startTime, responseStart: e.responseStart, end: e.responseEnd,
            transferSize: e.transferSize, encodedBodySize: e.encodedBodySize,
            decodedBodySize: e.decodedBodySize, initiatorType: e.initiatorType,
          })),
        })`)
      const request = (e) => ({
        path: new URL(e.url).pathname,
        start: e.start,
        end: e.end,
        ok: true,
        failed: null,
        cached: e.transferSize === 0 && e.decodedBodySize > 0,
        priority: null,
        preload: e.initiatorType === "link",
        bytesBefore: (t) =>
          e.responseStart >= t
            ? 0
            : e.end <= t
              ? e.encodedBodySize
              : (e.encodedBodySize * (t - e.responseStart)) / (e.end - e.responseStart),
      })
      const tab = {
        browser: "safari",
        loadTs: 0,
        responseTs: 0,
        async goto(path) {
          if (current !== handle) await b.call({ op: "switch", handle })
          current = handle
          await b.call({ op: "get", url: new URL(path, base).href })
          const { load, response } = await timeline()
          tab.loadTs = load
          tab.responseTs = response
        },
        call: (name, ...args) => run(callExpression(name, args)),
        requests: async () => (await timeline()).entries.map(request),
        mark: async () => (await timeline()).now,
        since: async (mark) =>
          (await timeline()).entries.filter((e) => e.start >= mark).map(request),
        tap: (path) => tab.call("click", path),
        platformFonts: null,
      }
      return tab
    },
    close: () => (closed ??= bridge.then((b) => b.call({ op: "quit" }))),
  }
}

const state = (tab) => tab.call("state", C.media.mobile, RECORD_KEY)

async function settle(tab) {
  const deadline = Date.now() + 15000
  for (let quiet = 0; quiet < 2; quiet = (await tab.call("fontsBusy")) ? 0 : quiet + 1) {
    if (Date.now() > deadline) throw new Error("fonts still loading after 15 s")
    await sleep(100)
  }
}

// The downloads run one at a time, so a quiet spell longer than the gap between two of them means
// they are done. Safari lists only finished requests, so it waits out a held response as well.
async function waitBackground(tab) {
  const quietFor = tab.browser === "safari" ? HOLD_MS + 1000 : 2000
  const deadline = Date.now() + 60000
  let seen = ""
  let since = Date.now()
  for (;;) {
    const busy = (await tab.requests()).filter((r) => ["site", "manifest"].includes(kindOf(r.path)))
    const now = busy.map((r) => `${r.start}:${r.end}`).join()
    if (now !== seen) {
      seen = now
      since = Date.now()
    }
    if (!busy.some((r) => r.end == null) && Date.now() - since >= quietFor) return
    if (Date.now() > deadline) throw new Error("background downloads still running after 60 s")
    await sleep(200)
  }
}

// "Drawn by" on the fixtures: page files draw Han 0.9 em wide, site files 1.1 em, the older
// site file 1.2 em and system fonts 1.0 em. On a real build: CSS.getPlatformFontsForNode.
async function drawn(tab, env) {
  if (env.widthCoded) {
    const widths = { page: 0.9, system: 1, site: 1.1, old: 1.2 }
    return (await tab.call("widths")).map(({ face, chars, em }) => ({
      face,
      chars,
      source:
        Object.keys(widths).find((k) => Math.abs(widths[k] - em) < 0.03) ?? `${em.toFixed(3)} em`,
    }))
  }
  if (!tab.platformFonts) return null
  const groups = await tab.call("addProbes")
  await settle(tab)
  const used = await tab.platformFonts(groups)
  await tab.call("dropProbes")
  const now = await state(tab)
  const media = C.media[bucketOf(now)]
  return used.map(({ face, chars, fonts }) => ({
    face,
    chars,
    source: !(fonts.length && fonts.every((f) => f.isCustomFont))
      ? `system (${fonts.map((f) => f.familyName).join(", ")})`
      : now.styles.some((s) => s.face === face && s.media === media)
        ? "page"
        : "site",
  }))
}

async function requestDelays(tab, files) {
  const requests = await tab.requests()
  return files.map((file) => {
    const starts = requests.filter((r) => r.path === file).map((r) => r.start)
    const ms = starts.length ? Math.min(...starts) - tab.responseTs : null
    return { file, ms: ms == null ? null : Math.round(ms * 10) / 10 }
  })
}

const measured = (delays) => {
  const ms = delays.map((d) => d.ms).filter((x) => x != null)
  return ms.length ? `measured ${Math.min(...ms)}–${Math.max(...ms)} ms` : "none requested"
}

const describe = (probes) => probes.map((p) => `${p.face}:${p.chars}=${p.source}`).join(" ")

function probeChecks(check, label, probes, { site = [], page = [] }) {
  if (!probes) {
    check(`${label}: Han probes need CSS.getPlatformFontsForNode on a real build (skipped)`, true)
    return
  }
  check(
    `${label}: every Han probe is drawn by a web font`,
    probes.length > 0 && probes.every((p) => ["page", "site", "old"].includes(p.source)),
    describe(probes),
  )
  for (const [faces, source] of [
    [site, "site"],
    [page, "page"],
  ]) {
    if (!faces.length) continue
    check(
      `${label}: probes of ${faces.join(", ")} are drawn by the ${source} files`,
      probes.filter((p) => faces.includes(p.face)).every((p) => p.source === source),
      describe(probes),
    )
  }
}

async function firstVisitChecks(check, tab, contract, label, { record = true } = {}) {
  const now = await state(tab)
  const bucket = bucketOf(now)
  const files = Object.values(contract.page[bucket])
  const requests = await tab.requests()
  const pageRequests = requests.filter((r) => kindOf(r.path) === "page")
  check(
    `${label}: preloads are its ${bucket} files`,
    sameSet(
      now.preloads.filter((href) => kindOf(href) !== null),
      files,
    ),
    show(now.preloads),
  )
  check(
    `${label}: preload requests for those files only`,
    sameSet(unique(pageRequests.map((r) => r.path)), files) &&
      files.every((f) => pageRequests.some((r) => r.path === f && r.preload)),
    show(pageRequests.map((r) => [r.path, r.preload])),
  )
  const early = requests.filter((r) => kindOf(r.path) === "site" && r.start < tab.loadTs)
  check(`${label}: no cjk-site- request before load`, !early.length, show(early.map((r) => r.path)))
  const background = requests
    .filter((r) => r.start >= tab.loadTs && ["site", "manifest"].includes(kindOf(r.path)))
    .sort((x, y) => x.start - y.start)
  const order = [C.body[bucket], ...C.background]
  check(
    `${label}: after load, the manifest, then the ${order.join(", ")} site files`,
    show(background.map((r) => r.path)) ===
      show([contract.manifest, ...order.map((id) => contract.site[id])]) &&
      background.every((r) => r.ok),
    show(background.map((r) => [r.path, r.failed ?? "ok"])),
  )
  check(
    `${label}: one at a time`,
    background.every(
      (r, i) => !i || (background[i - 1].end != null && r.start >= background[i - 1].end),
    ),
    show(background.map((r) => [r.start, r.end])),
  )
  if (tab.browser === "chrome") {
    check(
      `${label}: at initialPriority VeryLow or Low`,
      background.every((r) => ["VeryLow", "Low"].includes(r.priority)),
      show(background.map((r) => r.priority)),
    )
  }
  if (record) {
    const want = Object.fromEntries(order.map((id) => [id, contract.site[id]]))
    check(
      `${label}: afterwards the record holds those four`,
      show(canonical(now.record)) === show(canonical(want)),
      show(now.record),
    )
  }
}

async function visitAndWait(session, path, options) {
  const tab = await session.tab(options)
  await tab.goto(path)
  await waitBackground(tab)
  return tab
}

async function firstVisitRecord(check, session, env) {
  const tab = await visitAndWait(session, env.pathA, PHONE)
  const now = await state(tab)
  // What the visit should have recorded, so later checks fail rather than pass on an empty record.
  const recorded = [C.body[bucketOf(now)], ...C.background]
  check(
    `setup: the first visit to A recorded ${recorded.join(", ")}`,
    sameSet(recordedFaces(now.record, env.pages[env.pathA]), recorded),
    show(now.record),
  )
  return { tab, recorded }
}

async function navigate(tab, path, act) {
  const before = await tab.call("pageLoads")
  await act()
  const deadline = Date.now() + 15000
  for (;;) {
    const now = await state(tab)
    if (decodeURI(now.path) === path && (await tab.call("pageLoads")) > before) break
    if (Date.now() > deadline) throw new Error(`ClientRouter did not reach ${path}`)
    await sleep(100)
  }
  await settle(tab)
}

async function swapTo(tab, path) {
  const kept = await tab.call("beforeSwap", path)
  await tab.call("swap", path)
  return kept
}

const withHold = (env, options, hold) => (env.browser === "chrome" ? { ...options, hold } : options)

const DENY_STORAGE = `{
  const deny = () => { throw new DOMException("denied", "SecurityError") }
  const storage = { getItem: deny, setItem: deny, removeItem: deny, clear: deny, key: deny }
  Object.defineProperty(window, "localStorage", { configurable: true, get: () => storage })
}`

const LOG_ADDED_FACES = `{
  const add = FontFaceSet.prototype.add
  window.cjkAddedFaces = []
  FontFaceSet.prototype.add = function (face) {
    window.cjkAddedFaces.push(face.family.replace(/^["']|["']$/g, "") + " " + face.weight)
    return add.call(this, face)
  }
}`

const SCENARIOS = {
  async 1(env, check) {
    for (const [path, label] of [
      [env.pathA, "A"],
      [env.pathC, "C, fresh profile"],
    ]) {
      await env.withSession(async (session) => {
        const tab = await visitAndWait(session, path, PHONE)
        await firstVisitChecks(check, tab, env.pages[path], `phone ${label}`)
      })
    }
  },

  async 2(env, check) {
    await env.withSession(async (session) => {
      const tab = await visitAndWait(session, env.pathA, DESKTOP)
      await firstVisitChecks(check, tab, env.pages[env.pathA], "desktop A")
    })
  },

  async 3(env, check) {
    await env.withSession(async (session) => {
      const { tab, recorded } = await firstVisitRecord(check, session, env)
      const B = env.pages[env.pathB]
      const before = await state(tab)
      const bucket = bucketOf(before)
      const recordedFiles = recorded.flatMap((id) => [
        B.page.mobile[id],
        B.page.desktop[id],
        B.site[id],
      ])
      const mark = await tab.mark()
      if (env.router) {
        await tab.call("countPageLoads")
        await navigate(tab, env.pathB, () => tab.tap(env.pathB))
      } else {
        const kept = await tab.call("beforeSwap", env.pathB)
        check(
          "before-swap: B's new document has no style for recorded faces",
          !kept.some((s) => recorded.includes(s.face)),
          show(kept),
        )
        check(
          "before-swap: B's new document keeps the styles of the faces not recorded",
          facesOf(B)
            .filter((id) => !recorded.includes(id))
            .every((id) => kept.some((s) => s.face === id)),
          show(kept),
        )
        const fonts = (await state(tab)).fonts
        check(
          "before-swap: no FontFace is added for faces this document already has",
          show(fonts) === show(before.fonts),
          show({ before: before.fonts, after: fonts }),
        )
        await tab.call("swap", env.pathB)
        await settle(tab)
      }
      const after = await state(tab)
      const cjk = (await tab.since(mark)).filter((r) => kindOf(r.path))
      check(
        "no request for any file of a recorded face",
        !cjk.some((r) => recordedFiles.includes(r.path)),
        show(cjk.map((r) => r.path)),
      )
      check(
        "B's head has no style[data-cjk-face] for recorded faces",
        !after.styles.some((s) => recorded.includes(s.face)),
        show(after.styles),
      )
      const other = B.page[bucket][C.body[otherBucket(bucket)]]
      check(
        `the only CJK requests are B's ${bucket} ${C.body[otherBucket(bucket)]} file`,
        sameSet(unique(cjk.map((r) => r.path)), other ? [other] : []),
        show(cjk.map((r) => r.path)),
      )
      probeChecks(check, "B", await drawn(tab, env), { site: recorded })
    })
  },

  async 4(env, check) {
    await env.withSession(async (session) => {
      const tab = await session.tab({ ...PHONE, block: ["*cjk-site-*"] })
      await tab.goto(env.pathA)
      const deadline = Date.now() + 15000
      while (!(await tab.requests()).some((r) => kindOf(r.path) === "manifest" && r.end != null)) {
        if (Date.now() > deadline) throw new Error("the manifest never arrived")
        await sleep(100)
      }
      const B = env.pages[env.pathB]
      const files = Object.values(B.page.mobile)
      if (env.router) await tab.call("countPageLoads")
      const mark = await tab.mark()
      const release = await tab.press(env.pathB)
      await sleep(300)
      const pressed = (await tab.since(mark)).filter((r) => kindOf(r.path) === "page")
      check(
        "B's mobile files are requested at the press, before the click",
        files.every((f) => pressed.some((r) => r.path === f)),
        show(pressed.map((r) => r.path)),
      )
      if (env.router) {
        await navigate(tab, env.pathB, () => release(true))
      } else {
        await release(false)
        const kept = await swapTo(tab, env.pathB)
        check(
          "before-swap: B keeps every style while nothing is recorded",
          sameSet(unique(kept.map((s) => s.face)), facesOf(B)),
          show(kept),
        )
        await settle(tab)
      }
      probeChecks(check, "B", await drawn(tab, env), { page: facesOf(B) })
    })
  },

  async 5(env, check) {
    await env.withSession(async (session) => {
      const tab = await session.tab(PHONE)
      await tab.goto(env.pathA)
      const verify = async (label) => {
        const now = await state(tab)
        const keys = now.styles.map((s) => `${s.face}|${s.media}`)
        const duplicates = keys.filter((k, i) => keys.indexOf(k) !== i)
        check(
          `${label}: no two style[data-cjk-face] with the same face and media`,
          !duplicates.length,
          show(duplicates),
        )
        probeChecks(check, label, await drawn(tab, env), {})
      }
      for (const round of ["before the background downloads", "after them"]) {
        if (round === "after them") await waitBackground(tab)
        if (env.router) {
          await tab.call("countPageLoads")
          await navigate(tab, env.pathB, () => tab.tap(env.pathB))
          await verify(`${round}, A → B`)
          await navigate(tab, env.pathA, () => tab.call("history", -1))
          await verify(`${round}, back`)
          await navigate(tab, env.pathB, () => tab.call("history", 1))
          await verify(`${round}, forward`)
          const { x, y } = await tab.call("center", env.pathA)
          for (let i = 0; i < 2; i++) {
            await tab.page.send("Input.dispatchTouchEvent", {
              type: "touchStart",
              touchPoints: [{ x, y }],
            })
            await tab.page.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
            if (!i) await sleep(100)
          }
          await sleep(1500)
          await settle(tab)
          await verify(`${round}, two clicks within 200 ms`)
        } else {
          await swapTo(tab, env.pathB)
          await settle(tab)
          await verify(`${round}, A → B`)
          await swapTo(tab, env.pathA)
          await settle(tab)
          await verify(`${round}, B → A`)
          await swapTo(tab, env.pathB)
          await swapTo(tab, env.pathA)
          await settle(tab)
          await verify(`${round}, two swaps in a row`)
        }
      }
    })
  },

  async 6(env, check) {
    await env.withSession(async (session) => {
      const { recorded } = await firstVisitRecord(check, session, env)
      const B = env.pages[env.pathB]
      const tab = await session.tab(PHONE)
      await tab.goto(env.pathB)
      await settle(tab)
      const bucket = bucketOf(await state(tab))
      const requests = await tab.requests()
      const recordedPageFiles = recorded.flatMap((id) => [B.page.mobile[id], B.page.desktop[id]])
      const pageHits = requests.filter((r) => recordedPageFiles.includes(r.path))
      check(
        "no cjk-page- request for recorded faces",
        !pageHits.length,
        show(pageHits.map((r) => r.path)),
      )
      const site = requests.filter((r) => kindOf(r.path) === "site")
      check(
        "site files come from the cache",
        recorded
          .filter((id) => B.page[bucket][id])
          .every((id) => site.some((r) => r.path === B.site[id])) &&
          site.every((r) => r.cached && r.ok),
        show(site.map((r) => [r.path, r.cached, r.failed ?? r.ok])),
      )
      probeChecks(check, "B", await drawn(tab, env), { site: recorded })
    })
  },

  async 7(env, check) {
    // Held on the server: a hold in front of the cache would delay the cache check as well.
    const hold = { pattern: "*cjk-site-*", ms: HOLD_MS }
    await env.withSession(async (session) => {
      const A = env.pages[env.pathA]
      const tab = await session.tab(PHONE)
      await tab.goto("/favicon.ico")
      await tab.call("setRecord", A.site, RECORD_KEY, [])
      await tab.goto(env.pathA)
      const listed = (record) => facesOf(A).filter((id) => record?.[id])
      let now = await state(tab)
      // The held background download records the faces again once the hold ends.
      for (
        const deadline = Date.now() + HOLD_MS / 2;
        listed(now.record).length && Date.now() < deadline;
      ) {
        await sleep(50)
        now = await state(tab)
      }
      check("the record no longer lists those faces", !listed(now.record).length, show(now.record))
      const bucket = bucketOf(now)
      const delays = await requestDelays(tab, Object.values(A.page[bucket]))
      check(
        `A's ${bucket} files are requested less than T (${CACHED_FONT_TIMEOUT_MS} ms) after the document response (${measured(delays)})`,
        delays.length > 0 && delays.every((d) => d.ms != null && d.ms < CACHED_FONT_TIMEOUT_MS),
        show(delays),
      )
      await settle(tab)
      probeChecks(check, "A", await drawn(tab, env), { page: facesOf(A) })
      const sizes = await env.sizes(Object.values(A.site))
      const shares = (await tab.requests())
        .filter((r) => kindOf(r.path) === "site")
        .map((r) => ({ path: r.path, share: r.bytesBefore(tab.loadTs) / sizes[r.path] }))
      check(
        "less than 10% of any site file arrives before load",
        shares.every((r) => r.share < 0.1),
        show(shares),
      )
    }, hold)
  },

  async 8(env, check) {
    await env.withSession(async (session) => {
      const tab = await visitAndWait(session, env.pathB, PHONE)
      const B = env.pages[env.pathB]
      await tab.page.send("Emulation.setDeviceMetricsOverride", {
        width: DESKTOP.width,
        height: DESKTOP.height,
        deviceScaleFactor: 2,
        mobile: false,
      })
      await tab.page.send("Emulation.setTouchEmulationEnabled", { enabled: false })
      await settle(tab)
      const hits = (await tab.requests()).filter((r) => r.path === B.page.desktop["400"])
      check("B's desktop 400 file is requested once", hits.length === 1, show(hits.length))
      probeChecks(check, "B at 1440", await drawn(tab, env), {})
    })
  },

  async 9(env, check) {
    for (const [path, label] of [
      [env.pathA, "A"],
      [env.pathC, "C, fresh profile"],
    ]) {
      await env.withSession(async (session) => {
        const tab = await session.tab(PHONE)
        const errors = []
        tab.page.on("Runtime.exceptionThrown", (e) => errors.push(e.exceptionDetails))
        await tab.page.send("Page.addScriptToEvaluateOnNewDocument", { source: DENY_STORAGE })
        await tab.goto(path)
        await waitBackground(tab)
        const label9 = `storage throws, ${label}`
        await firstVisitChecks(check, tab, env.pages[path], label9, { record: false })
        check(
          `${label9}: no uncaught error`,
          !errors.length,
          show(errors.map((e) => e.exception?.description ?? e.text)),
        )
      })
    }
    const pause = "storage throws, a pause and a resume"
    if (!env.router) {
      check(`${pause}: needs Astro's ClientRouter (skipped)`, true)
      return
    }
    const A = env.pages[env.pathA]
    const order = [C.body.mobile, ...C.background]
    // Held on the server, so the press lands after the first face is added and before the second.
    const held = A.site[order[1]]
    await env.withSession(
      async (session) => {
        const tab = await session.tab(PHONE)
        const errors = []
        tab.page.on("Runtime.exceptionThrown", (e) => errors.push(e.exceptionDetails))
        await tab.page.send("Page.addScriptToEvaluateOnNewDocument", {
          source: DENY_STORAGE + LOG_ADDED_FACES,
        })
        await tab.goto(env.pathA)
        const deadline = Date.now() + 15000
        while (!(await tab.requests()).some((r) => r.path === held)) {
          if (Date.now() > deadline) throw new Error(`${held} was never requested`)
          await sleep(100)
        }
        await tab.call("countPageLoads")
        await navigate(tab, env.pathB, () => tab.tap(env.pathB))
        const faces = order.map((id) => `${C.faces[id].family} ${C.faces[id].weight}`)
        const addedFaces = () => tab.page.evaluate("window.cjkAddedFaces")
        let added = await addedFaces()
        for (
          const until = Date.now() + 30000;
          !added.includes(faces.at(-1)) && Date.now() < until;
        ) {
          await sleep(200)
          added = await addedFaces()
        }
        await waitBackground(tab)
        added = await addedFaces()
        const tries = (await tab.requests()).filter((r) => r.path === held)
        check(
          `${pause}: the press aborts the ${order[1]} site request in flight, and the resumed download makes it again`,
          tries.length === 2 && tries[0].failed === "net::ERR_ABORTED" && tries[1].ok,
          show(tries.map((r) => r.failed ?? "ok")),
        )
        check(
          `${pause}: one FontFace is added for each of ${order.join(", ")}`,
          show(added) === show(faces),
          show(added),
        )
        check(
          `${pause}: no uncaught error`,
          !errors.length,
          show(errors.map((e) => e.exception?.description ?? e.text)),
        )
      },
      { pattern: `*${basename(held)}`, ms: HOLD_MS },
    )
  },

  async 10(env, check) {
    await env.withSession(async (session) => {
      const tab = await session.tab(PHONE)
      await tab.page.send("Emulation.setScriptExecutionDisabled", { value: true })
      await tab.goto(env.pathA)
      await settle(tab)
      const A = env.pages[env.pathA]
      probeChecks(check, "A without JavaScript", await drawn(tab, env), { page: facesOf(A) })
    })
  },

  async 11(env, check) {
    if (!env.oldSite500) throw new Error("scenario 11 needs the fixtures' older 500 site file")
    const A = env.pages[env.pathA]
    // Holding the current 500 file keeps the background download from replacing the older one
    // before the probes are measured.
    const hold = { pattern: `*${basename(A.site["500"])}`, ms: HOLD_MS }
    // The first visit cached the current file, so Chrome holds it in front of its cache instead.
    const serverHold = env.browser === "safari" ? hold : undefined
    await env.withSession(async (session) => {
      await firstVisitRecord(check, session, env)
      const tab = await session.tab(withHold(env, PHONE, hold))
      await tab.goto("/favicon.ico")
      await tab.call("setRecord", { 500: env.oldSite500 }, RECORD_KEY, [env.oldSite500])
      await tab.goto(env.pathA)
      await settle(tab)
      const now = await state(tab)
      const file = A.page[bucketOf(now)]["500"]
      check("no preload for 500", !now.preloads.includes(file), show(now.preloads))
      const probes = (await drawn(tab, env)).filter((p) => p.face === "500")
      check(
        "the older file draws the characters it has",
        probes.some((p) => p.source === "old") &&
          probes.every((p) => ["old", "page"].includes(p.source)),
        describe(probes),
      )
      check(
        `A's ${bucketOf(now)} 500 page file is requested and draws the one it lacks`,
        (await tab.requests()).some((r) => r.path === file) &&
          probes.some((p) => p.source === "page"),
        describe(probes),
      )
      await waitBackground(tab)
      const after = await state(tab)
      const downloads = (await tab.requests()).filter(
        (r) => r.path === A.site["500"] && r.start >= tab.loadTs && r.ok,
      )
      check(
        "after load, the current 500 site file is downloaded and recorded",
        downloads.length > 0 && after.record?.["500"] === A.site["500"],
        show({ downloads: downloads.length, record: after.record }),
      )
    }, serverHold)
  },

  async 12(env, check) {
    await env.withSession(async (session) => {
      const { recorded } = await firstVisitRecord(check, session, env)
      const A = env.pages[env.pathA]
      const tab = await visitAndWait(session, env.pathC, PHONE)
      const bucket = bucketOf(await state(tab))
      const declared = recorded.filter((id) => A.page[bucket][id])
      const mark = await tab.mark()
      if (env.router) {
        await tab.call("countPageLoads")
        await navigate(tab, env.pathA, () => tab.tap(env.pathA))
      } else {
        const kept = await tab.call("beforeSwap", env.pathA)
        check(
          "before-swap: A's new document has no style for recorded faces",
          !kept.some((s) => recorded.includes(s.face)),
          show(kept),
        )
        const loaded = (fonts) =>
          declared.every((id) =>
            fonts.some(
              (f) =>
                f.family === C.faces[id].family &&
                f.weight === C.faces[id].weight &&
                f.status === "loaded",
            ),
          )
        let { fonts } = await state(tab)
        for (const deadline = Date.now() + 5000; !loaded(fonts) && Date.now() < deadline; ) {
          await sleep(50)
          fonts = (await state(tab)).fonts
        }
        check(
          `before-swap: a loaded FontFace for each recorded face A declares (${declared})`,
          declared.length > 0 && loaded(fonts),
          show(fonts),
        )
        await tab.call("swap", env.pathA)
        await settle(tab)
      }
      const cjk = (await tab.since(mark)).filter((r) => kindOf(r.path))
      const recordedPageFiles = recorded.flatMap((id) => [A.page.mobile[id], A.page.desktop[id]])
      check(
        "no cjk-page- request for recorded faces",
        !cjk.some((r) => recordedPageFiles.includes(r.path)),
        show(cjk.map((r) => r.path)),
      )
      const site = cjk.filter((r) => kindOf(r.path) === "site")
      check(
        "A's recorded faces load from the site files in the cache",
        declared.every((id) => site.some((r) => r.path === A.site[id])) &&
          site.every((r) => r.cached && r.ok),
        show(site.map((r) => [r.path, r.cached, r.failed ?? r.ok])),
      )
      probeChecks(check, "A", await drawn(tab, env), { site: recorded })
    })
  },

  async 13(env, check) {
    // Only font loads of site files are held: the cache check finds them, so only T can fall back.
    const hold = { pattern: "*cjk-site-*", resourceType: "Font", ms: HOLD_MS }
    await env.withSession(async (session) => {
      const { recorded } = await firstVisitRecord(check, session, env)
      const B = env.pages[env.pathB]
      // Without the manifest, the background download cannot add the site files back afterwards.
      const tab = await session.tab({ ...PHONE, hold, block: [`*${basename(B.manifest)}`] })
      await tab.goto(env.pathB)
      const now = await state(tab)
      const bucket = bucketOf(now)
      const faces = recorded.filter((id) => B.page[bucket][id])
      const files = faces.map((id) => B.page[bucket][id])
      const delays = await requestDelays(tab, files)
      const T = CACHED_FONT_TIMEOUT_MS
      check(
        `B's ${bucket} files for ${faces.join(", ")} are requested ${T}–${T + TIMER_SLACK_MS} ms after the document response (${measured(delays)})`,
        faces.length > 0 &&
          delays.every((d) => d.ms != null && d.ms >= T && d.ms < T + TIMER_SLACK_MS),
        show(delays),
      )
      check(
        "the record no longer lists those faces",
        !faces.some((id) => now.record?.[id]),
        show(now.record),
      )
      await settle(tab)
      probeChecks(check, "B", await drawn(tab, env), { page: faces })
    })
  },

  async 14(env, check) {
    if (!env.router) throw new Error("scenario 14 needs Astro's ClientRouter")
    const A = env.pages[env.pathA]
    const B = env.pages[env.pathB]
    const order = [C.body.mobile, ...C.background]
    const held = A.site[order[0]]
    // Held on the server, so only the page itself can end the request before the hold does.
    const hold = { pattern: `*${basename(held)}`, ms: HOLD_MS }
    // A's load waits for one of A's own files, held for less time than B's page, so A's load, and
    // the page-load Astro fires with it, come after the tap and before B is swapped in.
    const lateA = { pattern: `*${basename(A.page.mobile[order[0]])}`, ms: HOLD_MS / 2 }
    const lateB = { pattern: `*${encodeURI(env.pathB)}`, ms: HOLD_MS }
    for (const { label, presses, early } of [
      { label: "one press", presses: 1 },
      { label: "two presses within 200 ms", presses: 2 },
      { label: "one tap before A's load", presses: 1, early: true },
    ]) {
      const serverHold = early ? lateB : hold
      await env.withSession(async (session) => {
        const tab = await session.tab(early ? withHold(env, PHONE, lateA) : PHONE)
        const errors = []
        tab.page.on("Runtime.exceptionThrown", (e) => errors.push(e.exceptionDetails))
        // Request times are on the browser's monotonic clock; this moves them to the wall clock.
        let wall = 0
        tab.page.on("Network.requestWillBeSent", (e) => (wall = (e.wallTime - e.timestamp) * 1000))
        let visit
        if (early) {
          // The router listens once the document is parsed, while A's load is still held back.
          const parsed = once(tab.page, "Page.domContentEventFired")
          visit = tab.goto(env.pathA)
          // Awaited after the tap; this only keeps a failure from counting as unhandled before then.
          visit.catch(() => {})
          await parsed
        } else {
          await tab.goto(env.pathA)
          const deadline = Date.now() + 15000
          while (!(await tab.requests()).some((r) => r.path === held)) {
            if (Date.now() > deadline) throw new Error(`${held} was never requested`)
            await sleep(100)
          }
        }
        if (presses === 2) {
          // The first navigation's page request then outlasts the second press, so both navigate.
          await tab.page.send("Network.emulateNetworkConditions", {
            offline: false,
            latency: 300,
            downloadThroughput: -1,
            uploadThroughput: -1,
          })
        }
        await tab.call("countPageLoads")
        const mark = await tab.mark()
        let pressed
        await navigate(tab, env.pathB, async () => {
          pressed = Date.now()
          await tab.tap(env.pathB)
          if (presses === 2) {
            await sleep(100)
            await tab.tap(env.pathB)
          }
        })
        const pages = tab.page
          .requests()
          .slice(mark)
          // ClientRouter loads pages with fetch(); Astro's hover prefetch asks for B as well.
          .filter((r) => r.type === "Fetch")
          .map(chromeRequest)
          .filter((r) => decodeURI(r.path) === env.pathB)
        if (early) {
          await visit
          check(
            `${label}: A's load fires after the tap and before B's page arrives`,
            pages.length === 1 && pages[0].start < tab.loadTs && tab.loadTs < pages[0].end,
            show({ load: tab.loadTs, page: pages.map((r) => [r.start, r.end]) }),
          )
        } else {
          const first = (await tab.requests()).find((r) => r.path === held)
          const ended = first.end == null ? null : Math.round(first.end + wall - pressed)
          check(
            `${label}: the ${order[0]} site request in flight at the press fails as aborted within 100 ms`,
            first.failed === "net::ERR_ABORTED" && ended >= 0 && ended < 100,
            show({ failed: first.failed, endedAfterPressMs: ended }),
          )
        }
        if (presses === 2) {
          check(
            `${label}: two navigations start less than 200 ms apart, the second cancelling the first`,
            pages.length === 2 &&
              pages[0].failed === "net::ERR_ABORTED" &&
              pages[1].start - pages[0].start < 200,
            show(pages.map((r) => [r.start, r.failed ?? "ok"])),
          )
        }
        probeChecks(check, `${label}, B`, await drawn(tab, env), { page: facesOf(B) })
        // waitBackground alone could return in the pause between the aborted request and its restart.
        let { record } = await state(tab)
        for (
          const until = Date.now() + 30000;
          !sameSet(recordedFaces(record, A), order) && Date.now() < until;
        ) {
          await sleep(200)
          record = (await state(tab)).record
        }
        await waitBackground(tab)
        const files = Object.values(B.page.mobile)
        const own = (await tab.since(mark)).filter((r) => files.includes(r.path))
        check(
          `${label}: B's mobile files are requested`,
          files.every((f) => own.some((r) => r.path === f)),
          show(own.map((r) => r.path)),
        )
        const arrived = Math.max(...own.map((r) => r.end ?? Infinity))
        const resumed = (await tab.since(mark)).filter((r) =>
          ["site", "manifest"].includes(kindOf(r.path)),
        )
        check(
          `${label}: every manifest or site request after the press starts after B's own files arrived`,
          resumed.every((r) => r.start >= arrived),
          show({ arrived, resumed: resumed.map((r) => [r.path, r.start]) }),
        )
        const background = (await tab.requests())
          .filter((r) => ["site", "manifest"].includes(kindOf(r.path)))
          .sort((x, y) => x.start - y.start)
        const again = background
          .filter((r) => r.failed)
          .map((a) => background.filter((r) => r.path === a.path && r.start > a.start))
        check(
          `${label}: each background request the press aborted is made again exactly once, after B's own files arrived, and completes`,
          again.every(
            (list) =>
              list.length === 1 && list[0].start >= arrived && list[0].ok && !list[0].failed,
          ),
          show({
            arrived,
            again: again.map((list) => list.map((r) => [r.start, r.failed ?? "ok"])),
          }),
        )
        const completed = background.filter((r) => r.ok && !r.failed).map((r) => r.path)
        const wanted = [A.manifest, ...order.map((id) => A.site[id])]
        check(
          `${label}: the manifest and the ${order.join(", ")} site files each download exactly once`,
          completed.length === wanted.length && sameSet(completed, wanted),
          show(background.map((r) => [r.path, r.failed ?? "ok"])),
        )
        check(
          `${label}: one background request at a time`,
          background.every(
            (r, i) => !i || (background[i - 1].end != null && r.start >= background[i - 1].end),
          ),
          show(background.map((r) => [r.path, r.start, r.end])),
        )
        const now = await state(tab)
        check(
          `${label}: the record ends with ${order.join(", ")}`,
          sameSet(recordedFaces(now.record, A), order),
          show(now.record),
        )
        check(
          `${label}: no uncaught error or unhandled rejection`,
          !errors.length,
          show(errors.map((e) => e.exception?.description ?? e.text)),
        )
      }, serverHold)
    }
  },
}

function pageFile(path) {
  const decoded = decodeURI(path)
  return decoded.endsWith("/") ? `${decoded.slice(1)}index.html` : decoded.slice(1)
}

// Fixture pages hold the __LOADER__ marker; serve a copy with the loader filled in as the build does.
async function prepare(target, paths, keep) {
  const html = await Promise.all(paths.map((p) => readFile(join(target, pageFile(p)), "utf8")))
  if (!html.some((text) => text.includes("__LOADER__"))) return target
  const loader = LOADER.replace("__CJK_FACES__", () => JSON.stringify(LOADER_CONSTANTS))
  const copy = await mkdtemp(join(tmpdir(), "cjk-fixtures-"))
  keep(copy)
  await cp(target, copy, { recursive: true })
  for (const entry of await readdir(copy, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".html")) continue
    const file = join(entry.parentPath, entry.name)
    const text = await readFile(file, "utf8")
    await writeFile(
      file,
      text.replace("__LOADER__", () => loader),
    )
  }
  return copy
}

async function readContract(base, path) {
  const html = await (await fetch(new URL(path, base))).text()
  const data = html.match(
    /<script type="application\/json" id="cjk-fonts-data">([\s\S]*?)<\/script>/,
  )
  if (!data) throw new Error(`${path} has no cjk-fonts-data element`)
  return {
    ...JSON.parse(data[1]),
    router: html.includes('name="astro-view-transitions-enabled"'),
    widthCoded: /<[a-z][^>]*\sdata-probe[\s/>=]/i.test(html),
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { only: { type: "string" }, browser: { type: "string", default: "chrome" } },
  })
  const [target, pathA, pathB, pathC] = positionals
  if (!pathC || positionals.length > 4 || !["chrome", "safari"].includes(values.browser)) {
    throw new Error(USAGE)
  }
  const only = values.only ? values.only.split(",").map(Number) : Object.keys(SCENARIOS).map(Number)
  const unknown = only.filter((n) => !SCENARIOS[n])
  if (unknown.length) throw new Error(`no scenario ${unknown}`)
  const needChrome = only.filter((n) => values.browser === "safari" && CHROME_ONLY.has(n))
  if (needChrome.length) throw new Error(`scenarios ${needChrome} need Chrome's DevTools protocol`)

  const remote = /^https?:\/\//.test(target)
  const sessions = new Set()
  let copy = null
  let stopping = false
  const cleanUp = async () => {
    stopping = true
    await Promise.allSettled([...sessions].map((session) => session.close()))
    if (copy) await rm(copy, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
  // Ctrl-C and crashes skip the finally below, so they release the browsers and folders here.
  const abort = (code) => (reason) => {
    console.error(typeof reason === "string" ? `${reason}: cleaning up` : reason)
    cleanUp().finally(() => process.exit(code))
  }
  process.once("SIGINT", abort(130))
  process.once("SIGTERM", abort(143))
  process.once("uncaughtException", abort(1))
  process.once("unhandledRejection", abort(1))
  const servers = []
  try {
    const dir = remote
      ? null
      : await prepare(target, [pathA, pathB, pathC], (folder) => (copy = folder))
    const serve = async (hold) => {
      const server = await serveDir(dir, { stripLocal: values.browser === "safari", hold })
      servers.push(server)
      return server.url
    }
    const base = remote ? target.replace(/\/$/, "") : await serve()
    const pages = {}
    for (const path of [pathA, pathB, pathC]) pages[path] = await readContract(base, path)
    const manifest = await (await fetch(new URL(pages[pathA].manifest, base))).json()
    for (const path of [pathA, pathB, pathC]) {
      if (show(canonical(manifest.pages[decodeURI(path)])) !== show(canonical(pages[path].page))) {
        throw new Error(`the manifest's entry for ${path} differs from the page's own data`)
      }
    }
    const current500 = pages[pathA].site["500"]
    const oldSite500 = dir
      ? ((await readdir(join(dir, "_astro")).catch(() => []))
          .filter((f) => /^cjk-site-500\.[0-9a-f]{10}\.woff2$/.test(f))
          .map((f) => `/_astro/${f}`)
          .find((f) => f !== current500) ?? null)
      : null

    const env = {
      browser: values.browser,
      pathA,
      pathB,
      pathC,
      pages,
      router: pages[pathA].router,
      widthCoded: pages[pathA].widthCoded,
      oldSite500,
      async sizes(paths) {
        const out = {}
        for (const p of paths) {
          out[p] = (await (await fetch(new URL(p, base))).arrayBuffer()).byteLength
        }
        return out
      },
      async withSession(fn, hold) {
        if (stopping) throw new Error("the run is stopping")
        let sessionBase = base
        if (hold) {
          if (!dir) throw new Error("a held session needs a directory target: serveDir holds")
          sessionBase = await serve(hold)
        }
        const session =
          values.browser === "safari" ? safariSession(sessionBase) : chromeSession(sessionBase)
        sessions.add(session)
        try {
          await fn(session)
        } finally {
          await session.close()
          sessions.delete(session)
        }
      },
    }

    console.log(
      `${values.browser} on ${base}${dir && dir !== target ? ` (a copy of ${target} in ${dir})` : ""}: ` +
        `${env.router ? "ClientRouter navigation" : "before-swap checks"}, ` +
        `${env.widthCoded ? "width-coded probes" : "platform-font probes"}`,
    )
    let failed = 0
    let ran = 0
    for (const n of only) {
      if (stopping) break
      ran++
      const results = []
      const check = (name, ok, detail) => results.push({ name, ok, detail })
      try {
        await SCENARIOS[n](env, check)
      } catch (error) {
        results.push({ name: "runs to the end", ok: false, detail: error.stack })
      }
      const bad = results.filter((r) => !r.ok)
      if (bad.length) failed++
      console.log(`${bad.length ? "FAIL" : "PASS"} scenario ${n}`)
      for (const r of results) {
        console.log(`  ${r.ok ? "ok  " : "FAIL"} ${r.name}${r.ok ? "" : `: ${r.detail}`}`)
      }
    }
    const summary = failed ? `${failed} of ${only.length} scenarios failed` : "all scenarios passed"
    console.log(stopping ? `stopped after ${ran} of ${only.length} scenarios` : summary)
    process.exitCode = failed ? 1 : 0
  } finally {
    for (const server of servers) await server.close()
    await cleanUp()
  }
}

await main()
