import type { AstroIntegration, AstroIntegrationLogger } from "astro"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises"
import { availableParallelism } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { MissingGlyphError, checkCoverage } from "./coverage.ts"
import { type PageFonts, injectHead, pagePath, renderHead } from "./emit.ts"
import { type Bucket, FACES, type FaceId, type PageChars, isHan } from "./faces.ts"
import { UnsupportedCssError } from "./media.ts"
import { collectPageChars } from "./page-text.ts"
import { FontSubsetter } from "./subset.ts"

const BUCKETS: readonly Bucket[] = ["mobile", "desktop"]
const ASCII = Array.from({ length: 0x7e - 0x20 + 1 }, (_, i) => 0x20 + i)
const OUT_DIR = "_astro"

type Kind = "page" | "site" | "manifest"

interface Page {
  file: string
  path: string
  html: string
  faces: PageChars
}

interface Output {
  kind: Kind
  face: FaceId | null
  bytes: Uint8Array
}

export default function cjkFonts(): AstroIntegration {
  let sourceDir: URL
  let cacheDir: URL
  return {
    name: "cjk-fonts",
    hooks: {
      "astro:config:setup": ({ command, injectScript }) => {
        if (command !== "dev") return
        const devFaces = fileURLToPath(new URL("./dev-faces.css", import.meta.url))
        injectScript("page-ssr", `import ${JSON.stringify(devFaces)}`)
      },
      "astro:config:done": ({ config }) => {
        sourceDir = new URL("assets/", config.srcDir)
        cacheDir = config.cacheDir
      },
      "astro:build:done": async ({ dir, logger }) => {
        await buildFonts(fileURLToPath(dir), sourceDir, cacheDir, logger)
      },
    },
  }
}

async function buildFonts(
  distDir: string,
  sourceDir: URL,
  cacheDir: URL,
  logger: AstroIntegrationLogger,
): Promise<void> {
  const started = performance.now()
  const pages = await readPages(distDir)
  const subsetter = await FontSubsetter.create({
    sourceDir,
    cacheDir,
    workers: Math.min(4, availableParallelism()),
  })
  let outputs: Output[]
  try {
    outputs = await writeFonts(distDir, pages, subsetter)
  } catch (error) {
    await subsetter.close({ prune: false })
    throw error
  }
  const { hits, misses } = await subsetter.close({ prune: true })

  const total = (kind: Kind, face?: FaceId) =>
    size(
      outputs
        .filter((output) => output.kind === kind && (face === undefined || output.face === face))
        .reduce((sum, output) => sum + output.bytes.byteLength, 0),
    )
  const site = FACES.map((face) => `${face.id} ${total("site", face.id)}`).join(", ")
  const seconds = ((performance.now() - started) / 1000).toFixed(1)
  logger.info(
    `${pages.length} pages, ${outputs.length} files: page ${total("page")}, site ${total("site")} ` +
      `(${site}), manifest ${total("manifest")}; cache ${hits} hits, ${misses} misses; ${seconds} s`,
  )
}

async function readPages(distDir: string): Promise<Page[]> {
  const names = (await readdir(distDir, { recursive: true })).filter((name) =>
    name.endsWith(".html"),
  )
  const stylesheets = new Map<string, string>()
  const pages: Page[] = []
  for (const name of names.sort()) {
    const file = join(distDir, name)
    const path = pagePath(file, distDir)
    const html = await readFile(file, "utf8")
    const readStylesheet = (href: string): string => {
      if (!/^\/(?!\/)/.test(href)) {
        throw new Error(`${path} links the stylesheet ${href}, which is not a path on this site`)
      }
      let css = stylesheets.get(href)
      if (css === undefined) {
        css = readFileSync(join(distDir, decodeURIComponent(href)), "utf8")
        stylesheets.set(href, css)
      }
      return css
    }
    let chars: PageChars
    try {
      chars = collectPageChars(html, readStylesheet)
    } catch (error) {
      if (error instanceof UnsupportedCssError) {
        throw new UnsupportedCssError(`${path}: ${error.message}`)
      }
      throw error
    }
    const faces: PageChars = { mobile: new Map(), desktop: new Map() }
    for (const bucket of BUCKETS) {
      for (const [face, codePoints] of chars[bucket]) {
        if ([...codePoints].some(isHan)) faces[bucket].set(face, new Set([...codePoints, ...ASCII]))
      }
    }
    pages.push({ file, path, html, faces })
  }
  return pages
}

async function writeFonts(
  distDir: string,
  pages: Page[],
  subsetter: FontSubsetter,
): Promise<Output[]> {
  const missing: string[] = []
  const checked = pages.map((page) => {
    const faces: PageChars = { mobile: new Map(), desktop: new Map() }
    for (const bucket of BUCKETS) {
      for (const [face, codePoints] of page.faces[bucket]) {
        try {
          const kept = checkCoverage(page.path, bucket, face, codePoints, subsetter.coverage(face))
          faces[bucket].set(face, kept)
        } catch (error) {
          if (!(error instanceof MissingGlyphError)) throw error
          missing.push(error.message)
        }
      }
    }
    return faces
  })
  if (missing.length > 0) throw new MissingGlyphError(missing.join("\n"))

  const siteSets = new Map<FaceId, Set<number>>()
  for (const faces of checked) {
    for (const bucket of BUCKETS) {
      for (const [face, codePoints] of faces[bucket]) {
        const set = siteSets.get(face) ?? new Set<number>()
        siteSets.set(face, set)
        for (const codePoint of codePoints) set.add(codePoint)
      }
    }
  }
  for (const face of FACES) {
    if (!siteSets.has(face.id)) throw new Error(`No page has Han text in face ${face.id}`)
  }

  const jobs = new Map<string, Promise<Uint8Array>>()
  const subset = (face: FaceId, codePoints: ReadonlySet<number>): Promise<Uint8Array> => {
    const key = `${face}:${[...codePoints].sort((a, b) => a - b).join(",")}`
    let job = jobs.get(key)
    if (job === undefined) {
      job = subsetter.subset(face, codePoints)
      jobs.set(key, job)
    }
    return job
  }
  // Each worker cuts one subset at a time, so the large full-site sets start first and spread
  // over the workers instead of queueing behind page sets.
  const siteJobs = FACES.map((face) => subset(face.id, siteSets.get(face.id)!))
  const pageJobs = checked.flatMap((faces, page) =>
    BUCKETS.flatMap((bucket) =>
      [...faces[bucket]].map(([face, codePoints]) => ({
        page,
        bucket,
        face,
        bytes: subset(face, codePoints),
      })),
    ),
  )
  const [siteBytes, pageBytes] = await Promise.all([
    Promise.all(siteJobs),
    Promise.all(pageJobs.map((job) => job.bytes)),
  ])

  const outputs = new Map<string, Output>()
  const add = (output: Output, extension: string): string => {
    const hash = createHash("sha256").update(output.bytes).digest("hex").slice(0, 10)
    const stem = output.face ? `${output.kind}-${output.face}` : output.kind
    const name = `cjk-${stem}.${hash}.${extension}`
    outputs.set(name, output)
    return `/${OUT_DIR}/${name}`
  }
  const site = Object.fromEntries(
    FACES.map((face, i) => [
      face.id,
      add({ kind: "site", face: face.id, bytes: siteBytes[i] }, "woff2"),
    ]),
  ) as Record<FaceId, string>
  const files = pages.map((): PageFonts["files"] => ({ mobile: {}, desktop: {} }))
  for (const [i, { page, bucket, face }] of pageJobs.entries()) {
    files[page][bucket][face] = add({ kind: "page", face, bytes: pageBytes[i] }, "woff2")
  }
  const manifestJson = JSON.stringify({
    pages: Object.fromEntries(pages.map((page, i) => [page.path, files[i]])),
  })
  const manifest = add(
    { kind: "manifest", face: null, bytes: new TextEncoder().encode(manifestJson) },
    "json",
  )

  await mkdir(join(distDir, OUT_DIR), { recursive: true })
  for (const [name, output] of outputs) await writeFile(join(distDir, OUT_DIR, name), output.bytes)

  const loader = await readFile(new URL("./loader.js", import.meta.url), "utf8")
  for (const [i, page] of pages.entries()) {
    const head = renderHead({ files: files[i], site, manifest }, loader)
    let html: string
    try {
      html = injectHead(page.html, head)
    } catch (error) {
      throw new Error(`Cannot add the Chinese fonts to ${page.path}`, { cause: error })
    }
    await writeFile(page.file, html)
  }
  return [...outputs.values()]
}

function size(bytes: number): string {
  return bytes >= 1e6 ? `${(bytes / 1e6).toFixed(2)} MB` : `${(bytes / 1e3).toFixed(1)} KB`
}
