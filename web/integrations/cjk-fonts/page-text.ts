// @ts-expect-error the package's exports map leaves its type declarations unreachable
import Specificity from "@bramus/specificity"
import { compile } from "css-select"
import { type AnyNode, type Element, isTag, isText } from "domhandler"
import { parseDocument } from "htmlparser2"
import { type AtRule, type Root, type Rule, list, parse } from "postcss"

import { chooseFace } from "./face-match.ts"
import { BUCKET_MEDIA, type FaceId, type PageChars, isHan } from "./faces.ts"
import { UnsupportedCssError, evaluateMedia, widthBoundaries } from "./media.ts"
import { UA_CSS } from "./ua-css.ts"

type Target = "element" | "before" | "after" | "placeholder"

interface Layer {
  children: Map<string | symbol, Layer>
  rank: number
}

interface Sheet {
  root: Root
  ua: boolean
  media: string[]
}

interface StyleDecl {
  prop: string
  value: string
  important: boolean
  order: number
}

interface StyleRule {
  target: Target
  key: string | null
  match: (node: AnyNode) => boolean
  specificity: { a: number; b: number; c: number }
  ua: boolean
  layer: Layer
  media: number[]
  decls: StyleDecl[]
}

interface Guard {
  selector: string
  match: (node: AnyNode) => boolean
  media: number[]
  changesFamily: boolean
  addsHan: boolean
}

interface Applied {
  decl: StyleDecl
  media: number[]
  precedence: number[]
}

type Cascade = Map<string, Applied[]>

interface Registration {
  inherits: boolean
  initial: string | null
}

interface Env {
  matches: boolean[]
  registrations: Map<string, Registration>
}

interface Computed {
  parent: Computed | null
  cascade: Cascade
  vars: Map<string, string | null>
  pending: Set<string>
  family: string
  weight: number
  transform: string
}

type Specified = { value: string; shorthand: boolean } | "inherit" | "initial" | "unset" | undefined

interface SelectorInfo {
  base: string
  guardBase: string
  target: Target
  cascades: boolean
  dynamic: boolean
  key: string | null
}

const KEPT_PROPERTIES = new Set(["font", "font-family", "font-weight", "text-transform", "content"])
const GUARDED_PROPERTIES = new Set([
  "font",
  "font-family",
  "font-weight",
  "text-transform",
  "content",
])
const FAMILY_PROPERTIES = new Set(["font", "font-family"])
const ANY_HAN = 1
const SERIF_HAN = 2
const DYNAMIC_PSEUDO_CLASSES = [
  "hover",
  "active",
  "focus",
  "focus-visible",
  "focus-within",
  "visited",
  "target",
]
const CASCADE_PSEUDOS = Object.fromEntries(
  DYNAMIC_PSEUDO_CLASSES.map((name) => [name, () => false]),
)
const LEGACY_PSEUDO_ELEMENTS = new Set(["before", "after", "first-line", "first-letter"])
const PSEUDO_ELEMENT_TARGETS = new Map<string, Target | null>([
  ["before", "before"],
  ["after", "after"],
  ["placeholder", "placeholder"],
  // the cascade does not model these two; only the guard looks at them
  ["first-line", null],
  ["first-letter", null],
])
const SKIPPED_SUBTREES = new Set(["head", "script", "style", "template", "noscript"])
// browsers with scripting on read <noscript> as text, so stylesheets inside it never apply
const INERT_SUBTREES = new Set(["template", "noscript"])
const TEXT_TRANSFORMS = new Set(["none", "uppercase", "lowercase", "capitalize"])
const FONT_PREFIX_KEYWORDS = new Set([
  "normal",
  "italic",
  "oblique",
  "small-caps",
  "ultra-condensed",
  "extra-condensed",
  "condensed",
  "semi-condensed",
  "semi-expanded",
  "expanded",
  "extra-expanded",
  "ultra-expanded",
])
const WEIGHT_KEYWORDS = new Set(["bold", "bolder", "lighter"])
const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i
const ANGLE = /^[+-]?(\d+\.?\d*|\.\d+)(deg|grad|rad|turn)$/i
const UA_DEFAULT_FAMILY = "serif"
// collapsed into spaces or turned into line breaks, so never drawn as glyphs
const WHITE_SPACE_CONTROLS = new Set([0x09, 0x0a, 0x0c, 0x0d])
const COMBINATOR = /[\s>+~]/
const NO_DECLARATIONS: Cascade = new Map()

function skipEscape(text: string, i: number): number {
  const hex = /^[0-9a-f]{1,6}[ \t\n\r\f]?/i.exec(text.slice(i + 1, i + 8))
  if (hex) return i + 1 + hex[0].length
  const next = text.codePointAt(i + 1)
  return i + 1 + (next === undefined ? 0 : String.fromCodePoint(next).length)
}

function skipString(text: string, i: number): number {
  for (let j = i + 1; j < text.length; j++) {
    if (text[j] === "\\") j++
    else if (text[j] === text[i]) return j + 1
  }
  return text.length
}

function skipIdent(text: string, i: number): number {
  let j = i
  while (j < text.length) {
    if (text[j] === "\\") j = skipEscape(text, j)
    else if (/[\w-]/.test(text[j]) || text.charCodeAt(j) >= 0x80) j++
    else break
  }
  return j
}

function skipBracket(text: string, i: number): number {
  let j = i + 1
  while (j < text.length && text[j] !== "]") {
    if (text[j] === "\\") j = skipEscape(text, j)
    else if (text[j] === '"' || text[j] === "'") j = skipString(text, j)
    else j++
  }
  return j + 1
}

function unescapeCss(text: string): string {
  return text.replace(
    /\\(?:([0-9a-f]{1,6})[ \t\n\r\f]?|(\r\n|[\n\r\f])|([\s\S]))/giu,
    (_, hex: string | undefined, newline: string | undefined, other: string | undefined) => {
      if (hex === undefined) return newline === undefined ? (other ?? "") : ""
      const codePoint = parseInt(hex, 16)
      const invalid =
        codePoint === 0 || codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)
      return invalid ? "\uFFFD" : String.fromCodePoint(codePoint)
    },
  )
}

function closingParen(text: string, open: number): number {
  let depth = 0
  for (let i = open; i < text.length; i++) {
    const ch = text[i]
    if (ch === '"' || ch === "'") i = skipString(text, i) - 1
    else if (ch === "\\") i++
    else if (ch === "(") depth++
    else if (ch === ")" && --depth === 0) return i
  }
  throw new UnsupportedCssError(`unbalanced parentheses in "${text}"`)
}

function topLevelComma(text: string): number {
  let depth = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === '"' || ch === "'") i = skipString(text, i) - 1
    else if (ch === "\\") i++
    else if (ch === "(") depth++
    else if (ch === ")") depth--
    else if (ch === "," && depth === 0) return i
  }
  return -1
}

function findVar(text: string, from: number): number {
  for (let i = from; i < text.length; i++) {
    const ch = text[i]
    if (ch === '"' || ch === "'") i = skipString(text, i) - 1
    else if (ch === "\\") i++
    else if (text.slice(i, i + 4).toLowerCase() === "var(" && !/[\w-]/.test(text[i - 1] ?? "")) {
      return i
    }
  }
  return -1
}

function substitute(value: string, lookup: (name: string) => string | null): string | null {
  let out = ""
  let from = 0
  for (let at = findVar(value, 0); at >= 0; at = findVar(value, from)) {
    const close = closingParen(value, at + 3)
    const args = value.slice(at + 4, close)
    const comma = topLevelComma(args)
    let replacement = lookup((comma < 0 ? args : args.slice(0, comma)).trim())
    if (replacement === null && comma >= 0) {
      replacement = substitute(args.slice(comma + 1).trim(), lookup)
    }
    if (replacement === null) return null
    out += value.slice(from, at) + replacement
    from = close + 1
  }
  return out + value.slice(from)
}

function varNames(value: string): string[] {
  return [...value.matchAll(/var\(\s*(--[^\s,)]+)/gi)].map((match) => match[1])
}

function splitSpaces(value: string): string[] {
  const tokens: string[] = []
  let start = -1
  let depth = 0
  for (let i = 0; i <= value.length; i++) {
    const ch = value[i]
    if (ch === '"' || ch === "'") {
      if (start < 0) start = i
      i = skipString(value, i) - 1
      continue
    }
    if (ch === "(") depth++
    else if (ch === ")") depth--
    if (ch === undefined || (depth === 0 && /\s/.test(ch))) {
      if (start >= 0) tokens.push(value.slice(start, i))
      start = -1
    } else if (start < 0) start = i
  }
  return tokens
}

function indexKey(compound: string): string | null {
  let tag: string | null = null
  let className: string | null = null
  let depth = 0
  for (let i = 0; i < compound.length; ) {
    const ch = compound[i]
    if (ch === "\\") i = skipEscape(compound, i)
    else if (ch === '"' || ch === "'") i = skipString(compound, i)
    else if (ch === "[") i = skipBracket(compound, i)
    else if (ch === "(" || ch === ")") {
      depth += ch === "(" ? 1 : -1
      i++
    } else if (ch === ":") i = skipIdent(compound, i + (compound[i + 1] === ":" ? 2 : 1))
    else if (depth === 0 && (ch === "#" || ch === ".")) {
      const end = skipIdent(compound, i + 1)
      const key = ch + unescapeCss(compound.slice(i + 1, end))
      if (ch === "#") return key
      className ??= key
      i = end
    } else if (depth === 0 && i === 0 && skipIdent(compound, 0) > 0) {
      i = skipIdent(compound, 0)
      tag = unescapeCss(compound.slice(0, i)).toLowerCase()
    } else i++
  }
  return className ?? tag
}

function readSelector(selector: string): SelectorInfo | null {
  const pseudos: { name: string; element: boolean; start: number; end: number; depth: number }[] =
    []
  let depth = 0
  let compoundStart = 0
  for (let i = 0; i < selector.length; ) {
    const ch = selector[i]
    if (ch === "\\") i = skipEscape(selector, i)
    else if (ch === '"' || ch === "'") i = skipString(selector, i)
    else if (ch === "[") i = skipBracket(selector, i)
    else if (ch === "(" || ch === ")") {
      depth += ch === "(" ? 1 : -1
      i++
    } else if (ch === ":") {
      const nameStart = i + (selector[i + 1] === ":" ? 2 : 1)
      const end = skipIdent(selector, nameStart)
      const name = unescapeCss(selector.slice(nameStart, end)).toLowerCase()
      const element = nameStart === i + 2 || LEGACY_PSEUDO_ELEMENTS.has(name)
      pseudos.push({ name, element, start: i, end, depth })
      i = end
    } else if (depth === 0 && ch === "|") {
      throw new UnsupportedCssError(`namespaced selector "${selector}" is not supported`)
    } else if (depth === 0 && COMBINATOR.test(ch)) {
      while (i < selector.length && COMBINATOR.test(selector[i])) i++
      compoundStart = i
    } else i++
  }
  if (pseudos.some((p) => !p.element && (p.name === "host" || p.name === "host-context"))) {
    return null
  }
  const isDynamic = (p: (typeof pseudos)[number]) =>
    !p.element && DYNAMIC_PSEUDO_CLASSES.includes(p.name)
  const pseudoElement = pseudos.find((p) => p.element && p.depth === 0)
  const end = pseudoElement?.start ?? selector.length
  let target: Target | null = "element"
  let trailingDynamic = false
  if (pseudoElement) {
    const trailing = pseudos.filter((p) => p.start > pseudoElement.start)
    const mapped = PSEUDO_ELEMENT_TARGETS.get(pseudoElement.name)
    if (mapped === undefined || trailing.some((p) => p.element)) return null
    const trailingText = trailing.map((p) => selector.slice(p.start, p.end)).join("")
    if (trailing.some((p) => !isDynamic(p)) || trailingText !== selector.slice(pseudoElement.end)) {
      throw new UnsupportedCssError(`selector "${selector}" is not supported`)
    }
    target = mapped
    trailingDynamic = trailing.length > 0
  }
  let guardBase = ""
  let from = 0
  for (const p of pseudos) {
    if (p.element || p.depth > 0 || p.start >= end) continue
    const close = selector[p.end] === "(" ? closingParen(selector, p.end) : p.end - 1
    const inner = pseudos.filter((q) => q.start > p.start && q.start < close)
    if (!isDynamic(p) && !inner.some(isDynamic)) continue
    // ":is(*)" keeps the compound, so ".a > :hover .b" becomes ".a > :is(*) .b", not ".a > .b"
    guardBase += `${selector.slice(from, p.start)}:is(*)`
    from = close + 1
  }
  guardBase += selector.slice(from, end)
  return {
    base: originatingElement(selector.slice(0, end)),
    guardBase: originatingElement(guardBase),
    target: target ?? "element",
    cascades: target !== null && !trailingDynamic,
    dynamic: target === null || pseudos.some(isDynamic),
    key: indexKey(selector.slice(compoundStart, end)),
  }
}

function originatingElement(selector: string): string {
  // a pseudo-element after a combinator (".a ::before") belongs to any element
  return selector === "" || COMBINATOR.test(selector.at(-1) ?? "") ? `${selector}*` : selector
}

function compileSelector(
  base: string,
  pseudos: Record<string, () => boolean>,
  selector: string,
): (node: AnyNode) => boolean {
  try {
    return compile<AnyNode, Element>(base, { pseudos })
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new UnsupportedCssError(`cannot match selector "${selector}": ${reason}`)
  }
}

function specificityOf(selector: string): { a: number; b: number; c: number } {
  const [first]: { value: { a: number; b: number; c: number } }[] = Specificity.calculate(selector)
  return first.value
}

function registration(node: AtRule): Registration {
  let inherits = true
  let initial: string | null = null
  for (const child of node.nodes ?? []) {
    if (child.type !== "decl") continue
    const prop = child.prop.toLowerCase()
    if (prop === "inherits") inherits = child.value.trim().toLowerCase() !== "false"
    if (prop === "initial-value") initial = child.value.trim()
  }
  return { inherits, initial }
}

function customPropertyValues(roots: Root[]): Map<string, string[]> {
  const values = new Map<string, string[]>()
  for (const root of roots) {
    root.walkDecls((decl) => {
      if (!decl.prop.startsWith("--")) return
      const list = values.get(decl.prop)
      if (list) list.push(decl.value)
      else values.set(decl.prop, [decl.value])
    })
  }
  return values
}

function referencedCustomProperties(roots: Root[], values: Map<string, string[]>): Set<string> {
  const pending: string[] = []
  for (const root of roots) {
    root.walkDecls((decl) => {
      if (KEPT_PROPERTIES.has(decl.prop.toLowerCase())) pending.push(...varNames(decl.value))
    })
  }
  const seen = new Set<string>()
  for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
    if (seen.has(name)) continue
    seen.add(name)
    for (const value of values.get(name) ?? []) pending.push(...varNames(value))
  }
  return seen
}

function canDrawHan(
  value: string,
  customValues: Map<string, string[]>,
  seen = new Set<string>(),
): boolean {
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]
    if (ch === "\\") i++
    else if (ch === '"' || ch === "'") {
      const end = skipString(value, i)
      const text = unescapeCss(value.slice(i + 1, end - 1))
      if ([...text].some((char) => isHan(char.codePointAt(0) ?? 0))) return true
      i = end - 1
    }
  }
  // a var() can bring in a string declared by any rule on the page
  return varNames(value).some((name) => {
    if (seen.has(name)) return false
    seen.add(name)
    return (customValues.get(name) ?? []).some((other) => canDrawHan(other, customValues, seen))
  })
}

function keptDecls(root: Root | Rule, referenced: Set<string>, nextOrder: () => number) {
  const decls: StyleDecl[] = []
  for (const child of root.nodes) {
    if (child.type !== "decl") continue
    const prop = child.prop.startsWith("--") ? child.prop : child.prop.toLowerCase()
    if (KEPT_PROPERTIES.has(prop) || referenced.has(prop)) {
      decls.push({ prop, value: child.value, important: child.important, order: nextOrder() })
    }
  }
  return decls
}

function buildRules(
  sheets: Sheet[],
  referenced: Set<string>,
  customValues: Map<string, string[]>,
  queryId: (query: string) => number,
) {
  const rules: StyleRule[] = []
  const guards: Guard[] = []
  const registrations = new Map<string, Registration>()
  const authorLayers: Layer = { children: new Map(), rank: 0 }
  const uaLayer: Layer = { children: new Map(), rank: 0 }
  let order = 0
  const nextOrder = () => order++

  const declareLayer = (parent: Layer, name: string | symbol): Layer => {
    let layer = parent
    for (const part of typeof name === "symbol" ? [name] : name.split(".")) {
      const key = typeof part === "symbol" ? part : part.trim()
      let child = layer.children.get(key)
      if (!child) {
        child = { children: new Map(), rank: 0 }
        layer.children.set(key, child)
      }
      layer = child
    }
    return layer
  }

  const addRule = (node: Rule, ua: boolean, layer: Layer, media: string[]) => {
    if (node.nodes.some((child) => child.type === "rule" || child.type === "atrule")) {
      throw new UnsupportedCssError(`nested rules inside "${node.selector}" are not supported`)
    }
    const decls = keptDecls(node, referenced, nextOrder)
    if (decls.length === 0) return
    const mediaIds = media.map(queryId)
    const custom = (decl: StyleDecl) => decl.prop.startsWith("--")
    const guarded = decls.some((decl) => GUARDED_PROPERTIES.has(decl.prop) || custom(decl))
    for (const selector of node.selectors) {
      const info = readSelector(selector)
      if (!info) continue
      if (guarded && info.dynamic) {
        guards.push({
          selector,
          match: compileSelector(info.guardBase, {}, selector),
          media: mediaIds,
          changesFamily: decls.some((decl) => FAMILY_PROPERTIES.has(decl.prop) || custom(decl)),
          addsHan: decls.some(
            (decl) =>
              (decl.prop === "content" || custom(decl)) && canDrawHan(decl.value, customValues),
          ),
        })
      }
      if (!info.cascades) continue
      rules.push({
        target: info.target,
        key: info.key,
        match: compileSelector(info.base, CASCADE_PSEUDOS, selector),
        specificity: specificityOf(selector),
        ua,
        layer,
        media: mediaIds,
        decls,
      })
    }
  }

  const walk = (container: Root | AtRule, ua: boolean, layer: Layer, media: string[]): void => {
    for (const node of container.nodes ?? []) {
      if (node.type === "rule") addRule(node, ua, layer, media)
      if (node.type !== "atrule") continue
      const name = node.name.toLowerCase()
      if (name === "media") walk(node, ua, layer, [...media, node.params])
      else if (name === "supports") walk(node, ua, layer, media)
      else if (name === "layer") {
        const names = node.params
          .split(",")
          .map((layerName) => layerName.trim())
          .filter((layerName) => layerName !== "")
        if (node.nodes) walk(node, ua, declareLayer(layer, names[0] ?? Symbol()), media)
        else names.forEach((layerName) => declareLayer(layer, layerName))
      } else if (name === "property") registrations.set(node.params.trim(), registration(node))
      else if (name !== "font-face" && name !== "keyframes") {
        throw new UnsupportedCssError(`@${node.name} ${node.params} is not supported`)
      }
    }
  }

  for (const sheet of sheets) {
    walk(sheet.root, sheet.ua, sheet.ua ? uaLayer : authorLayers, sheet.media)
  }
  let rank = 0
  const assignRanks = (layer: Layer): void => {
    for (const child of layer.children.values()) assignRanks(child)
    layer.rank = rank++
  }
  assignRanks(authorLayers)
  return { rules, guards, registrations, nextOrder }
}

function precedence(rule: StyleRule, decl: StyleDecl): number[] {
  const tier = rule.ua ? (decl.important ? 3 : 0) : decl.important ? 2 : 1
  // important declarations reverse the layer order, which puts unlayered ones first
  const layer = decl.important ? -rule.layer.rank : rule.layer.rank
  const { a, b, c } = rule.specificity
  return [tier, 0, layer, a, b, c, decl.order]
}

function byProperty(applied: Applied[]): Cascade {
  applied.sort((x, y) => {
    const i = x.precedence.findIndex((value, index) => value !== y.precedence[index])
    return i < 0 ? 0 : y.precedence[i] - x.precedence[i]
  })
  const cascade: Cascade = new Map()
  for (const item of applied) {
    const props = item.decl.prop === "font" ? ["font-family", "font-weight"] : [item.decl.prop]
    for (const prop of props) {
      const list = cascade.get(prop)
      if (list) list.push(item)
      else cascade.set(prop, [item])
    }
  }
  return cascade
}

function winner(style: Computed, prop: string, env: Env): Applied | undefined {
  return style.cascade.get(prop)?.find((applied) => applied.media.every((id) => env.matches[id]))
}

function customProperty(style: Computed, name: string, env: Env): string | null {
  const known = style.vars.get(name)
  if (known !== undefined) return known
  // a reference cycle makes every property in it invalid
  if (style.pending.has(name)) return null
  const registration = env.registrations.get(name)
  const initial = registration?.initial ?? null
  const inherited = () => (style.parent ? customProperty(style.parent, name, env) : initial)
  const unset = () => (registration?.inherits === false ? initial : inherited())
  const declared = winner(style, name, env)
  const raw = declared?.decl.value.trim()
  const keyword = raw?.toLowerCase()
  let value: string | null
  if (raw === undefined || keyword === "unset") value = unset()
  else if (keyword === "initial") value = initial
  else if (keyword === "inherit") value = inherited()
  else if (keyword === "revert" || keyword === "revert-layer") {
    throw new UnsupportedCssError(`"${raw}" is not supported in ${name}`)
  } else {
    style.pending.add(name)
    const substituted = substitute(raw, (other) => customProperty(style, other, env))
    style.pending.delete(name)
    // an unregistered property becomes guaranteed-invalid, a registered one acts as unset
    value = substituted ?? (registration ? unset() : null)
  }
  style.vars.set(name, value)
  return value
}

function specified(style: Computed, prop: string, env: Env): Specified {
  const declared = winner(style, prop, env)
  if (!declared) return undefined
  const raw = declared.decl.value.trim()
  const keyword = raw.toLowerCase()
  if (keyword === "inherit" || keyword === "initial" || keyword === "unset") return keyword
  if (keyword === "revert" || keyword === "revert-layer") {
    throw new UnsupportedCssError(`"${raw}" is not supported in ${declared.decl.prop}`)
  }
  const value = substitute(raw, (name) => customProperty(style, name, env))
  return value === null ? "unset" : { value, shorthand: declared.decl.prop === "font" }
}

function fontShorthand(value: string): { family: string; weight: string } {
  const tokens = splitSpaces(value)
  let weight = "normal"
  let i = 0
  for (; i < tokens.length; i++) {
    const token = tokens[i].toLowerCase()
    if (WEIGHT_KEYWORDS.has(token) || NUMBER.test(token)) weight = token
    else if (ANGLE.test(token) && tokens[i - 1]?.toLowerCase() === "oblique") continue
    else if (!FONT_PREFIX_KEYWORDS.has(token)) break
  }
  const size = tokens[i] ?? ""
  let next = i + 1
  if (size.endsWith("/")) next++
  else if (!size.includes("/") && tokens[next]?.startsWith("/")) {
    next += tokens[next] === "/" ? 2 : 1
  }
  const family = tokens.slice(next).join(" ")
  if (size === "" || family === "") {
    throw new UnsupportedCssError(`cannot read the font shorthand "${value}"`)
  }
  return { family, weight }
}

function numericWeight(value: string, parent: number): number {
  const keyword = value.trim().toLowerCase()
  if (keyword === "normal") return 400
  if (keyword === "bold") return 700
  if (keyword === "bolder") {
    return parent < 350 ? 400 : parent < 550 ? 700 : parent < 900 ? 900 : parent
  }
  if (keyword === "lighter") {
    return parent < 100 ? parent : parent < 550 ? 100 : parent < 750 ? 400 : 700
  }
  const number = Number(keyword)
  if (NUMBER.test(keyword) && number >= 1 && number <= 1000) return number
  throw new UnsupportedCssError(`font-weight "${value}" is not numeric`)
}

function computeStyle(cascade: Cascade, parent: Computed | null, env: Env): Computed {
  const style: Computed = {
    parent,
    cascade,
    vars: new Map(),
    pending: new Set(),
    family: UA_DEFAULT_FAMILY,
    weight: 400,
    transform: "none",
  }
  const family = specified(style, "font-family", env)
  if (typeof family === "object") {
    style.family = family.shorthand ? fontShorthand(family.value).family : family.value
  } else if (family !== "initial" && parent) style.family = parent.family

  const weight = specified(style, "font-weight", env)
  if (typeof weight === "object") {
    const value = weight.shorthand ? fontShorthand(weight.value).weight : weight.value
    style.weight = numericWeight(value, parent?.weight ?? 400)
  } else if (weight !== "initial" && parent) style.weight = parent.weight

  const transform = specified(style, "text-transform", env)
  if (typeof transform === "object") {
    const value = transform.value.trim().toLowerCase()
    if (!TEXT_TRANSFORMS.has(value)) {
      throw new UnsupportedCssError(`text-transform "${transform.value}" is not supported`)
    }
    style.transform = value
  } else if (transform !== "initial" && parent) style.transform = parent.transform
  return style
}

function contentText(style: Computed, env: Env): string {
  const content = specified(style, "content", env)
  if (content === "inherit") return style.parent ? contentText(style.parent, env) : ""
  if (typeof content !== "object") return ""
  const value = content.value
  let text = ""
  for (let i = 0; i < value.length; ) {
    const ch = value[i]
    if (ch === '"' || ch === "'") {
      const end = skipString(value, i)
      text += unescapeCss(value.slice(i + 1, end - 1))
      i = end
      continue
    }
    // what follows "/" is alternative text for assistive technology, which is not drawn
    if (ch === "/") break
    const end = skipIdent(value, i)
    if (end === i || value[end] !== "(") {
      i = Math.max(end, i + 1)
      continue
    }
    const close = closingParen(value, end)
    const name = unescapeCss(value.slice(i, end)).toLowerCase()
    if (name === "attr") {
      throw new UnsupportedCssError(`attr() in content "${value}" is not supported`)
    }
    if (name === "counter" || name === "counters") {
      const args = list.comma(value.slice(end + 1, close))
      const counterStyle = args[name === "counter" ? 1 : 2] ?? "decimal"
      // a decimal counter adds only ASCII digits and "-", which every subset has
      if (counterStyle.toLowerCase() !== "decimal") {
        throw new UnsupportedCssError(
          `the counter style "${counterStyle}" in content "${value}" is not supported`,
        )
      }
      if (name === "counters") text += unescapeCss(args[1]?.slice(1, -1) ?? "")
    }
    i = close + 1
  }
  return text
}

function transformText(text: string, transform: string): string {
  if (transform === "uppercase") return text.toUpperCase()
  if (transform === "lowercase") return text.toLowerCase()
  // word starts are not worked out, so either case of every letter may be drawn
  if (transform === "capitalize") return text + text.toUpperCase()
  return text
}

export function collectPageChars(
  html: string,
  readStylesheet: (href: string) => string,
): PageChars {
  const document = parseDocument(html)
  const sheets: Sheet[] = [{ root: parse(UA_CSS), ua: true, media: [] }]
  const styled: Element[] = []
  const inline = new Map<Element, Root>()

  const scan = (node: AnyNode, inert: boolean, skipped: boolean): void => {
    if (!isTag(node)) return
    const media = node.attribs.media?.trim() ? [node.attribs.media] : []
    if (!inert && node.name === "style") {
      const css = node.children.map((child) => (isText(child) ? child.data : "")).join("")
      sheets.push({ root: parse(css), ua: false, media })
    }
    const rel = node.attribs.rel?.toLowerCase().split(/\s+/) ?? []
    if (!inert && node.name === "link" && rel.includes("stylesheet") && node.attribs.href) {
      sheets.push({ root: parse(readStylesheet(node.attribs.href)), ua: false, media })
    }
    const hidden = skipped || SKIPPED_SUBTREES.has(node.name)
    if (!hidden) {
      styled.push(node)
      if (node.attribs.style) inline.set(node, parse(node.attribs.style))
    }
    for (const child of node.children) {
      scan(child, inert || INERT_SUBTREES.has(node.name), hidden)
    }
  }
  for (const child of document.children) scan(child, false, false)

  const queries: string[] = []
  const queryIds = new Map<string, number>()
  const queryId = (query: string): number => {
    const text = query.trim()
    const id = queryIds.get(text) ?? queries.push(text) - 1
    queryIds.set(text, id)
    return id
  }
  const roots = [...sheets.map((s) => s.root), ...inline.values()]
  const customValues = customPropertyValues(roots)
  const referenced = referencedCustomProperties(roots, customValues)
  const { rules, guards, registrations, nextOrder } = buildRules(
    sheets,
    referenced,
    customValues,
    queryId,
  )

  const index = new Map<string, StyleRule[]>()
  const universal: StyleRule[] = []
  for (const rule of rules) {
    if (rule.key === null) universal.push(rule)
    else if (index.has(rule.key)) index.get(rule.key)?.push(rule)
    else index.set(rule.key, [rule])
  }

  const cascades = new Map<Element, Map<Target, Cascade>>()
  for (const element of styled) {
    const keys = new Set([element.name])
    if (element.attribs.id) keys.add(`#${element.attribs.id}`)
    for (const name of (element.attribs.class ?? "").split(/[ \t\n\f\r]+/)) {
      if (name) keys.add(`.${name}`)
    }
    const applied = new Map<Target, Applied[]>()
    const apply = (target: Target, item: Applied) => {
      const list = applied.get(target)
      if (list) list.push(item)
      else applied.set(target, [item])
    }
    for (const rule of [...universal, ...[...keys].flatMap((key) => index.get(key) ?? [])]) {
      if (!rule.match(element)) continue
      for (const decl of rule.decls) {
        apply(rule.target, { decl, media: rule.media, precedence: precedence(rule, decl) })
      }
    }
    const style = inline.get(element)
    for (const decl of style ? keptDecls(style, referenced, nextOrder) : []) {
      const tier = decl.important ? 2 : 1
      // inline style outranks every rule of the same importance, whatever its layer or specificity
      apply("element", { decl, media: [], precedence: [tier, 1, 0, 0, 0, 0, decl.order] })
    }
    const byTarget = [...applied].map(([target, list]): [Target, Cascade] => [
      target,
      byProperty(list),
    ])
    cascades.set(element, new Map(byTarget))
  }

  const collectIn = (matches: boolean[]): Map<FaceId, Set<number>> => {
    const env: Env = { matches, registrations }
    const chars = new Map<FaceId, Set<number>>()
    const hanText = new Map<Element, number>()

    const draw = (text: string, style: Computed): number => {
      const face = chooseFace(style.family, style.weight)
      let set: Set<number> | undefined
      if (face) {
        set = chars.get(face) ?? new Set<number>()
        chars.set(face, set)
      }
      let han = false
      for (const ch of transformText(text, style.transform)) {
        const codePoint = ch.codePointAt(0) ?? 0
        if (WHITE_SPACE_CONTROLS.has(codePoint)) continue
        set?.add(codePoint)
        han ||= isHan(codePoint)
      }
      if (!han) return 0
      return face ? ANY_HAN | SERIF_HAN : ANY_HAN
    }

    const visit = (
      element: Element,
      parent: Computed | null,
      svg: "none" | "shapes" | "text",
    ): number => {
      if (SKIPPED_SUBTREES.has(element.name)) return 0
      const targets = cascades.get(element)
      const style = computeStyle(targets?.get("element") ?? NO_DECLARATIONS, parent, env)
      const pseudo = (target: Target) => {
        const cascade = targets?.get(target)
        return cascade && computeStyle(cascade, style, env)
      }
      let han = 0
      const before = pseudo("before")
      if (before) han |= draw(contentText(before, env), before)
      const { placeholder, value } = element.attribs
      if (placeholder && (element.name === "input" || element.name === "textarea")) {
        han |= draw(placeholder, pseudo("placeholder") ?? style)
      }
      if (value && element.name === "input") han |= draw(value, style)
      const inner =
        svg === "none"
          ? element.name === "svg"
            ? "shapes"
            : "none"
          : element.name === "text" || element.name === "tspan"
            ? "text"
            : svg
      for (const child of element.children) {
        if (isText(child) && inner !== "shapes") han |= draw(child.data, style)
        else if (isTag(child)) han |= visit(child, style, inner)
      }
      const after = pseudo("after")
      if (after) han |= draw(contentText(after, env), after)
      if (han) hanText.set(element, han)
      return han
    }

    for (const child of document.children) if (isTag(child)) visit(child, null, "none")
    for (const guard of guards) {
      if (!guard.media.every((id) => matches[id])) continue
      for (const element of guard.addsHan ? styled : hanText.keys()) {
        const han = hanText.get(element) ?? 0
        let reason: string | null = null
        if ((han & SERIF_HAN) !== 0) {
          reason = "has Han text in a 思源宋体 stack"
        } else if (guard.changesFamily && (han & ANY_HAN) !== 0) {
          reason = "has Han text, and the rule can change its font family"
        } else if (guard.addsHan) {
          reason = "gets Han content from the rule"
        }
        if (reason && guard.match(element)) {
          throw new UnsupportedCssError(
            `"${guard.selector}" styles a state the build cannot see, and <${element.name}> ${reason}`,
          )
        }
      }
    }
    return chars
  }

  const result: PageChars = { mobile: new Map(), desktop: new Map() }
  const bySignature = new Map<string, Map<FaceId, Set<number>>>()
  for (const width of widthBoundaries([...queries, ...Object.values(BUCKET_MEDIA)])) {
    for (const touch of [false, true]) {
      const ctx = { width, touch }
      const matches = queries.map((query) => evaluateMedia(query, ctx))
      const signature = matches.map(Number).join("")
      const chars = bySignature.get(signature) ?? collectIn(matches)
      bySignature.set(signature, chars)
      const bucket = result[evaluateMedia(BUCKET_MEDIA.mobile, ctx) ? "mobile" : "desktop"]
      for (const [face, codePoints] of chars) {
        const set = bucket.get(face) ?? new Set<number>()
        bucket.set(face, set)
        for (const codePoint of codePoints) set.add(codePoint)
      }
    }
  }
  return result
}
