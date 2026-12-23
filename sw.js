// T4U TRAFFIC: keeps the page on the phone so that it opens without internet.
// Change V whenever any file in FILES changes.
const V = "t4u-tests-1";
const FILES = ["./", "manifest.json", "places.json", "favicon.png", "apple-touch-icon.png", "icon-192.png",
  "lib/leaflet.js", "lib/leaflet.css", "fonts/gilda.woff2",
  ...["400", "600", "700"].flatMap(w => [`fonts/ss3-latin-${w}.woff2`, `fonts/ss3-latin-ext-${w}.woff2`])];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(V).then(c => c.addAll(FILES.map(f => new Request(f, { cache: "reload" })))).then(() => self.skipWaiting()));
});
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(k => Promise.all(k.filter(n => n !== V).map(n => caches.delete(n)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", e => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET" || u.origin !== location.origin) return;
  if (e.request.mode === "navigate") {
    // newest page when there is signal; the stored one if the network fails or takes over 3 s
    const net = fetch(e.request).then(r => {
      if (r.ok && u.pathname === new URL("./", location).pathname) { const c = r.clone(); e.waitUntil(caches.open(V).then(k => k.put("./", c))); }
      return r;
    });
    const stored = () => caches.match("./");
    e.respondWith(Promise.race([net, new Promise(r => setTimeout(r, 3000))]).then(async r => r || (await stored()) || net).catch(async err => (await stored()) || Promise.reject(err)));
    return;
  }
  e.respondWith(caches.match(e.request).then(r => r || fetch(e.request)));
});
