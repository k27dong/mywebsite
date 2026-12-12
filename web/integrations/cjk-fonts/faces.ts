export type FaceId = "400" | "500" | "600" | "700" | "800"
export type Bucket = "mobile" | "desktop"
export type PageChars = Record<Bucket, Map<FaceId, Set<number>>>

export interface Face {
  id: FaceId
  family: string
  weight: string
  source: string
  postScriptName: string
  local: readonly string[]
}

export const FACES: readonly Face[] = [
  {
    id: "400",
    family: "Source Han Serif",
    weight: "400",
    source: "NotoSerifCJKsc-Regular.otf",
    postScriptName: "NotoSerifCJKsc-Regular",
    local: [
      "Source Han Serif SC",
      "SourceHanSerifSC-Regular",
      "Noto Serif CJK SC",
      "NotoSerifCJKsc-Regular",
    ],
  },
  {
    id: "500",
    family: "Source Han Serif",
    weight: "500",
    source: "NotoSerifCJKsc-Medium.otf",
    postScriptName: "NotoSerifCJKsc-Medium",
    local: [
      "Source Han Serif SC Medium",
      "SourceHanSerifSC-Medium",
      "Noto Serif CJK SC Medium",
      "NotoSerifCJKsc-Medium",
    ],
  },
  {
    id: "600",
    family: "Source Han Serif",
    weight: "600",
    source: "NotoSerifCJKsc-SemiBold.otf",
    postScriptName: "NotoSerifCJKsc-SemiBold",
    local: [
      "Source Han Serif SC SemiBold",
      "SourceHanSerifSC-SemiBold",
      "Noto Serif CJK SC SemiBold",
      "NotoSerifCJKsc-SemiBold",
    ],
  },
  {
    id: "700",
    family: "Source Han Serif",
    weight: "700",
    source: "NotoSerifCJKsc-Bold.otf",
    postScriptName: "NotoSerifCJKsc-Bold",
    local: [
      "Source Han Serif SC Bold",
      "SourceHanSerifSC-Bold",
      "Noto Serif CJK SC Bold",
      "NotoSerifCJKsc-Bold",
    ],
  },
  {
    id: "800",
    family: "Noto Serif SC ExtraBold",
    weight: "600 900",
    source: "NotoSerifCJKsc-ExtraBold.otf",
    postScriptName: "NotoSerifCJKsc-ExtraBold",
    local: [],
  },
]

export const BUCKET_MEDIA: Record<Bucket, string> = {
  mobile: "not all and (min-width: 40rem)",
  desktop: "(min-width: 40rem)",
}

export const BODY_FACE: Record<Bucket, FaceId> = { mobile: "500", desktop: "400" }

export const BACKGROUND_FACES: readonly FaceId[] = ["800", "600", "700"]

// The inline loader cannot import modules, so its copy of these values is filled in at build time.
export const LOADER_CONSTANTS = {
  faces: Object.fromEntries(FACES.map((f) => [f.id, { family: f.family, weight: f.weight }])),
  media: BUCKET_MEDIA,
  body: BODY_FACE,
  background: BACKGROUND_FACES,
}

const HAN = /^\p{Script=Han}$/u

export function isHan(codePoint: number): boolean {
  return (
    HAN.test(String.fromCodePoint(codePoint)) ||
    (codePoint >= 0x3000 && codePoint <= 0x303f) ||
    (codePoint >= 0xff00 && codePoint <= 0xffef)
  )
}
