import { defineConfig, envField } from "astro/config"

import sitemap from "@astrojs/sitemap"
import tailwindcss from "@tailwindcss/vite"
import icon from "astro-icon"

import cjkFonts from "./web/integrations/cjk-fonts/index.ts"

export default defineConfig({
  site: "https://www.kefan.me/",
  srcDir: "./web",
  markdown: {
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
  ],
  vite: {
    plugins: [tailwindcss()],
  },
})
