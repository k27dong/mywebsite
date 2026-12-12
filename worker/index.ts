const FULL_SITE_FILES = "/_astro/cjk-site-"

export default {
  async fetch(
    request: Request,
    env: { ASSETS: { fetch(request: Request): Promise<Response> } },
  ): Promise<Response> {
    if (!new URL(request.url).pathname.startsWith(FULL_SITE_FILES)) return env.ASSETS.fetch(request)
    // Pages fetch full-site files only from script, so a font load of one is a cache miss: failing
    // it at once lets the page fall back to its own subsets instead of downloading the whole file.
    if (request.headers.get("Sec-Fetch-Dest") === "font") {
      return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } })
    }
    const asset = await env.ASSETS.fetch(request)
    // A 304's headers replace the stored file's, so it needs the year-long header as well.
    if (!asset.ok && asset.status !== 304) return asset
    const response = new Response(asset.body, asset)
    response.headers.set("Cache-Control", "public, max-age=31536000, immutable")
    return response
  },
}
