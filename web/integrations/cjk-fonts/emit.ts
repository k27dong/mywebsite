import { relative, sep } from "node:path"

import { BUCKET_MEDIA, type Bucket, FACES, type FaceId, LOADER_CONSTANTS } from "./faces.ts"

export type PageFonts = {
  files: Record<Bucket, Partial<Record<FaceId, string>>>
  site: Record<FaceId, string>
  manifest: string
}

const PLACEHOLDER = "__CJK_FACES__"

const VIEWPORT_META = /<meta\b[^>]*?\bname\s*=\s*(["']?)viewport\1(?=[\s/>])[^>]*>/gi

export function pagePath(file: string, distDir: string): string {
  const path = `/${relative(distDir, file).split(sep).join("/")}`
  return path.endsWith("/index.html") ? path.slice(0, -"index.html".length) : path
}

export function renderHead(page: PageFonts, loaderText: string): string {
  if (loaderText.split(PLACEHOLDER).length !== 2) {
    throw new Error(`The loader must hold exactly one ${PLACEHOLDER}`)
  }
  const styles = (Object.keys(BUCKET_MEDIA) as Bucket[]).flatMap((bucket) =>
    FACES.flatMap((face) => {
      const file = page.files[bucket][face.id]
      if (!file) return []
      const src = [
        ...face.local.map((name) => `local("${name}")`),
        `url("${file}") format("woff2")`,
      ]
      // ClientRouter keeps an old <style> whose text equals a new one's whatever its media, so the
      // text names the width too.
      const css = `/* ${bucket} */@font-face{font-family:"${face.family}";src:${src.join(",")};font-weight:${face.weight};font-style:normal;font-display:block}`
      return `<style data-cjk-face="${face.id}" media="${BUCKET_MEDIA[bucket]}">${css}</style>`
    }),
  )
  const data = JSON.stringify({ page: page.files, site: page.site, manifest: page.manifest })
  const loader = loaderText.replace(PLACEHOLDER, () => JSON.stringify(LOADER_CONSTANTS))
  return `${styles.join("")}<script type="application/json" id="cjk-fonts-data">${data}</script><script>${loader}</script>`
}

export function injectHead(html: string, head: string): string {
  const metas = [...html.matchAll(VIEWPORT_META)]
  if (metas.length !== 1) {
    throw new Error(`Expected one <meta name="viewport">, found ${metas.length}`)
  }
  const end = metas[0].index + metas[0][0].length
  return html.slice(0, end) + head + html.slice(end)
}
