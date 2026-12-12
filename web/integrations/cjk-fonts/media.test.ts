import { expect, it } from "vitest"

import { evaluateMedia, widthBoundaries } from "./media.ts"

it("widthBoundaries gives 0 and one boundary per width comparison", () => {
  expect(widthBoundaries(["(width >= 40rem)", "(min-width: 48rem)", "(max-width: 399px)"])).toEqual(
    [0, 399.01, 640, 768],
  )
  expect(widthBoundaries(["(width <= 30rem)", "(400px < width < 500px)"])).toEqual([
    0, 400.01, 480.01, 500,
  ])
})

it("evaluateMedia splits the buckets at 640", () => {
  expect(evaluateMedia("not all and (min-width: 40rem)", { width: 639.98, touch: false })).toBe(
    true,
  )
  expect(evaluateMedia("not all and (min-width: 40rem)", { width: 640, touch: false })).toBe(false)
})

it("evaluateMedia fixes light, no reduced motion and screen, and maps touch", () => {
  const desk = { width: 1000, touch: false }
  const phone = { width: 390, touch: true }
  expect(evaluateMedia("(prefers-color-scheme: dark)", desk)).toBe(false)
  expect(evaluateMedia("(prefers-color-scheme: light)", desk)).toBe(true)
  expect(evaluateMedia("(prefers-reduced-motion: reduce)", desk)).toBe(false)
  expect(evaluateMedia("print", desk)).toBe(false)
  expect(evaluateMedia("only screen and (min-width: 40rem)", desk)).toBe(true)
  expect(evaluateMedia("(hover: hover) and (pointer: fine)", desk)).toBe(true)
  expect(evaluateMedia("(hover:none)and (pointer:coarse)", desk)).toBe(false)
  expect(evaluateMedia("(hover:none)and (pointer:coarse)", phone)).toBe(true)
})
