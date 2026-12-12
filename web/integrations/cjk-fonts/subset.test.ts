import * as hb from "harfbuzzjs"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { afterAll, beforeAll, expect, it } from "vitest"

import { FACES } from "./faces.ts"
import { FontSubsetter } from "./subset.ts"

const { decompress } = createRequire(import.meta.url)("wawoff2") as {
  decompress(woff2: Uint8Array): Promise<Uint8Array>
}

const sourceDir = new URL("../../assets/", import.meta.url)
const ASCII = Array.from({ length: 0x7e - 0x20 + 1 }, (_, i) => 0x20 + i)
const SAMPLE = new Set([...[..."中文ABC"].map((c) => c.codePointAt(0)!), ...ASCII])

const tempDirs: string[] = []

async function emptyCache(): Promise<URL> {
  const dir = await mkdtemp(join(tmpdir(), "cjk-subset-test-"))
  tempDirs.push(dir)
  return pathToFileURL(`${dir}/`)
}

async function decode(woff2: Uint8Array): Promise<hb.Face> {
  return new hb.Face(new hb.Blob(await decompress(woff2)))
}

function glyphCount(font: hb.Face): number {
  const maxp = font.referenceTable("maxp")!
  return new DataView(maxp.buffer, maxp.byteOffset, maxp.byteLength).getUint16(4)
}

function hanSample(cmap: ReadonlySet<number>, count: number): Set<number> {
  const uro = [...cmap].filter((cp) => cp >= 0x4e00 && cp <= 0x9fff).sort((a, b) => a - b)
  // A sample spread over the block needs 1.9 glyphs a character with HarfBuzz's default features.
  const step = Math.floor(uro.length / count)
  return new Set(uro.filter((_, i) => i % step === 0).slice(0, count))
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

let shared: FontSubsetter

beforeAll(async () => {
  shared = await FontSubsetter.create({ sourceDir, cacheDir: await emptyCache(), workers: 1 })
})

afterAll(async () => {
  await shared.close()
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true })))
})

it("keepsRequestedCodePoints", async () => {
  const font = await decode(await shared.subset("500", SAMPLE))
  expect(new Set(font.collectUnicodes())).toEqual(SAMPLE)
})

it("keepsLicenseNames", async () => {
  const font = await decode(await shared.subset("500", SAMPLE))
  expect(font.listNames().map((name) => name.nameId)).toEqual(expect.arrayContaining([0, 13, 14]))
  expect(font.getName(6, "en")).toBe("NotoSerifCJKsc-Medium")
})

it("dropsRegionalForms", async () => {
  const han = hanSample(shared.coverage("500"), 2400)
  const font = await decode(await shared.subset("500", han))
  expect(han.size).toBe(2400)
  expect(glyphCount(font)).toBeLessThanOrEqual(1.15 * han.size)
}, 60_000)

it("allSourcesInOneWorker", async () => {
  const subsetter = await FontSubsetter.create({
    sourceDir,
    cacheDir: await emptyCache(),
    workers: 1,
  })
  try {
    for (const face of FACES) {
      const set = hanSample(subsetter.coverage(face.id), 7000)
      const font = await decode(await subsetter.subset(face.id, set))
      expect(new Set(font.collectUnicodes())).toEqual(set)
    }
  } finally {
    await subsetter.close()
  }
}, 300_000)

it("deterministic", async () => {
  const warm = await FontSubsetter.create({ sourceDir, cacheDir: await emptyCache(), workers: 1 })
  const set = hanSample(warm.coverage("500"), 2400)
  await warm.subset("500", SAMPLE)
  const first = await warm.subset("500", set)
  expect(await warm.close()).toEqual({ hits: 0, misses: 2, pruned: 0 })
  const cold = await FontSubsetter.create({ sourceDir, cacheDir: await emptyCache(), workers: 1 })
  const second = await cold.subset("500", set)
  expect(await cold.close()).toEqual({ hits: 0, misses: 1, pruned: 0 })
  expect(sha256(second)).toBe(sha256(first))
}, 60_000)

it("cacheHit", async () => {
  const cacheDir = await emptyCache()
  const first = await FontSubsetter.create({ sourceDir, cacheDir, workers: 1 })
  const made = await first.subset("500", SAMPLE)
  await first.close()
  const second = await FontSubsetter.create({ sourceDir, cacheDir, workers: 1 })
  const cached = await second.subset("500", SAMPLE)
  expect(await second.close()).toEqual({ hits: 1, misses: 0, pruned: 0 })
  expect(sha256(cached)).toBe(sha256(made))
})

it("sharesConcurrentRequests", async () => {
  const subsetter = await FontSubsetter.create({
    sourceDir,
    cacheDir: await emptyCache(),
    workers: 2,
  })
  const [a, b] = await Promise.all([
    subsetter.subset("500", SAMPLE),
    subsetter.subset("500", new Set(SAMPLE)),
  ])
  expect(await subsetter.close()).toEqual({ hits: 0, misses: 1, pruned: 0 })
  expect(sha256(b)).toBe(sha256(a))
})

it("prunes", async () => {
  const cacheDir = await emptyCache()
  const entries = join(fileURLToPath(cacheDir), "cjk-fonts")
  const unused = `${"0".repeat(64)}.woff2`
  await mkdir(entries, { recursive: true })
  await writeFile(join(entries, unused), "unused")
  const subsetter = await FontSubsetter.create({ sourceDir, cacheDir, workers: 1 })
  await subsetter.subset("500", SAMPLE)
  expect(await subsetter.close()).toEqual({ hits: 0, misses: 1, pruned: 1 })
  const left = await readdir(entries)
  expect(left).not.toContain(unused)
  expect(left).toHaveLength(1)
})
