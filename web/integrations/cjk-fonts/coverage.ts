import { type Bucket, type FaceId, isHan } from "./faces.ts"

export class MissingGlyphError extends Error {
  name = "MissingGlyphError"
}

function charLabel(codePoint: number): string {
  const hex = codePoint.toString(16).toUpperCase().padStart(4, "0")
  return `${String.fromCodePoint(codePoint)} U+${hex}`
}

export function checkCoverage(
  page: string,
  bucket: Bucket,
  face: FaceId,
  chars: ReadonlySet<number>,
  cmap: ReadonlySet<number>,
): Set<number> {
  const where = `${page} (${bucket}, face ${face})`
  const missing = [...chars].filter((codePoint) => !cmap.has(codePoint))
  const missingHan = missing.filter(isHan)
  if (missingHan.length > 0) {
    throw new MissingGlyphError(`${where} has no glyph for ${missingHan.map(charLabel).join(", ")}`)
  }
  for (const codePoint of missing) {
    console.warn(`${where} has no glyph for ${charLabel(codePoint)}; it is left out of the subset`)
  }
  return new Set([...chars].filter((codePoint) => cmap.has(codePoint)))
}
