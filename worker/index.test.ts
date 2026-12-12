import { expect, it } from "vitest"

import worker from "./index.ts"

const SITE_FILE = "https://www.kefan.me/_astro/cjk-site-500.0123456789.woff2"

function assets(response: Response) {
  const calls: Request[] = []
  const env = {
    ASSETS: {
      fetch: async (request: Request) => {
        calls.push(request)
        return response
      },
    },
  }
  return { calls, env }
}

it("answers a font load of a full-site file with an empty 404 that is not stored", async () => {
  const { calls, env } = assets(new Response("woff2 bytes"))
  const request = new Request(SITE_FILE, { headers: { "Sec-Fetch-Dest": "font" } })
  const response = await worker.fetch(request, env)
  expect(response.status).toBe(404)
  expect(response.headers.get("Cache-Control")).toBe("no-store")
  expect(await response.text()).toBe("")
  expect(calls).toHaveLength(0)
})

it("serves a script's fetch of a full-site file from the assets, cached for a year", async () => {
  const { calls, env } = assets(
    new Response("woff2 bytes", {
      headers: {
        "Content-Type": "font/woff2",
        "Cache-Control": "public, max-age=0, must-revalidate",
      },
    }),
  )
  const request = new Request(SITE_FILE, { headers: { "Sec-Fetch-Dest": "empty" } })
  const response = await worker.fetch(request, env)
  expect(calls).toHaveLength(1)
  expect(calls[0]).toBe(request)
  expect(response.status).toBe(200)
  expect(response.headers.get("Content-Type")).toBe("font/woff2")
  expect(response.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable")
  expect(await response.text()).toBe("woff2 bytes")
})

it("gives a 304 for a full-site file the year-long header too", async () => {
  const { calls, env } = assets(
    new Response(null, {
      status: 304,
      headers: { ETag: '"site-500"', "Cache-Control": "public, max-age=0, must-revalidate" },
    }),
  )
  const request = new Request(SITE_FILE, {
    headers: { "Sec-Fetch-Dest": "empty", "If-None-Match": '"site-500"' },
  })
  const response = await worker.fetch(request, env)
  expect(calls).toHaveLength(1)
  expect(calls[0]).toBe(request)
  expect(response.status).toBe(304)
  expect(response.headers.get("ETag")).toBe('"site-500"')
  expect(response.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable")
})

it("passes the assets' 404 for a full-site file through unchanged", async () => {
  const missing = new Response("Not found", { status: 404 })
  const { calls, env } = assets(missing)
  const request = new Request(SITE_FILE, { headers: { "Sec-Fetch-Dest": "empty" } })
  expect(await worker.fetch(request, env)).toBe(missing)
  expect(calls).toHaveLength(1)
  expect(calls[0]).toBe(request)
})

it("passes any other path through unchanged", async () => {
  const page = new Response("<!doctype html>")
  const { calls, env } = assets(page)
  const request = new Request("https://www.kefan.me/blog/", {
    headers: { "Sec-Fetch-Dest": "document" },
  })
  expect(await worker.fetch(request, env)).toBe(page)
  expect(calls).toHaveLength(1)
  expect(calls[0]).toBe(request)
})

it("passes a font load of a page file through unchanged", async () => {
  const file = new Response("woff2 bytes")
  const { calls, env } = assets(file)
  const request = new Request("https://www.kefan.me/_astro/cjk-page-500.0123456789.woff2", {
    headers: { "Sec-Fetch-Dest": "font" },
  })
  expect(await worker.fetch(request, env)).toBe(file)
  expect(calls).toHaveLength(1)
  expect(calls[0]).toBe(request)
})
