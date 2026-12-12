import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import type { AstroIntegration } from "astro"

const NON_PROSE = /<(pre|code|script|style|svg)\b[^>]*>[\s\S]*?<\/\1>/gi
const HAN = /\p{Script=Han}/gu
const WORD = /[A-Za-z]+(?:['’][A-Za-z]+)*/g

function htmlFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return htmlFiles(path)
    return entry.name.endsWith(".html") ? [path] : []
  })
}

export default function pageLang(): AstroIntegration {
  return {
    name: "page-lang",
    hooks: {
      "astro:build:done": ({ dir }) => {
        const root = fileURLToPath(dir)

        for (const file of htmlFiles(root).sort()) {
          let html = readFileSync(file, "utf8")
          const body = /<body\b[\s\S]*<\/body>/i.exec(html)?.[0]
          if (body === undefined) throw new Error(`${file} has no <body>`)
          const text = body.replace(NON_PROSE, " ").replace(/<[^>]*>/g, " ")
          const han = text.match(HAN)?.length ?? 0
          const words = text.match(WORD)?.length ?? 0
          const lang = han > words ? "zh-CN" : "en"

          if (lang === "zh-CN") {
            if (html.split('<html lang="en"').length !== 2) {
              throw new Error(`${file} needs exactly one <html lang="en"`)
            }
            html = html.replace('<html lang="en"', '<html lang="zh-CN"')
            writeFileSync(file, html)
          }
        }
      },
    },
  }
}
