import { expect, it } from "vitest"

import { chooseFace } from "./face-match.ts"
import type { FaceId, PageChars } from "./faces.ts"
import { UnsupportedCssError } from "./media.ts"
import { collectPageChars } from "./page-text.ts"

const STACK = `.s{font-family:"Georgia","Source Han Serif",serif}`

function chars(map: Map<FaceId, Set<number>>, face: FaceId): string {
  return String.fromCodePoint(...(map.get(face) ?? []))
}

function guardHit(selector: string): string {
  return `"${selector}" styles a state the build cannot see`
}

function collect(css: string, body: string): PageChars {
  return collectPageChars(
    `<html><head><style>${css}</style></head><body>${body}</body></html>`,
    () => "",
  )
}

it("maps Tailwind weights through var() and the sm breakpoint", () => {
  const css = `@layer theme{:root{--font-weight-medium:500;--font-article:"Georgia","Source Han Serif",serif}}
  @layer utilities{.font-article{font-family:var(--font-article)}.font-medium{font-weight:var(--font-weight-medium)}
  @media (width>=40rem){.sm\\:font-normal{font-weight:400}}}`
  const html = `<html><head><style>${css}</style></head><body><p class="font-article font-medium sm:font-normal">中文A</p></body></html>`
  const r = collectPageChars(html, () => "")
  expect(chars(r.mobile, "500")).toBe("中文A")
  expect(chars(r.desktop, "400")).toBe("中文A")
})

it("bodyWeight300FallsTo400", () => {
  const r = collect(`${STACK}body{font-weight:300}`, `<p class="s">正文</p>`)
  expect(chars(r.mobile, "400")).toBe("正文")
  expect(chars(r.desktop, "400")).toBe("正文")
})

it("realSemiboldAndBold", () => {
  const css = `${STACK}.t{font-family:"Noto Serif SC ExtraBold",serif}
  .w100{font-weight:100}.w600{font-weight:600}.w700{font-weight:700}.w800{font-weight:800}.w900{font-weight:900}`
  const r = collect(
    css,
    `<p class="s w600">半</p><p class="s w700">粗</p><p class="s w800">特</p><p class="s w900">黑</p>
    <p class="t w100">细</p><p class="t w900">题</p>`,
  )
  for (const bucket of [r.mobile, r.desktop]) {
    expect(chars(bucket, "600")).toBe("半")
    expect(chars(bucket, "700")).toBe("粗特黑")
    expect(chars(bucket, "800")).toBe("细题")
  }
})

it("unlayeredBeatsLayered", () => {
  const r = collect(
    `${STACK}.b{font-weight:600}@layer l{.s.a{font-weight:700}}`,
    `<p class="s a b">层</p>`,
  )
  expect(chars(r.desktop, "600")).toBe("层")
  expect(chars(r.desktop, "700")).toBe("")
})

it("importantReversesLayers", () => {
  const css = `${STACK}@layer a,b;
  @layer a{.p{font-weight:700!important}.q{font-weight:700}}
  @layer b{.p{font-weight:600!important}.q{font-weight:600}}
  .p{font-weight:500!important}.q{font-weight:500}`
  const r = collect(css, `<p class="s p">重</p><p class="s q">轻</p>`)
  expect(chars(r.desktop, "700")).toBe("重")
  expect(chars(r.desktop, "500")).toBe("轻")
  expect(chars(r.desktop, "600")).toBe("")
})

it("inlineStyleWins", () => {
  const r = collect(
    `${STACK}#i.s.p{font-weight:700}.imp{font-weight:700!important}`,
    `<p id="i" class="s p" style="font-weight:600">内</p><p class="s imp" style="font-weight:600">外</p>`,
  )
  expect(chars(r.desktop, "600")).toBe("内")
  expect(chars(r.desktop, "700")).toBe("外")
})

it("propertyInheritsFalse", () => {
  const r = collect(
    `${STACK}@property --w{syntax:"*";inherits:false;initial-value:600}.outer{--w:700}.inner{font-weight:var(--w)}`,
    `<div class="s outer"><p class="inner">子</p></div>`,
  )
  expect(chars(r.desktop, "600")).toBe("子")
  expect(chars(r.desktop, "700")).toBe("")
})

it("bolderLighter", () => {
  const css = `${STACK}.w300{font-weight:300}.w400{font-weight:400}.w600{font-weight:600}.w700{font-weight:700}
  .w900{font-weight:900}.bolder{font-weight:bolder}.lighter{font-weight:lighter}`
  const r = collect(
    css,
    `<div class="s w400"><b>甲</b></div><div class="s w300"><span class="bolder">乙</span></div>
    <div class="s w600"><span class="bolder">丙</span></div><div class="s w700"><span class="lighter">丁</span></div>
    <div class="s w900"><span class="lighter">戊</span></div>`,
  )
  expect(chars(r.desktop, "700")).toBe("甲丙戊")
  expect(chars(r.desktop, "400")).toBe("乙丁")
})

it("uppercaseAddsCapitals", () => {
  const r = collect(`${STACK}.u{text-transform:uppercase}`, `<p class="s u">ab</p>`)
  expect(chars(r.mobile, "400")).toBe("AB")
  expect(chars(r.desktop, "400")).toBe("AB")
})

it("pseudoContent", () => {
  const r = collect(`${STACK}p::before{content:"注"}p:after{content:"尾"}`, `<p class="s">文</p>`)
  expect(chars(r.mobile, "400")).toBe("注文尾")
  expect(chars(r.desktop, "400")).toBe("注文尾")
})

it("pseudoContentCounters", () => {
  const r = collect(
    `${STACK}.n::before{content:counter(item) COUNTER(item,Decimal) "、" counters(item,"之") url("图.png")}`,
    `<p class="s n">文</p>`,
  )
  expect(chars(r.mobile, "400")).toBe("、之文")
  expect(chars(r.desktop, "400")).toBe("、之文")
})

it("pseudoContentAttrAndOtherCounterStylesThrow", () => {
  const body = `<p class="s n">文</p>`
  for (const content of [
    "attr(data-note)",
    `"注" ATTR(title)`,
    "counter(item,cjk-decimal)",
    `counters(item,".",upper-roman)`,
    "counter(item,symbols(cyclic '甲'))",
  ]) {
    expect(() => collect(`${STACK}.n::before{content:${content}}`, body)).toThrow(
      UnsupportedCssError,
    )
  }
})

it("placeholderValueOption", () => {
  const r = collect(
    `${STACK}input::placeholder{font-weight:700}`,
    `<form class="s"><input placeholder="占位"><input value="值"><select><option>选项</option></select></form>`,
  )
  expect(chars(r.desktop, "700")).toBe("占位")
  expect(chars(r.desktop, "400")).toBe("值选项")
})

it("hiddenTextCounts", () => {
  const r = collect(
    `${STACK}.hidden{display:none}@media (min-width:40rem){.sm\\:hidden{display:none}}`,
    `<p class="s hidden">隐</p><p class="s sm:hidden">藏</p><p class="s" hidden>匿</p>`,
  )
  expect(chars(r.mobile, "400")).toBe("隐藏匿")
  expect(chars(r.desktop, "400")).toBe("隐藏匿")
})

it("skipsNonSerifStacks", () => {
  const r = collect(
    `${STACK}.mono{font-family:"JetBrains Mono",sans-serif}`,
    `<div class="s">正<span class="mono">等宽</span><code>代码</code><img alt="图片"></div>`,
  )
  for (const bucket of [r.mobile, r.desktop]) {
    const byFace = Object.fromEntries(
      [...bucket].map(([face, set]) => [face, String.fromCodePoint(...set)]),
    )
    expect(byFace).toEqual({ "400": "正" })
  }
})

it("astral", () => {
  const r = collect(STACK, `<p class="s">𠀀</p>`)
  expect([...(r.mobile.get("400") ?? [])]).toEqual([0x20000])
  expect([...(r.desktop.get("400") ?? [])]).toEqual([0x20000])
})

it("hoverGuard", () => {
  const css = `${STACK}.x:hover{font-weight:700}`
  expect(() => collect(css, `<p class="s x">中</p>`)).toThrow(UnsupportedCssError)
  expect(() => collect(css, `<p class="s x">中</p>`)).toThrow(".x:hover")
  const latin = collect(css, `<p class="s x">ab</p>`)
  expect(chars(latin.desktop, "400")).toBe("ab")
  expect(chars(latin.desktop, "700")).toBe("")
  expect(() => collect(`${STACK}p::first-line{font-weight:700}`, `<p class="s">中</p>`)).toThrow(
    "p::first-line",
  )
})

it("guardRemovesDynamicParts", () => {
  const body = `<p class="s a not-hover:font-bold">悬</p>`
  expect(() =>
    collect(`${STACK}.not-hover\\:font-bold:not(*:hover){font-weight:700}`, body),
  ).toThrow(guardHit(".not-hover\\:font-bold:not(*:hover)"))
  expect(() => collect(`${STACK}.a:hover:not(:focus){font-weight:700}`, body)).toThrow(
    guardHit(".a:hover:not(:focus)"),
  )
  expect(() =>
    collect(
      `${STACK}.gh:is(:where(.group):hover *){font-weight:700}`,
      `<div class="group"><p class="s gh">悬</p></div>`,
    ),
  ).toThrow(guardHit(".gh:is(:where(.group):hover *)"))
  expect(() =>
    collect(
      `${STACK}.a > :hover .b{font-weight:700}`,
      `<div class="a"><section><p class="s b">中</p></section></div>`,
    ),
  ).toThrow(guardHit(".a > :hover .b"))
})

it("guardWatchesContentCustomPropertiesAndFamilies", () => {
  expect(() => collect(`${STACK}.x:hover::after{content:"新"}`, `<p class="s x">ab</p>`)).toThrow(
    guardHit(".x:hover::after"),
  )
  expect(() =>
    collect(`${STACK}.x:hover{--w:700}.x{font-weight:var(--w,400)}`, `<p class="s x">中</p>`),
  ).toThrow(guardHit(".x:hover"))
  expect(() =>
    collect(
      `.m{font-family:sans-serif}.m:hover{font-family:"Source Han Serif"}`,
      `<p class="m">中</p>`,
    ),
  ).toThrow(guardHit(".m:hover"))
  expect(() =>
    collect(
      `${STACK}.y:hover::after{--tw-content:"新";content:var(--tw-content)}`,
      `<p class="s y">ab</p>`,
    ),
  ).toThrow(guardHit(".y:hover::after"))
  expect(() =>
    collect(
      `${STACK}.z:hover{--label:"新"}.z::after{content:var(--label,"")}`,
      `<p class="s z">ab</p>`,
    ),
  ).toThrow(guardHit(".z:hover"))
  expect(() =>
    collect(
      `${STACK}:root{--note:"新"}.q:hover::after{content:var(--note)}`,
      `<p class="s q">ab</p>`,
    ),
  ).toThrow(guardHit(".q:hover::after"))
})

it("guardPassesLatinAndOtherStacks", () => {
  const css = `${STACK}.sans{font-family:sans-serif}.hover\\:font-bold:hover{font-weight:700}`
  const latin = collect(css, `<p class="s hover:font-bold">ab</p>`)
  expect(chars(latin.desktop, "400")).toBe("ab")
  expect(chars(latin.desktop, "700")).toBe("")
  expect(() => collect(css, `<p class="sans hover:font-bold">中</p>`)).not.toThrow()
  const trailing = collect(`${STACK}.t::after:hover{content:"x"}`, `<p class="s t">ab</p>`)
  expect(chars(trailing.desktop, "400")).toBe("ab")
})

it("unknownMediaFeatureThrows", () => {
  expect(() =>
    collect(`${STACK}@media (scripting: enabled){.s{font-weight:700}}`, `<p class="s">中</p>`),
  ).toThrow(UnsupportedCssError)
})

it("supportsCountsAsTrue", () => {
  const r = collect(
    `${STACK}@supports (color: oklch(0 0 0)){.w{font-weight:700}}`,
    `<p class="s w">支</p>`,
  )
  expect(chars(r.mobile, "700")).toBe("支")
  expect(chars(r.desktop, "700")).toBe("支")
})

it("otherPseudoElementsDropped", () => {
  const body = `<ul class="s"><li>列</li></ul><input class="s" type="file">`
  const r = collect(
    `${STACK}li::marker{font-weight:700;content:"标"}input::file-selector-button{font-weight:700}:host{font-weight:700}`,
    body,
  )
  expect(r).toEqual(collect(STACK, body))
})

it("linkAndStyleOrder", () => {
  const html = `<html><head><style>${STACK}.p{font-weight:700}</style>
  <link rel="stylesheet" href="/a.css" media="(min-width: 40rem)"></head><body><p class="s p">序</p></body></html>`
  const r = collectPageChars(html, (href) => {
    expect(href).toBe("/a.css")
    return ".p{font-weight:600}"
  })
  expect(chars(r.mobile, "700")).toBe("序")
  expect(chars(r.desktop, "600")).toBe("序")
})

it("touchOnlyRule", () => {
  const r = collect(
    `${STACK}@media (hover:none) and (pointer:coarse){.t{font-weight:600}}`,
    `<p class="s t">触</p>`,
  )
  expect(chars(r.mobile, "600")).toBe("触")
  expect(chars(r.desktop, "600")).toBe("触")
})

it("chooseFaceMatches", () => {
  expect(chooseFace('Georgia, "Source Han Serif", serif', 300)).toBe("400")
  expect(chooseFace('Georgia, "Source Han Serif", serif', 650)).toBe("700")
  expect(chooseFace('"Noto Serif SC ExtraBold", serif', 600)).toBe("800")
  expect(chooseFace('"JetBrains Mono", sans-serif', 400)).toBeNull()
})

it("cascadeOrder", () => {
  const css = `${STACK}.imp{font-weight:600!important}.n.n{font-weight:500}
  .a.b{font-weight:700}.b{font-weight:500}.c{font-weight:700}.d{font-weight:500}`
  const r = collect(
    css,
    `<h1 class="s">甲</h1><h1 class="s n">乙</h1><h1 class="s n imp">丙</h1>
    <p class="s a b">丁</p><p class="s c d">戊</p>`,
  )
  expect(chars(r.desktop, "700")).toBe("甲丁")
  expect(chars(r.desktop, "500")).toBe("乙戊")
  expect(chars(r.desktop, "600")).toBe("丙")
})

it("varFallbackAndChains", () => {
  const css = `:root,:host{--base:600;--alias:var(--base)}
  .f{font-family:var(--missing,"Source Han Serif",serif)}.w{font-weight:var(--alias)}
  .g{font-weight:var(--missing,var(--also-missing,700))}`
  const r = collect(css, `<p class="f">缺</p><p class="f w">链</p><p class="f g">嵌</p>`)
  expect(chars(r.desktop, "400")).toBe("缺")
  expect(chars(r.desktop, "600")).toBe("链")
  expect(chars(r.desktop, "700")).toBe("嵌")
})

it("fontShorthand", () => {
  const css = `.f{font:bold 16px/1.5 "Source Han Serif",serif}.i{font:inherit}.r{font:16px "Source Han Serif"}
  .n{font:normal 600 1rem Georgia,"Source Han Serif"}`
  const r = collect(
    css,
    `<div class="f">粗<span class="i">承</span><span class="r">重</span></div><p class="n">数</p>`,
  )
  expect(chars(r.desktop, "700")).toBe("粗承")
  expect(chars(r.desktop, "400")).toBe("重")
  expect(chars(r.desktop, "600")).toBe("数")
})

it("fontFaceAndKeyframesSkipped", () => {
  const r = collect(
    `${STACK}@font-face{font-family:"Source Han Serif";font-weight:700}@keyframes k{0%{font-weight:700}}`,
    `<p class="s">帧</p>`,
  )
  expect(chars(r.desktop, "400")).toBe("帧")
  expect(chars(r.desktop, "700")).toBe("")
})

it("unsupportedCssThrows", () => {
  const body = `<p class="s">中</p>`
  expect(() => collect(`${STACK}@container (min-width: 1px){.s{font-weight:700}}`, body)).toThrow(
    UnsupportedCssError,
  )
  expect(() => collect(`${STACK}.s{text-transform:full-width}`, body)).toThrow(UnsupportedCssError)
  expect(() => collect(`${STACK}:root{--w:heavy}.s{font-weight:var(--w)}`, body)).toThrow(
    UnsupportedCssError,
  )
})
