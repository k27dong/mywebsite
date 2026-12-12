;(() => {
  const CJK = __CJK_FACES__
  const CACHED_FONT_TIMEOUT_MS = 100
  const RECORD = "cjk-fonts:v1"
  const fonts = document.fonts
  const canLoad = window.FontFace && fonts && window.fetch
  const added = {}
  const removed = {}
  const prefetched = {}
  let data
  let manifest
  let loaded
  let run
  let navigation
  let swapped

  const width = () => (matchMedia(CJK.media.mobile).matches ? "mobile" : "desktop")

  const read = () => {
    try {
      return JSON.parse(localStorage.getItem(RECORD)) || {}
    } catch {
      return {}
    }
  }

  const store = (id, url, only) => {
    try {
      const record = read()
      if (only && record[id] !== only) return
      if (url) record[id] = url
      else delete record[id]
      localStorage.setItem(RECORD, JSON.stringify(record))
    } catch {}
  }

  const preload = (href) => {
    const link = document.createElement("link")
    link.rel = "preload"
    link.as = "font"
    link.type = "font/woff2"
    link.crossOrigin = ""
    link.href = href
    document.head.appendChild(link)
  }

  const recorded = (id, url, file) => {
    const face = new FontFace(CJK.faces[id].family, "url(" + url + ")", {
      weight: CJK.faces[id].weight,
      display: "block",
    })
    // Added before any text is laid out, so the text stays blank instead of using a system font.
    fonts.add(face)
    added[id] = url
    let fell
    const fallBack = () => {
      if (fell) return
      fell = true
      fonts.delete(face)
      if (added[id] === url) added[id] = 0
      ;(removed[id] || []).forEach((style) => document.head.appendChild(style))
      if (file) preload(file)
      store(id, 0, url)
    }
    const timer = setTimeout(fallBack, CACHED_FONT_TIMEOUT_MS)
    fetch(url, { cache: "only-if-cached", mode: "same-origin" })
      .then((res) => {
        res.body.cancel()
        return face.load()
      })
      .then(() => clearTimeout(timer), fallBack)
  }

  const apply = (doc, start) => {
    data = JSON.parse(doc.getElementById("cjk-fonts-data").textContent)
    const record = canLoad ? read() : {}
    const page = data.page
    Object.keys(Object.assign({}, page.mobile, page.desktop)).forEach((id) => {
      const url = record[id]
      const file = start && page[width()][id]
      if (!url) {
        if (file) preload(file)
      } else if (url === data.site[id]) {
        removed[id] = Array.from(doc.querySelectorAll('style[data-cjk-face="' + id + '"]'))
        removed[id].forEach((style) => style.remove())
        if (added[id] !== url) recorded(id, url, file)
      } else if (added[id] !== url) {
        recorded(id, url, file)
      }
    })
  }

  const download = async (signal) => {
    if (!manifest) manifest = await (await fetch(data.manifest, { priority: "low", signal })).json()
    for (const id of [CJK.body[width()]].concat(CJK.background)) {
      const url = data.site[id]
      if (read()[id] === url || added[id] === url) continue
      const res = await fetch(url, { priority: "low", signal })
      const face = new FontFace(CJK.faces[id].family, await res.arrayBuffer(), {
        weight: CJK.faces[id].weight,
        display: "block",
      })
      await face.load()
      fonts.add(face)
      added[id] = url
      store(id, url)
    }
  }

  const start = () =>
    (window.requestIdleCallback || setTimeout)(() => {
      if (!loaded || run || navigation) return
      const signal = (run = new AbortController()).signal
      download(signal).catch((error) => {
        if (!signal.aborted || error.name !== "AbortError") throw error
        // Only an aborted run starts again: a finished or failed one keeps run set.
        run = 0
        start()
      })
    })

  const prefetch = (event) => {
    const link = event.target.closest("a[href]")
    if (!manifest || !link || link.origin !== location.origin) return
    const path = decodeURI(link.pathname)
    const page = manifest.pages[path] || manifest.pages[path + "/"]
    if (!page) return
    const record = read()
    const files = page[width()]
    Object.keys(files).forEach((id) => {
      const url = files[id]
      if (record[id] === data.site[id] || prefetched[url]) return
      prefetched[url] = 1
      fetch(url).then((res) => res.blob())
    })
  }

  apply(document, true)
  if (!canLoad) return
  addEventListener("load", () => {
    loaded = 1
    start()
  })
  addEventListener("pointerover", prefetch)
  addEventListener("pointerdown", prefetch)
  document.addEventListener("astro:before-swap", (event) => {
    swapped = event.signal
    apply(event.newDocument)
  })
  // The next page's own fonts get the connection to themselves until they have loaded.
  document.addEventListener("astro:before-preparation", (event) => {
    navigation = event.signal
    if (run) run.abort()
  })
  document.addEventListener("astro:page-load", () => {
    const current = navigation
    // Astro also fires page-load at window load and for a navigation a newer one replaced.
    if (swapped !== current) return
    fonts.ready.then(() => {
      if (navigation !== current) return
      navigation = 0
      start()
    })
  })
})()
