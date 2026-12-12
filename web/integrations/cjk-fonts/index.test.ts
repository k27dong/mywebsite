import * as hb from "harfbuzzjs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import { CssSyntaxError } from "postcss"
import { afterAll, expect, it } from "vitest"

import { FACES } from "./faces.ts"
import cjkFonts from "./index.ts"

const { decompress } = createRequire(import.meta.url)("wawoff2") as {
  decompress(woff2: Uint8Array): Promise<Uint8Array>
}

const ASCII = Array.from({ length: 0x7e - 0x20 + 1 }, (_, i) => 0x20 + i)

const tempDirs: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cjk-fonts-test-"))
  tempDirs.push(dir)
  return dir
}

afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true })))
})

async function build(page: string, body: string): Promise<{ dist: string; html: string }> {
  const dist = await tempDir()
  const file = join(dist, page, "index.html")
  await mkdir(dirname(file), { recursive: true })
  await writeFile(
    file,
    `<!doctype html><html><head><meta name="viewport" content="width=device-width"></head><body>${body}</body></html>`,
  )
  const { hooks } = cjkFonts()
  const config = {
    srcDir: new URL("../../", import.meta.url),
    cacheDir: pathToFileURL(`${await tempDir()}/`),
  }
  await hooks["astro:config:done"]!({ config } as never)
  await hooks["astro:build:done"]!({
    dir: pathToFileURL(`${dist}/`),
    logger: { info: () => {} },
  } as never)
  return { dist, html: await readFile(file, "utf8") }
}

it("gives each face no page uses a full-site file of ASCII alone", async () => {
  const { dist, html } = await build("", `<p style='font-family:"Source Han Serif"'>中文</p>`)
  const data = JSON.parse(
    /<script type="application\/json" id="cjk-fonts-data">(.*?)<\/script>/.exec(html)![1],
  )
  expect(Object.keys(data.site).sort()).toEqual(FACES.map((face) => face.id).sort())
  for (const face of FACES.filter((face) => face.id !== "400")) {
    const woff2 = await readFile(join(dist, data.site[face.id]))
    const font = new hb.Face(new hb.Blob(await decompress(woff2)))
    expect(new Set(font.collectUnicodes())).toEqual(new Set(ASCII))
  }
}, 60_000)

it("names the page in an error from its CSS, with that error as the cause", async () => {
  const error = await build("blog/broken", "<style>p{</style><p>中</p>").catch((e: Error) => e)
  expect(error).toBeInstanceOf(Error)
  expect((error as Error).message).toMatch(/^\/blog\/broken\/: .*Unclosed block/)
  expect((error as Error).cause).toBeInstanceOf(CssSyntaxError)
})
