import { defineConfig, envField } from "astro/config"

import sitemap from "@astrojs/sitemap"
import tailwindcss from "@tailwindcss/vite"
import icon from "astro-icon"

export default defineConfig({
  site: "https://www.kefan.me/",
  srcDir: "./web",
  markdown: {
    shikiConfig: {
      theme: "dark-plus",
      defaultColor: false,
      wrap: true,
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
  ],
  vite: {
    plugins: [tailwindcss()],
  },
})
