import { readdir } from "node:fs/promises"
import { join, relative, sep } from "node:path"

import { launchChrome, serveDir } from "./cdp.mjs"
import { chooseFace } from "./face-match.ts"
import { FACES, isHan } from "./faces.ts"

const USAGE = "usage: node --experimental-strip-types check-glyphs.mjs <dist dir>"
const VIEWPORTS = [
  { width: 390, height: 844, mobile: true },
  { width: 1440, height: 900, mobile: false },
]
const TABS = 4

const hex = (char) => "U+" + char.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")

async function htmlFiles(dir) {
  const found = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) found.push(...(await htmlFiles(path)))
    else if (entry.name.endsWith(".html")) found.push(path)
  }
  return found
}

const urlPath = (dir, file) => {
  const parts = relative(dir, file).split(sep)
  if (parts.at(-1) === "index.html")
    return (
      "/" +
      parts
        .slice(0, -1)
        .map((p) => p + "/")
        .join("")
    )
  return "/" + parts.join("/")
}

// Runs in the page: each distinct font-family|weight|style, with the characters of the own text it styles.
const COLLECT = `(() => {
  const SVG = "http://www.w3.org/2000/svg"
  const groups = new Map()
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  for (let node; (node = walker.nextNode()); ) {
    const el = node.parentElement
    if (!el || el.closest("script, style, template, noscript")) continue
    if (el.namespaceURI === SVG && el.localName !== "text" && el.localName !== "tspan") continue
    const style = getComputedStyle(el)
    const key = JSON.stringify([style.fontFamily, style.fontWeight, style.fontStyle])
    if (!groups.has(key)) groups.set(key, new Set())
    for (const char of node.data) groups.get(key).add(char)
  }
  return [...groups].map(([key, chars]) => [...JSON.parse(key), [...chars].join("")])
})()`

// Runs in the page: one off-screen span per text, in the given style, once its fonts are loaded.
const probeExpression = (probes) => `(async () => {
  const probes = ${JSON.stringify(probes)}
  const spans = probes.map(([family, weight, style, text], index) => {
    const span = document.createElement("span")
    span.setAttribute("data-glyph-probe", index)
    span.style.cssText = "position:absolute;left:-9999px;top:0;white-space:pre"
    span.style.fontFamily = family
    span.style.fontWeight = weight
    span.style.fontStyle = style
    span.textContent = text
    document.body.append(span)
    return span
  })
  await document.fonts.ready
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  await document.fonts.ready
  return spans.length
})()`

async function drawnBy(page, count) {
  const { root } = await page.send("DOM.getDocument", { depth: 0 })
  const results = []
  for (let i = 0; i < count; i++) {
    const { nodeId } = await page.send("DOM.querySelector", {
      nodeId: root.nodeId,
      selector: `[data-glyph-probe="${i}"]`,
    })
    const { fonts } = await page.send("CSS.getPlatformFontsForNode", { nodeId })
    results.push(fonts)
  }
  return results
}

const describe = (fonts) =>
  fonts.length
    ? fonts
        .map(
          (f) =>
            `${f.postScriptName || f.familyName}${f.isCustomFont ? "" : " (not the page's font)"}`,
        )
        .join(", ")
    : "no font"

const wrong = (fonts, expected) =>
  fonts.length === 0 || fonts.some((f) => !f.isCustomFont || f.postScriptName !== expected)

async function checkPage(browser, origin, path, viewport) {
  const page = await browser.newPage({ ...viewport, stripLocal: true, block: ["*cjk-site-*"] })
  const failures = []
  try {
    const loaded = new Promise((resolve) => page.on("Page.loadEventFired", resolve))
    const { errorText } = await page.send("Page.navigate", { url: origin + path })
    if (errorText) throw new Error(`${path}: navigation failed: ${errorText}`)
    await loaded
    await page.evaluate("document.fonts.ready.then(() => true)")

    const probes = []
    for (const [family, weight, style, text] of await page.evaluate(COLLECT)) {
      const face = chooseFace(family, Number(weight))
      const han = [...text].filter((char) => isHan(char.codePointAt(0))).join("")
      if (face && han) {
        probes.push({
          family,
          weight,
          style,
          han,
          expected: FACES.find((f) => f.id === face).postScriptName,
        })
      }
    }
    if (probes.length === 0) return failures

    await page.evaluate(probeExpression(probes.map((p) => [p.family, p.weight, p.style, p.han])))
    const fonts = await drawnBy(page, probes.length)
    const failing = probes.filter((probe, i) => wrong(fonts[i], probe.expected))
    if (failing.length === 0) return failures

    const singles = failing.flatMap((probe) =>
      [...probe.han].map((char) => ({ ...probe, han: char })),
    )
    await page.evaluate(
      `document.querySelectorAll("[data-glyph-probe]").forEach((el) => el.remove())`,
    )
    await page.evaluate(probeExpression(singles.map((p) => [p.family, p.weight, p.style, p.han])))
    const singleFonts = await drawnBy(page, singles.length)
    singles.forEach((probe, i) => {
      if (wrong(singleFonts[i], probe.expected)) {
        failures.push(
          `${path} ${viewport.width} ${probe.han} ${hex(probe.han)} → ${describe(singleFonts[i])} (expected ${probe.expected})`,
        )
      }
    })
    if (failures.length === 0) {
      throw new Error(`${path} ${viewport.width}: a group failed but none of its characters did`)
    }
    return failures
  } finally {
    await page.close()
  }
}

async function main() {
  const [dir, ...extra] = process.argv.slice(2)
  if (!dir || extra.length) throw new Error(USAGE)
  const paths = (await htmlFiles(dir)).map((file) => urlPath(dir, file)).sort()
  if (paths.length === 0) throw new Error(`no HTML pages in ${dir}`)

  const server = await serveDir(dir)
  const browser = await launchChrome()
  try {
    const jobs = paths.flatMap((path) => VIEWPORTS.map((viewport) => ({ path, viewport })))
    const failures = []
    let next = 0
    await Promise.all(
      Array.from({ length: TABS }, async () => {
        while (next < jobs.length) {
          const { path, viewport } = jobs[next++]
          failures.push(...(await checkPage(browser, server.url, path, viewport)))
        }
      }),
    )
    for (const failure of failures.sort()) console.log(failure)
    console.log(
      failures.length
        ? `${failures.length} characters are not drawn by their page's own font`
        : `${paths.length} pages at ${VIEWPORTS.map((v) => v.width).join(" and ")}: every Han character is drawn by its page's own font`,
    )
    process.exitCode = failures.length ? 1 : 0
  } finally {
    await browser.close()
    await server.close()
  }
}

await main()
