// Versioned precache + offline-ready service worker for Android PWA.
// Vite injects CACHE_VERSION and PRECACHE_URLS into dist/sw.js during `vite build`.
const CACHE_PREFIX = 'robotics-roadmap-pwa-'
const CACHE_VERSION = '__PWA_CACHE_VERSION__'
const CACHE = `${CACHE_PREFIX}${CACHE_VERSION}`
const LEGACY_CACHE_NAME = 'robotics-roadmap-v1'
const MAX_RETAINED_PREV_CACHES = 1
const MAX_RETAINED_PREV_CACHES_WITH_CLIENTS = 2
const PRECACHE_URLS = /* __PWA_PRECACHE_URLS__ */ [
  './',
  './index.html',
  './manifest.webmanifest',
  './icon-192.png',
  './icon-512.png',
]

const PRECACHE_BATCH_SIZE = 8

function scopeUrl(rel) {
  return new URL(rel, self.registration.scope).href
}

function isCacheableResponse(res) {
  return Boolean(res && res.ok && (res.type === 'basic' || res.type === 'default'))
}

async function cleanResponse(res) {
  if (!res.redirected) return res
  const body = await res.arrayBuffer()
  return new Response(body, {
    status: res.status,
    statusText: res.statusText,
    headers: new Headers(res.headers),
  })
}

async function precacheAll() {
  const cache = await caches.open(CACHE)
  const urls = [...new Set(PRECACHE_URLS.map(scopeUrl))]
  for (let i = 0; i < urls.length; i += PRECACHE_BATCH_SIZE) {
    const batch = urls.slice(i, i + PRECACHE_BATCH_SIZE)
    await Promise.all(
      batch.map(async (url) => {
        const res = await fetch(new Request(url, { cache: 'reload' }))
        if (!res.ok) throw new Error(`Precache failed (${res.status}): ${url}`)
        await cache.put(url, await cleanResponse(res))
      }),
    )
  }
}

async function pruneOldCaches() {
  const keys = await caches.keys()
  const oldPrefixKeys = keys.filter((k) => k !== CACHE && k.startsWith(CACHE_PREFIX))
  let openWindows = 0
  if (self.clients && typeof self.clients.matchAll === 'function') {
    try {
      const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      openWindows = Array.isArray(list) ? list.length : 0
    } catch {
      openWindows = 1
    }
  }
  // Retain the immediately previous app cache(s) so already-open tabs from the previous deploy can still
  // lazy-load their content-hashed ReviewDialog / quiz bank chunks offline right after a deploy activates.
  const keepCount = openWindows > 0 ? MAX_RETAINED_PREV_CACHES_WITH_CLIENTS : MAX_RETAINED_PREV_CACHES
  const toDelete = oldPrefixKeys.length > keepCount ? oldPrefixKeys.slice(0, oldPrefixKeys.length - keepCount) : []
  if (keys.includes(LEGACY_CACHE_NAME) && LEGACY_CACHE_NAME !== CACHE) {
    toDelete.push(LEGACY_CACHE_NAME)
  }
  await Promise.all(toDelete.map((k) => caches.delete(k)))
}

async function matchAppCaches(req) {
  const current = await caches.open(CACHE)
  const hit = await current.match(req)
  if (hit) return hit
  const keys = await caches.keys()
  for (let i = keys.length - 1; i >= 0; i--) {
    const key = keys[i]
    if (key === CACHE || !key.startsWith(CACHE_PREFIX)) continue
    const cache = await caches.open(key)
    const oldHit = await cache.match(req)
    if (oldHit) return oldHit
  }
  return null
}

function isExcludedRequest(req, url) {
  if (req.method !== 'GET') return true
  if (url.origin !== self.location.origin) return true
  if (url.hostname === 'api.github.com' || url.hostname.endsWith('.github.com')) return true
  if (!url.href.startsWith(self.registration.scope)) return true
  const relPath = url.href.slice(self.registration.scope.length)
  if (relPath.startsWith('__quiz') || relPath.startsWith('__update')) return true
  return false
}

function isHashedAsset(url) {
  const relPath = url.href.slice(self.registration.scope.length)
  return relPath.startsWith('assets/')
}

self.addEventListener('install', (event) => {
  event.waitUntil(precacheAll().then(() => self.skipWaiting()))
})

self.addEventListener('activate', (event) => {
  event.waitUntil(pruneOldCaches().then(() => self.clients.claim()))
})

self.addEventListener('fetch', (event) => {
  const req = event.request
  const url = new URL(req.url)
  if (isExcludedRequest(req, url)) return

  // 1. Page navigations only: network-first (revalidated) so new deploys load immediately; offline fallback uses current CACHE only
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req, { cache: 'no-cache' })
        .then(async (res) => {
          if (isCacheableResponse(res)) {
            const copy = await cleanResponse(res.clone())
            const cache = await caches.open(CACHE)
            await cache.put(req, copy)
          }
          return res
        })
        .catch(async () => {
          const cache = await caches.open(CACHE)
          return (
            (await cache.match(req, { ignoreSearch: true })) ||
            (await cache.match(scopeUrl('./'))) ||
            (await cache.match(scopeUrl('./index.html'))) ||
            Response.error()
          )
        }),
    )
    return
  }

  // 2. Content-hashed build assets (JS, CSS, KaTeX woff2, quiz banks): check current CACHE first, then retained previous app caches, never HTML fallback
  if (isHashedAsset(url)) {
    event.respondWith(
      matchAppCaches(req).then(async (hit) => {
        if (hit) return hit
        try {
          const res = await fetch(req)
          if (isCacheableResponse(res)) {
            const cache = await caches.open(CACHE)
            await cache.put(req, res.clone())
          }
          return res
        } catch {
          return Response.error()
        }
      }),
    )
    return
  }

  // 3. Unhashed same-origin assets (manifest, icons, lesson figures): network-first, app cache fallback, never HTML fallback
  event.respondWith(
    fetch(req)
      .then(async (res) => {
        if (isCacheableResponse(res)) {
          const cache = await caches.open(CACHE)
          await cache.put(req, res.clone())
        }
        return res
      })
      .catch(async () => (await matchAppCaches(req)) || Response.error()),
  )
})
