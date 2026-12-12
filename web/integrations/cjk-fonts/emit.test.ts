import { type Element, isTag } from "domhandler"
import { parseDocument } from "htmlparser2"
import { readFileSync } from "node:fs"
import { gzipSync } from "node:zlib"
import { expect, it } from "vitest"

import { type PageFonts, injectHead, pagePath, renderHead } from "./emit.ts"
import { BUCKET_MEDIA, FACES, LOADER_CONSTANTS } from "./faces.ts"

const LOADER = readFileSync(new URL("./loader.js", import.meta.url), "utf8")

const PAGE: PageFonts = {
  files: {
    mobile: {
      "500": "/_astro/cjk-page-500.aaaaaaaaaa.woff2",
      "800": "/_astro/cjk-page-800.cccccccccc.woff2",
    },
    desktop: {
      "400": "/_astro/cjk-page-400.bbbbbbbbbb.woff2",
      "800": "/_astro/cjk-page-800.cccccccccc.woff2",
    },
  },
  site: {
    "400": "/_astro/cjk-site-400.0000000400.woff2",
    "500": "/_astro/cjk-site-500.0000000500.woff2",
    "600": "/_astro/cjk-site-600.0000000600.woff2",
    "700": "/_astro/cjk-site-700.0000000700.woff2",
    "800": "/_astro/cjk-site-800.0000000800.woff2",
  },
  manifest: "/_astro/cjk-manifest.0123456789.json",
}

function headElements(head: string): Element[] {
  return parseDocument(head).children.filter(isTag)
}

function text(element: Element): string {
  return element.children.map((child) => ("data" in child ? child.data : "")).join("")
}

it("renderHead declares one face per style, in faces.ts order, with local() names before the file", () => {
  const styles = headElements(renderHead(PAGE, LOADER)).filter((el) => el.name === "style")
  expect(styles.map((el) => [el.attribs["data-cjk-face"], el.attribs.media])).toEqual([
    ["500", BUCKET_MEDIA.mobile],
    ["800", BUCKET_MEDIA.mobile],
    ["400", BUCKET_MEDIA.desktop],
    ["800", BUCKET_MEDIA.desktop],
  ])
  for (const style of styles) {
    const face = FACES.find((f) => f.id === style.attribs["data-cjk-face"])!
    const bucket = style.attribs.media === BUCKET_MEDIA.mobile ? "mobile" : "desktop"
    const css = text(style)
    expect(css.match(/@font-face/g)).toHaveLength(1)
    expect(css).toContain(`font-family:"${face.family}"`)
    expect(css).toContain(`font-weight:${face.weight}`)
    expect(css).toContain("font-display:block")
    const src = [
      ...face.local.map((name) => `local("${name}")`),
      `url("${PAGE.files[bucket][face.id]}") format("woff2")`,
    ].join(",")
    expect(css).toContain(`src:${src};`)
  }
})

it("renderHead writes the page contract as JSON, then the loader with its constants filled in", () => {
  const [data, loader, ...rest] = headElements(renderHead(PAGE, LOADER)).filter(
    (el) => el.name !== "style",
  )
  expect(rest).toEqual([])
  expect(data.name).toBe("script")
  expect(data.attribs).toEqual({ type: "application/json", id: "cjk-fonts-data" })
  expect(JSON.parse(text(data))).toEqual({
    page: PAGE.files,
    site: PAGE.site,
    manifest: PAGE.manifest,
  })
  expect(loader.name).toBe("script")
  expect(loader.attribs).toEqual({})
  expect(text(loader)).toBe(LOADER.replace("__CJK_FACES__", () => JSON.stringify(LOADER_CONSTANTS)))
  expect(gzipSync(text(loader), { level: 9 }).byteLength).toBeLessThan(2500)
})

it("renderHead gives a face's two widths different style text, even for one file", () => {
  const same = {
    ...PAGE,
    files: { mobile: { "600": "/_astro/x.woff2" }, desktop: { "600": "/_astro/x.woff2" } },
  }
  const styles = headElements(renderHead(same, LOADER)).filter((el) => el.name === "style")
  expect(styles).toHaveLength(2)
  expect(text(styles[0])).not.toBe(text(styles[1]))
})

it("renderHead refuses a loader without exactly one placeholder", () => {
  expect(() => renderHead(PAGE, "const CJK = {}")).toThrow("__CJK_FACES__")
  expect(() => renderHead(PAGE, `${LOADER}\n__CJK_FACES__`)).toThrow("__CJK_FACES__")
})

it("injectHead inserts right after the viewport meta", () => {
  const html =
    '<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>t</title></head></html>'
  expect(injectHead(html, "<!--fonts-->")).toBe(
    '<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><!--fonts--><title>t</title></head></html>',
  )
})

it("injectHead throws without a viewport meta, and with two", () => {
  expect(() => injectHead('<html><head><meta charset="utf-8"></head></html>', "x")).toThrow(
    "viewport",
  )
  const two = '<head><meta name="viewport" content="a"><meta name="viewport" content="b"></head>'
  expect(() => injectHead(two, "x")).toThrow("viewport")
})

it("pagePath gives a built page's decoded URL path", () => {
  expect(pagePath("dist/book/百年孤独/index.html", "dist")).toBe("/book/百年孤独/")
  expect(pagePath("dist/index.html", "dist")).toBe("/")
  expect(pagePath("dist/404.html", "dist")).toBe("/404.html")
})
