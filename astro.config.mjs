import { defineConfig, envField } from "astro/config"

import sitemap from "@astrojs/sitemap"
import tailwindcss from "@tailwindcss/vite"
import icon from "astro-icon"
import remarkMath from "remark-math"
import rehypeMathjax from "rehype-mathjax"
import { mathjax } from "mathjax-full/js/mathjax.js"
import { liteAdaptor } from "mathjax-full/js/adaptors/liteAdaptor.js"
import { HTMLHandler } from "mathjax-full/js/handlers/html/HTMLHandler.js"
import { AssistiveMmlHandler } from "mathjax-full/js/a11y/assistive-mml.js"

// rehype-mathjax registers a plain handler; this wrapped one is picked first and keeps the hidden MathML that screen readers read
mathjax.handlers.register(AssistiveMmlHandler(new HTMLHandler(liteAdaptor())))

import cjkFonts from "./web/integrations/cjk-fonts/index.ts"

import pageLang from "./web/integrations/page-lang"

export default defineConfig({
  site: "https://www.kefan.me/",
  srcDir: "./web",
  markdown: {
    remarkPlugins: [[remarkMath, { singleDollarTextMath: false }]],
    rehypePlugins: [rehypeMathjax],
    shikiConfig: {
      theme: "dark-plus",
      defaultColor: false,
      wrap: false,
    },
  },
  output: "static",
  build: {
    inlineStylesheets: "always",
  },
  env: {
    schema: {
      PUBLIC_API_URL: envField.string({
        context: "client",
        access: "public",
        default: "http://localhost:5000",
      }),
    },
  },
  integrations: [
    sitemap(),
    icon({
      iconDir: "./web/icons",
    }),
    cjkFonts(),
    pageLang(),
  ],
  vite: {
    plugins: [tailwindcss()],
  },
})
