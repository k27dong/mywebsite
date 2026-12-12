import { expect, it, vi } from "vitest"

import { MissingGlyphError, checkCoverage } from "./coverage.ts"

const cmap = new Set([..."中文"].map((c) => c.codePointAt(0)!))

it("throwsOnMissingHan", () => {
  const check = () =>
    checkCoverage("/book/高祖本纪/", "mobile", "500", new Set([0x4e2d, 0x2cd10]), cmap)
  expect(check).toThrow(MissingGlyphError)
  expect(check).toThrow("U+2CD10")
  expect(check).toThrow("/book/高祖本纪/")
})

it("warnsOnOther", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
  try {
    const kept = checkCoverage("/", "desktop", "400", new Set([0x4e2d, 0x1f600]), cmap)
    expect(kept).toEqual(new Set([0x4e2d]))
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("U+1F600"))
  } finally {
    warn.mockRestore()
  }
})
