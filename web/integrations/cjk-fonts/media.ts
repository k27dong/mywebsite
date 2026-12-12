export interface MediaContext {
  width: number
  touch: boolean
}

export class UnsupportedCssError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "UnsupportedCssError"
  }
}

type Comparison = "<" | "<=" | ">" | ">=" | "="

type Condition =
  | { kind: "type"; matches: boolean }
  | { kind: "not"; condition: Condition }
  | { kind: "and" | "or"; conditions: Condition[] }
  | { kind: "width"; op: Comparison; px: number }
  | { kind: "feature"; name: string; value: string | null }

type Token =
  | { type: "punct"; text: string }
  | { type: "number"; value: number; unit: string }
  | { type: "ident"; text: string }

interface Feature {
  values: readonly string[]
  value: (ctx: MediaContext) => string
}

const MEDIA_TYPES = new Map([
  ["all", true],
  ["screen", true],
  ["print", false],
])

const HOVER: Feature = { values: ["none", "hover"], value: (ctx) => (ctx.touch ? "none" : "hover") }
const POINTER: Feature = {
  values: ["none", "coarse", "fine"],
  value: (ctx) => (ctx.touch ? "coarse" : "fine"),
}

const FEATURES = new Map<string, Feature>([
  ["hover", HOVER],
  ["any-hover", HOVER],
  ["pointer", POINTER],
  ["any-pointer", POINTER],
  ["prefers-color-scheme", { values: ["light", "dark"], value: () => "light" }],
  ["prefers-reduced-motion", { values: ["no-preference", "reduce"], value: () => "no-preference" }],
])

const WIDTH_FEATURES = new Set(["width", "min-width", "max-width"])

const FLIPPED = new Map<string, Comparison>([
  ["<", ">"],
  ["<=", ">="],
  [">", "<"],
  [">=", "<="],
  ["=", "="],
])

const TOKEN = /\s*(?:(<=|>=|[<>=():,])|(-?(?:\d+\.?\d*|\.\d+))([a-z%]*)|([a-z-][a-z0-9-]*))/y

function tokenize(query: string): Token[] {
  const text = query.toLowerCase()
  const tokens: Token[] = []
  let index = 0
  while (text.slice(index).trim() !== "") {
    TOKEN.lastIndex = index
    const match = TOKEN.exec(text)
    if (!match) throw new UnsupportedCssError(`cannot read media query "${query}"`)
    index = TOKEN.lastIndex
    if (match[1]) tokens.push({ type: "punct", text: match[1] })
    else if (match[2]) tokens.push({ type: "number", value: Number(match[2]), unit: match[3] })
    else tokens.push({ type: "ident", text: match[4] })
  }
  return tokens
}

function parseQueryList(query: string): Condition[] {
  const tokens = tokenize(query)
  let pos = 0

  const fail = (): never => {
    throw new UnsupportedCssError(`unsupported media query "${query}"`)
  }
  const ident = (token: Token | undefined): string | null =>
    token?.type === "ident" ? token.text : null
  const isPunct = (token: Token | undefined, text: string) =>
    token?.type === "punct" && token.text === text
  const skipPunct = (text: string) => {
    if (!isPunct(tokens[pos], text)) fail()
    pos++
  }
  const comparison = (token: Token | undefined): Comparison | null =>
    token?.type === "punct" && FLIPPED.has(token.text) ? (token.text as Comparison) : null
  const flip = (op: Comparison): Comparison => FLIPPED.get(op) ?? fail()

  const length = (token: Token | undefined): number => {
    if (token?.type !== "number") return fail()
    if (token.unit === "px" || (token.unit === "" && token.value === 0)) return token.value
    if (token.unit === "rem" || token.unit === "em") return token.value * 16
    return fail()
  }

  const feature = (): Condition => {
    const start = pos
    while (pos < tokens.length && !isPunct(tokens[pos], ")")) pos++
    const parts = tokens.slice(start, pos)
    const nameAt = parts.findIndex((token) => token.type === "ident")
    const name = ident(parts[nameAt])
    if (name === null) return fail()
    const known = FEATURES.get(name)
    if (!known && !WIDTH_FEATURES.has(name)) {
      throw new UnsupportedCssError(`unknown media feature "${name}" in "${query}"`)
    }
    const [a, b, c, d, e] = parts
    if (parts.length === 1 && known) return { kind: "feature", name, value: null }
    if (parts.length === 3 && nameAt === 0 && isPunct(b, ":")) {
      if (name === "min-width") return { kind: "width", op: ">=", px: length(c) }
      if (name === "max-width") return { kind: "width", op: "<=", px: length(c) }
      if (name === "width") return { kind: "width", op: "=", px: length(c) }
      const value = ident(c)
      if (value !== null && known?.values.includes(value)) return { kind: "feature", name, value }
      return fail()
    }
    if (name !== "width") return fail()
    const op = comparison(b)
    const op2 = comparison(d)
    if (parts.length === 3 && op && nameAt === 0) return { kind: "width", op, px: length(c) }
    if (parts.length === 3 && op && nameAt === 2) {
      return { kind: "width", op: flip(op), px: length(a) }
    }
    if (parts.length === 5 && op && op2 && nameAt === 2) {
      return {
        kind: "and",
        conditions: [
          { kind: "width", op: flip(op), px: length(a) },
          { kind: "width", op: op2, px: length(e) },
        ],
      }
    }
    return fail()
  }

  const inParens = (): Condition => {
    skipPunct("(")
    const nested = isPunct(tokens[pos], "(") || ident(tokens[pos]) === "not"
    const result = nested ? condition(true) : feature()
    skipPunct(")")
    return result
  }

  const condition = (allowOr: boolean): Condition => {
    if (ident(tokens[pos]) === "not") {
      pos++
      return { kind: "not", condition: inParens() }
    }
    const first = inParens()
    const joiner = ident(tokens[pos])
    if (joiner === "and" || (allowOr && joiner === "or")) {
      const conditions = [first]
      while (ident(tokens[pos]) === joiner) {
        pos++
        conditions.push(inParens())
      }
      return { kind: joiner, conditions }
    }
    return first
  }

  const mediaQuery = (): Condition => {
    const prefix = ident(tokens[pos])
    const prefixed = (prefix === "not" || prefix === "only") && ident(tokens[pos + 1]) !== null
    if (prefixed) pos++
    const type = ident(tokens[pos])
    if (type === null || type === "not") return prefixed ? fail() : condition(true)
    const matches = MEDIA_TYPES.get(type)
    if (matches === undefined) {
      throw new UnsupportedCssError(`unknown media type "${type}" in "${query}"`)
    }
    pos++
    let result: Condition = { kind: "type", matches }
    if (ident(tokens[pos]) === "and") {
      pos++
      result = { kind: "and", conditions: [result, condition(false)] }
    }
    return prefixed && prefix === "not" ? { kind: "not", condition: result } : result
  }

  const list: Condition[] = []
  while (pos < tokens.length) {
    list.push(mediaQuery())
    if (pos < tokens.length) skipPunct(",")
  }
  return list
}

function evaluate(condition: Condition, ctx: MediaContext): boolean {
  switch (condition.kind) {
    case "type":
      return condition.matches
    case "not":
      return !evaluate(condition.condition, ctx)
    case "and":
      return condition.conditions.every((c) => evaluate(c, ctx))
    case "or":
      return condition.conditions.some((c) => evaluate(c, ctx))
    case "width": {
      const { op, px } = condition
      if (op === "<") return ctx.width < px
      if (op === "<=") return ctx.width <= px
      if (op === ">") return ctx.width > px
      if (op === ">=") return ctx.width >= px
      return ctx.width === px
    }
    case "feature": {
      const actual = FEATURES.get(condition.name)?.value(ctx)
      if (condition.value !== null) return actual === condition.value
      return actual !== "none" && actual !== "no-preference"
    }
  }
}

export function evaluateMedia(query: string, ctx: MediaContext): boolean {
  const list = parseQueryList(query)
  return list.length === 0 || list.some((condition) => evaluate(condition, ctx))
}

export function widthBoundaries(queries: string[]): number[] {
  const widths = new Set([0])
  const visit = (condition: Condition): void => {
    if (condition.kind === "width") {
      const { op, px } = condition
      if (op === ">=" || op === "<" || op === "=") widths.add(px)
      if (op === "<=" || op === ">" || op === "=") widths.add(px + 0.01)
    } else if (condition.kind === "not") {
      visit(condition.condition)
    } else if (condition.kind === "and" || condition.kind === "or") {
      condition.conditions.forEach(visit)
    }
  }
  for (const query of queries) parseQueryList(query).forEach(visit)
  return [...widths].sort((a, b) => a - b)
}
