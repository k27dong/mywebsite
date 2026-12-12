import * as hb from "harfbuzzjs"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { Worker } from "node:worker_threads"

import { FACES, type FaceId } from "./faces.ts"

const require = createRequire(import.meta.url)

function installedVersion(packageJson: string): string {
  return (JSON.parse(readFileSync(packageJson, "utf8")) as { version: string }).version
}

export const SUBSET_RECIPE = JSON.stringify({
  // Read from the installed packages, so that upgrading either one changes every cache key.
  harfbuzzjs: installedVersion(
    // The exports map hides harfbuzzjs/package.json; reach it from the .wasm file's folder.
    join(dirname(require.resolve("harfbuzzjs/dist/harfbuzz-subset.wasm")), "../package.json"),
  ),
  wawoff2: installedVersion(require.resolve("wawoff2/package.json")),
  flags: { NO_HINTING: 1, DESUBROUTINIZE: 4 },
  nameIds: [0, 1, 2, 3, 4, 5, 6, 13, 14],
  dropFeatures: ["locl", "vert", "vrt2", "vkrn", "vpal", "valt", "vhal"],
})

const WORKER = new URL("./subset-worker.mjs", import.meta.url)
// The worker's code shapes every file it makes, so a change to it changes every cache key.
const WORKER_SHA256 = createHash("sha256").update(readFileSync(WORKER)).digest("hex")

interface Source {
  path: string
  sha256: string
  cmap: ReadonlySet<number>
}

interface Job {
  resolve(woff2: Uint8Array): void
  reject(error: unknown): void
}

interface Lane {
  worker: Worker
  jobs: Map<number, Job>
  stopped?: unknown
}

type Reply = { id: number; woff2: Uint8Array } | { id: number; error: unknown }

export class FontSubsetter {
  #sources: Map<FaceId, Source>
  #entryDir: string
  #lanes: Lane[]
  #used = new Set<string>()
  #inFlight = new Map<string, Promise<Uint8Array>>()
  #nextId = 0
  #hits = 0
  #misses = 0

  private constructor(sources: Map<FaceId, Source>, entryDir: string, workers: number) {
    this.#sources = sources
    this.#entryDir = entryDir
    this.#lanes = Array.from({ length: workers }, () => {
      const lane: Lane = {
        worker: new Worker(WORKER),
        jobs: new Map(),
      }
      const stop = (error: unknown) => {
        lane.stopped ??= error
        for (const job of lane.jobs.values()) job.reject(lane.stopped)
        lane.jobs.clear()
      }
      lane.worker.on("message", (reply: Reply) => {
        const job = lane.jobs.get(reply.id)!
        lane.jobs.delete(reply.id)
        if ("error" in reply) job.reject(reply.error)
        else job.resolve(reply.woff2)
      })
      lane.worker.on("error", stop)
      lane.worker.on("exit", (code) =>
        stop(new Error(`The subset worker exited with code ${code}`)),
      )
      return lane
    })
  }

  static async create(opts: {
    sourceDir: URL
    cacheDir: URL
    workers: number
  }): Promise<FontSubsetter> {
    const entryDir = join(fileURLToPath(opts.cacheDir), "cjk-fonts")
    await mkdir(entryDir, { recursive: true })
    const sources = new Map<FaceId, Source>()
    for (const face of FACES) {
      const path = join(fileURLToPath(opts.sourceDir), face.source)
      const bytes = await readFile(path)
      sources.set(face.id, {
        path,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        cmap: new Set(new hb.Face(new hb.Blob(bytes)).collectUnicodes()),
      })
    }
    return new FontSubsetter(sources, entryDir, opts.workers)
  }

  coverage(face: FaceId): ReadonlySet<number> {
    return this.#sources.get(face)!.cmap
  }

  async subset(face: FaceId, codePoints: ReadonlySet<number>): Promise<Uint8Array> {
    const source = this.#sources.get(face)!
    const sorted = Uint32Array.from(codePoints).sort()
    const key = createHash("sha256")
      .update(`${source.sha256}|${SUBSET_RECIPE}|${WORKER_SHA256}|${sorted.join(",")}`)
      .digest("hex")
    this.#used.add(`${key}.woff2`)
    // Two jobs for one key would both write <key>.tmp, and the second rename would fail.
    let woff2 = this.#inFlight.get(key)
    if (woff2 === undefined) {
      woff2 = this.#readOrMake(key, source.path, sorted).finally(() => this.#inFlight.delete(key))
      this.#inFlight.set(key, woff2)
    }
    return woff2
  }

  async #readOrMake(key: string, sourcePath: string, codePoints: Uint32Array): Promise<Uint8Array> {
    const file = join(this.#entryDir, `${key}.woff2`)
    try {
      const cached = await readFile(file)
      this.#hits++
      return cached
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
    this.#misses++
    const woff2 = await this.#run(sourcePath, codePoints)
    const temp = join(this.#entryDir, `${key}.tmp`)
    await writeFile(temp, woff2)
    await rename(temp, file)
    return woff2
  }

  #run(sourcePath: string, codePoints: Uint32Array): Promise<Uint8Array> {
    const lane = this.#lanes.reduce((least, lane) =>
      lane.jobs.size < least.jobs.size ? lane : least,
    )
    return new Promise((resolve, reject) => {
      if (lane.stopped !== undefined) return reject(lane.stopped)
      const id = this.#nextId++
      lane.jobs.set(id, { resolve, reject })
      lane.worker.postMessage({ id, sourcePath, codePoints, recipe: SUBSET_RECIPE })
    })
  }

  async close(options: {
    prune: boolean
  }): Promise<{ hits: number; misses: number; pruned: number }> {
    await Promise.allSettled(this.#inFlight.values())
    await Promise.all(this.#lanes.map((lane) => lane.worker.terminate()))
    let pruned = 0
    if (options.prune) {
      for (const name of await readdir(this.#entryDir)) {
        if (this.#used.has(name)) continue
        await unlink(join(this.#entryDir, name))
        pruned++
      }
    }
    return { hits: this.#hits, misses: this.#misses, pruned }
  }
}
