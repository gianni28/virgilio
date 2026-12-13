// Virgilio — service worker: cache dell'app + notifiche push
const V = "virgilio-v10";
const SHELL = ["./", "index.html", "manifest.webmanifest", "img/virgilio.webp", "img/lupo.webp", "img/demone.webp", "img/icon-192.png", "img/apple-touch-icon.png"];
const BASE = self.registration.scope; // es. https://gianni28.github.io/virgilio/
const rel = (p) => new URL(String(p || "").replace(/^\//, ""), BASE).href;

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(V).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== V).map((k) => caches.delete(k)))).then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET") return;
  if (u.hostname.endsWith("supabase.co")) return; // dati sempre dalla rete
  const isFont = u.hostname.includes("fonts.g");
  const isPage = e.request.mode === "navigate" || u.pathname.endsWith("/") || u.pathname.endsWith(".html");
  if (isPage) {
    // rete prima, cache se offline
    e.respondWith(
      fetch(e.request)
        .then((r) => { const cp = r.clone(); caches.open(V).then((c) => c.put(rel("index.html"), cp)); return r; })
        .catch(() => caches.match(rel("index.html"))),
    );
    return;
  }
  if (isFont || u.origin === location.origin) {
    e.respondWith(
      caches.match(e.request).then((hit) =>
        hit || fetch(e.request).then((r) => { const cp = r.clone(); caches.open(V).then((c) => c.put(e.request, cp)); return r; }),
      ),
    );
  }
});

self.addEventListener("push", (e) => {
  let d = {};
  try { d = e.data.json(); } catch { d = { title: "Virgilio", body: e.data ? e.data.text() : "" }; }
  e.waitUntil(
    self.registration.showNotification(d.title || "Virgilio", {
      body: d.body || "",
      icon: rel("img/icon-192.png"),
      badge: rel("img/icon-192.png"),
      tag: d.tag || undefined,
      data: { url: rel(d.url || "") },
    }),
  );
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || BASE;
  e.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((cs) => {
      for (const c of cs) {
        if ("focus" in c) { c.postMessage({ goto: url }); return c.focus(); }
      }
      return self.clients.openWindow(url);
    }),
  );
});
