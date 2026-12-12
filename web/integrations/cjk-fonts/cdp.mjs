import { spawn } from "node:child_process"
import { mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { extname, join, normalize, sep } from "node:path"

import worker from "../../../worker/index.ts"

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const LOCAL_SOURCE = /local\(\s*(?:"[^"]*"|'[^']*'|[^)]*)\)\s*,\s*/g

const stripLocalSources = (text) => text.replace(LOCAL_SOURCE, "")

// The same wildcard syntax as CDP's Fetch.RequestPattern, so one pattern serves CDP and serveDir.
const wildcard = (pattern) =>
  new RegExp(
    "^" +
      pattern
        .split("*")
        .map((part) => part.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\?/g, "."))
        .join(".*") +
      "$",
  )

const header = (headers, name) =>
  (headers ?? []).find((h) => h.name.toLowerCase() === name)?.value ?? ""

async function readDevToolsPort(profile, stopped) {
  for (let i = 0; i < 300; i++) {
    if (stopped()) throw new Error(`Chrome stopped before it opened DevTools: ${stopped()}`)
    const text = await readFile(join(profile, "DevToolsActivePort"), "utf8").catch(() => "")
    const [port, path] = text.split("\n")
    if (port && path) return `ws://127.0.0.1:${port}${path}`
    await sleep(100)
  }
  throw new Error(`Chrome wrote no DevToolsActivePort in ${profile}`)
}

export async function launchChrome() {
  if (!process.env.CHROME_PATH) throw new Error("CHROME_PATH is not set")
  const profile = await mkdtemp(join(tmpdir(), "cdp-chrome-"))
  const chrome = spawn(
    process.env.CHROME_PATH,
    [
      "--headless",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--hide-scrollbars",
      "about:blank",
    ],
    { stdio: "ignore" },
  )
  let failure = null
  const exited = new Promise((resolve) => {
    chrome.once("exit", resolve)
    chrome.on("error", (error) => resolve((failure ??= error)))
  })
  const stopped = () =>
    failure?.message ??
    (chrome.exitCode !== null ? `exit code ${chrome.exitCode}` : chrome.signalCode)
  const removeProfile = async () => {
    await exited
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
  let ws
  try {
    ws = new WebSocket(await readDevToolsPort(profile, stopped))
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true })
      ws.addEventListener("error", reject, { once: true })
    })
  } catch (error) {
    chrome.kill()
    await removeProfile()
    throw error
  }

  let lastId = 0
  let closing = false
  const pending = new Map()
  const sessions = new Map()
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(event.data)
    if (message.id) {
      const call = pending.get(message.id)
      pending.delete(message.id)
      if (message.error) call.reject(new Error(`${call.method}: ${message.error.message}`))
      else call.resolve(message.result)
    } else if (message.sessionId) {
      sessions.get(message.sessionId)?.(message.method, message.params)
    }
  })
  ws.addEventListener("close", () => {
    for (const call of pending.values()) call.reject(new Error(`${call.method}: Chrome went away`))
    pending.clear()
  })
  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      if (ws.readyState !== WebSocket.OPEN) {
        reject(new Error(`${method}: Chrome went away`))
        return
      }
      const id = ++lastId
      pending.set(id, { resolve, reject, method })
      ws.send(JSON.stringify({ id, method, params, sessionId }))
    })

  async function newPage({ width, height, mobile, stripLocal = false, block = [], hold }) {
    const { targetId } = await send("Target.createTarget", { url: "about:blank" })
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true })
    const listeners = new Map()
    let open = true
    const requests = []
    const byId = new Map()
    const s = (method, params) => send(method, params, sessionId)

    const track = {
      "Network.requestWillBeSent": (e) => {
        const request = {
          requestId: e.requestId,
          url: e.request.url,
          type: e.type,
          initialPriority: e.request.initialPriority,
          isLinkPreload: !!e.request.isLinkPreload,
          initiator: e.initiator.type,
          timestamp: e.timestamp,
          fromDiskCache: false,
          fromMemoryCache: false,
          status: null,
          responded: null,
          bytes: 0,
          chunks: [],
          finished: null,
          failed: null,
        }
        requests.push(request)
        byId.set(e.requestId, request)
      },
      "Network.requestServedFromCache": (e) => {
        const request = byId.get(e.requestId)
        if (request) request.fromMemoryCache = true
      },
      "Network.responseReceived": (e) => {
        const request = byId.get(e.requestId)
        if (!request) return
        request.status = e.response.status
        request.responded = e.timestamp
        request.fromDiskCache = !!e.response.fromDiskCache
      },
      "Network.dataReceived": (e) => {
        const request = byId.get(e.requestId)
        if (!request) return
        request.bytes += e.dataLength
        request.chunks.push({ timestamp: e.timestamp, bytes: e.dataLength })
      },
      "Network.loadingFinished": (e) => {
        const request = byId.get(e.requestId)
        if (request) request.finished = e.timestamp
      },
      "Network.loadingFailed": (e) => {
        const request = byId.get(e.requestId)
        if (request) {
          request.failed = { timestamp: e.timestamp, error: e.errorText, canceled: !!e.canceled }
        }
      },
    }
    sessions.set(sessionId, (method, params) => {
      track[method]?.(params)
      for (const fn of listeners.get(method) ?? []) fn(params)
    })
    const on = (event, fn) => {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event).add(fn)
      return () => listeners.get(event).delete(fn)
    }

    const paused = async (e) => {
      const atResponse = e.responseStatusCode !== undefined || e.responseErrorReason !== undefined
      if (!atResponse) {
        await sleep(hold.ms)
        return s("Fetch.continueRequest", { requestId: e.requestId })
      }
      if (e.responseErrorReason) return s("Fetch.continueRequest", { requestId: e.requestId })
      const textual =
        e.resourceType === "Document" ||
        e.resourceType === "Stylesheet" ||
        header(e.responseHeaders, "content-type").startsWith("text/html")
      if (!textual || e.responseStatusCode >= 300) {
        return s("Fetch.continueResponse", { requestId: e.requestId })
      }
      const { body, base64Encoded } = await s("Fetch.getResponseBody", { requestId: e.requestId })
      const text = base64Encoded ? Buffer.from(body, "base64").toString("utf8") : body
      const stripped = stripLocalSources(text)
      if (stripped === text) return s("Fetch.continueResponse", { requestId: e.requestId })
      return s("Fetch.fulfillRequest", {
        requestId: e.requestId,
        responseCode: e.responseStatusCode,
        responseHeaders: e.responseHeaders.filter(
          (h) => !["content-encoding", "content-length"].includes(h.name.toLowerCase()),
        ),
        body: Buffer.from(stripped, "utf8").toString("base64"),
      })
    }
    on("Fetch.requestPaused", (e) =>
      paused(e).catch((error) => {
        // A held request can outlive its tab; only a live tab's failure is an error.
        if (open && !closing) throw error
      }),
    )

    for (const domain of ["Page", "Network", "Runtime", "DOM", "CSS"]) await s(`${domain}.enable`)
    await s("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: mobile ? 3 : 2,
      mobile,
    })
    await s("Emulation.setTouchEmulationEnabled", { enabled: mobile, maxTouchPoints: 5 })
    if (block.length) await s("Network.setBlockedURLs", { urls: block })
    const patterns = []
    if (hold) {
      patterns.push({
        urlPattern: hold.pattern,
        resourceType: hold.resourceType,
        requestStage: "Request",
      })
    }
    if (stripLocal) {
      for (const resourceType of ["Document", "Stylesheet"]) {
        patterns.push({ resourceType, requestStage: "Response" })
      }
      // ClientRouter loads pages with fetch(); matching page URLs only leaves font fetches alone.
      for (const urlPattern of ["*/", "*.html"]) {
        patterns.push({ urlPattern, resourceType: "Fetch", requestStage: "Response" })
      }
    }
    if (patterns.length) await s("Fetch.enable", { patterns })

    return {
      send: s,
      on,
      async evaluate(expression) {
        const { result, exceptionDetails } = await s("Runtime.evaluate", {
          expression,
          returnByValue: true,
          awaitPromise: true,
        })
        if (exceptionDetails) {
          throw new Error(
            `evaluate: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`,
          )
        }
        return result.value
      },
      requests: () => requests,
      async close() {
        open = false
        await send("Target.closeTarget", { targetId })
        sessions.delete(sessionId)
      },
    }
  }

  let closed
  return {
    newPage,
    close() {
      closed ??= (async () => {
        closing = true
        try {
          if (!stopped()) await send("Browser.close").catch(() => chrome.kill())
        } finally {
          await removeProfile()
          ws.close()
        }
      })()
      return closed
    },
  }
}

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".pdf": "application/pdf",
  ".woff2": "font/woff2",
}

export async function serveDir(dir, { stripLocal = false, hold } = {}) {
  const root = normalize(dir)
  const holdUrl = hold && wildcard(hold.pattern)
  const assets = {
    async fetch(request) {
      const file = join(root, decodeURIComponent(new URL(request.url).pathname))
      const body = await readFile(file).catch(() => null)
      if (!body) {
        return new Response("Not found", {
          status: 404,
          headers: { "Content-Type": TYPES[".txt"] },
        })
      }
      return new Response(body, {
        headers: {
          "Content-Type": TYPES[extname(file)] ?? "application/octet-stream",
          // The _headers rules do not apply to responses that pass through the Worker.
          "Cache-Control": "public, max-age=0, must-revalidate",
        },
      })
    },
  }
  let origin
  const server = createServer(async (req, res) => {
    let path
    try {
      path = decodeURIComponent(new URL(req.url, origin).pathname)
    } catch {
      res.writeHead(400, { "Content-Type": TYPES[".txt"] }).end("Bad request")
      return
    }
    if (holdUrl?.test(origin + req.url)) await sleep(hold.ms)
    let file = normalize(join(root, path))
    if (file !== root && !file.startsWith(root + sep)) {
      res.writeHead(403, { "Content-Type": TYPES[".txt"] }).end("Forbidden")
      return
    }
    // Production runs the Worker first for these paths (run_worker_first).
    if (path.startsWith("/_astro/cjk-site-")) {
      const request = new Request(origin + req.url, { method: req.method, headers: req.headers })
      const response = await worker.fetch(request, { ASSETS: assets })
      const body = Buffer.from(await response.arrayBuffer())
      res.writeHead(response.status, {
        ...Object.fromEntries(response.headers),
        "Content-Length": body.length,
      })
      res.end(req.method === "HEAD" ? undefined : body)
      return
    }
    const info = await stat(file).catch(() => null)
    if (info?.isDirectory()) {
      if (!path.endsWith("/")) {
        res.writeHead(301, { Location: encodeURI(path + "/") }).end()
        return
      }
      file = join(file, "index.html")
    }
    const body = await readFile(file).catch(() => null)
    if (!body) {
      res.writeHead(404, { "Content-Type": TYPES[".txt"] }).end("Not found")
      return
    }
    const type = TYPES[extname(file)] ?? "application/octet-stream"
    const textual = type.startsWith("text/html") || type.startsWith("text/css")
    const out = stripLocal && textual ? Buffer.from(stripLocalSources(body.toString("utf8"))) : body
    res.writeHead(200, {
      "Content-Type": type,
      "Content-Length": out.length,
      "Cache-Control": path.startsWith("/_astro/")
        ? "public, max-age=31536000, immutable"
        : "public, max-age=0, must-revalidate",
    })
    res.end(req.method === "HEAD" ? undefined : out)
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  origin = `http://127.0.0.1:${server.address().port}`
  return {
    url: origin,
    close() {
      server.closeAllConnections()
      return new Promise((resolve) => server.close(resolve))
    },
  }
}
