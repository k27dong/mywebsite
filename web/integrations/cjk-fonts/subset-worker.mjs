import { readFile } from "node:fs/promises"
import { parentPort } from "node:worker_threads"
import compress from "wawoff2/compress.js"

const HB_MEMORY_MODE_WRITABLE = 2
const HB_SUBSET_SETS_NAME_ID = 4
const HB_SUBSET_SETS_LAYOUT_FEATURE_TAG = 6

const wasm = await WebAssembly.compile(
  await readFile(new URL(import.meta.resolve("harfbuzzjs/dist/harfbuzz-subset.wasm"))),
)

// The module's memory is fixed at about 65 MB, so each source gets an instance of its own.
const sources = new Map()

async function openSource(sourcePath, fail) {
  const [bytes, instance] = await Promise.all([
    readFile(sourcePath),
    WebAssembly.instantiate(wasm, {}),
  ])
  const hb = instance.exports
  hb._initialize()
  const data = hb.malloc(bytes.byteLength)
  if (data === 0) throw fail("malloc")
  new Uint8Array(hb.memory.buffer, data, bytes.byteLength).set(bytes)
  const blob = hb.hb_blob_create(data, bytes.byteLength, HB_MEMORY_MODE_WRITABLE, 0, 0)
  const face = hb.hb_face_create(blob, 0)
  hb.hb_blob_destroy(blob)
  if (face === hb.hb_face_get_empty()) throw fail("hb_face_create")
  return { hb, face }
}

function subset({ hb, face }, codePoints, recipe, fail) {
  const input = hb.hb_subset_input_create_or_fail()
  if (input === 0) throw fail("hb_subset_input_create_or_fail")
  const unicodes = hb.hb_subset_input_unicode_set(input)
  for (const codePoint of codePoints) hb.hb_set_add(unicodes, codePoint)
  const nameIds = hb.hb_subset_input_set(input, HB_SUBSET_SETS_NAME_ID)
  for (const nameId of recipe.nameIds) hb.hb_set_add(nameIds, nameId)
  const features = hb.hb_subset_input_set(input, HB_SUBSET_SETS_LAYOUT_FEATURE_TAG)
  for (const tag of recipe.dropFeatures) hb.hb_set_del(features, Buffer.from(tag).readUInt32BE())
  hb.hb_subset_input_set_flags(
    input,
    Object.values(recipe.flags).reduce((flags, flag) => flags | flag, 0),
  )
  const result = hb.hb_subset_or_fail(face, input)
  hb.hb_subset_input_destroy(input)
  if (result === 0) throw fail("hb_subset_or_fail")
  const blob = hb.hb_face_reference_blob(result)
  const font = new Uint8Array(
    hb.memory.buffer,
    hb.hb_blob_get_data(blob, 0),
    hb.hb_blob_get_length(blob),
  ).slice()
  hb.hb_blob_destroy(blob)
  hb.hb_face_destroy(result)
  if (font.byteLength === 0) throw fail("hb_face_reference_blob")
  return font
}

async function handle({ id, sourcePath, codePoints, recipe }) {
  try {
    const fail = (call) =>
      new Error(`${call} failed for ${sourcePath} with ${codePoints.length} code points`)
    if (!sources.has(sourcePath)) sources.set(sourcePath, openSource(sourcePath, fail))
    const font = subset(await sources.get(sourcePath), codePoints, JSON.parse(recipe), fail)
    // compress returns a view into wawoff2's heap: send a copy, never the heap itself.
    const woff2 = (await compress(font)).slice()
    parentPort.postMessage({ id, woff2 }, [woff2.buffer])
  } catch (error) {
    parentPort.postMessage({ id, error })
  }
}

let queue = Promise.resolve()

parentPort.on("message", (message) => {
  // One job at a time: a compress result lives in wawoff2's heap only until its next call.
  queue = queue.then(() => handle(message))
})
