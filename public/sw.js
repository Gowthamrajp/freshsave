/* FreshSave service worker — offline app shell + runtime caching.
 * The Gemini API is never cached (POST + explicit bypass).
 *
 * Bump VERSION on every deploy that changes index.html / app.js / sw.js so the
 * old precache is purged and clients pick up the new build. The app shell is
 * served network-first (fresh when online, cached when offline) so code updates
 * propagate without users needing to clear anything. */
const VERSION = "freshsave-v2";
const CDN_CACHE = VERSION + "-cdn";
const CORE = [
  "./",
  "./index.html",
  "./app.js",
  "./manifest.webmanifest",
  "./icon.svg",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(VERSION).then((cache) => cache.addAll(CORE)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== VERSION && k !== CDN_CACHE).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);

  // Only handle GET; let the AI API and everything else go straight to network.
  if (req.method !== "GET" || url.hostname.includes("generativelanguage.googleapis.com")) {
    return;
  }

  // Fonts / Tailwind CDN: stale-while-revalidate.
  const isCdn = /fonts\.(googleapis|gstatic)\.com$/.test(url.hostname) || url.hostname === "cdn.tailwindcss.com";
  if (isCdn) {
    event.respondWith(
      caches.open(CDN_CACHE).then(async (cache) => {
        const cached = await cache.match(req);
        const network = fetch(req).then((res) => { if (res.ok) cache.put(req, res.clone()); return res; }).catch(() => cached);
        return cached || network;
      })
    );
    return;
  }

  if (url.origin === self.location.origin) {
    // Immutable assets (icons/images): cache-first.
    const isAsset = req.destination === "image" || /\.(png|svg|jpe?g|webp|ico)$/i.test(url.pathname);
    if (isAsset) {
      event.respondWith(
        caches.match(req).then((cached) =>
          cached || fetch(req).then((res) => {
            if (res.ok) { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(req, copy)); }
            return res;
          })
        )
      );
      return;
    }

    // App shell (HTML / JS / manifest): network-first, fall back to cache offline.
    event.respondWith(
      fetch(req).then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(req, copy)); }
        return res;
      }).catch(() => caches.match(req).then((cached) => cached || caches.match("./index.html")))
    );
  }
});
