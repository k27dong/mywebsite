import { FACES, type Face, type FaceId } from "./faces.ts"

function familyNames(list: string): string[] {
  const names: string[] = []
  let current = ""
  let quote: string | null = null
  for (let i = 0; i < list.length; i++) {
    const ch = list[i]
    if (ch === "\\") current += list[++i] ?? ""
    else if (quote) {
      if (ch === quote) quote = null
      else current += ch
    } else if (ch === '"' || ch === "'") quote = ch
    else if (ch === ",") {
      names.push(current)
      current = ""
    } else current += ch
  }
  names.push(current)
  return names.map((name) => name.trim().replace(/\s+/g, " ").toLowerCase())
}

function weightRange(face: Face): [number, number] {
  const [low, high = low] = face.weight.split(" ").map(Number)
  return [low, high]
}

function matchWeight(faces: Face[], desired: number): Face {
  const exact = faces.find((face) => {
    const [low, high] = weightRange(face)
    return low <= desired && desired <= high
  })
  if (exact) return exact
  const below = faces
    .filter((face) => weightRange(face)[1] < desired)
    .sort((a, b) => weightRange(b)[1] - weightRange(a)[1])
  const above = faces
    .filter((face) => weightRange(face)[0] > desired)
    .sort((a, b) => weightRange(a)[0] - weightRange(b)[0])
  if (desired < 400) return [...below, ...above][0]
  if (desired <= 500) {
    const upTo500 = above.filter((face) => weightRange(face)[0] <= 500)
    const past500 = above.filter((face) => weightRange(face)[0] > 500)
    return [...upTo500, ...below, ...past500][0]
  }
  return [...above, ...below][0]
}

export function chooseFace(fontFamily: string, weight: number): FaceId | null {
  for (const family of familyNames(fontFamily)) {
    const faces = FACES.filter((face) => face.family.toLowerCase() === family)
    if (faces.length > 0) return matchWeight(faces, weight).id
  }
  return null
}
