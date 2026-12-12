import { readFile, readdir } from "node:fs/promises"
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
// Rare characters that Han fonts still have: the first one no page uses is the canary.
const CANARIES = ["龘", "靐", "齉"]
const CANARY_FAMILY = '"Source Han Serif", serif'

const hex = (char) => "U+" + char.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")

async function filesEndingWith(dir, extension) {
  const found = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) found.push(...(await filesEndingWith(path, extension)))
    else if (entry.name.endsWith(extension)) found.push(path)
  }
  return found
}

async function chooseCanary(pages, stylesheets) {
  const used = new Set()
  for (const file of [...pages, ...stylesheets]) {
    for (const char of await readFile(file, "utf8")) used.add(char)
  }
  const canary = CANARIES.find((char) => !used.has(char))
  if (!canary) throw new Error(`every canary (${CANARIES.join(" ")}) appears on the site`)
  return canary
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

async function checkPage(browser, origin, path, viewport, canary) {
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
    await page.evaluate(
      probeExpression([
        [CANARY_FAMILY, "400", "normal", canary],
        ...probes.map((p) => [p.family, p.weight, p.style, p.han]),
      ]),
    )
    const [canaryFonts, ...fonts] = await drawnBy(page, probes.length + 1)
    // A character no installed font has is drawn as a box in the stack's first font, here the
    // page's own, so the probes could not tell a character missing from its file from one in it.
    if (canaryFonts.length === 0 || canaryFonts.some((f) => f.isCustomFont)) {
      throw new Error(
        `${path} ${viewport.width}: canary ${canary} ${hex(canary)} → ${describe(canaryFonts)}: ` +
          "no installed font draws it, so this check cannot see a character missing from a page's font",
      )
    }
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
  const pages = await filesEndingWith(dir, ".html")
  const paths = pages.map((file) => urlPath(dir, file)).sort()
  if (paths.length === 0) throw new Error(`no HTML pages in ${dir}`)
  const canary = await chooseCanary(pages, await filesEndingWith(dir, ".css"))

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
          failures.push(...(await checkPage(browser, server.url, path, viewport, canary)))
        }
      }),
    )
    for (const failure of failures.sort()) console.log(failure)
    console.log(
      `canary ${canary} ${hex(canary)}: drawn by a font that is not the page's on every page`,
    )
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
