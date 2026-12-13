// خدمة العمل (Service Worker): تخزّن ملفات التطبيق ليعمل حتى بدون إنترنت.
// عند تعديل الملفات، غيّر اسم الكاش (CACHE) ليحصل الهاتف على النسخة الجديدة.
const CACHE = "igadv-v1";
const ASSETS = [
  "./",
  "index.html",
  "styles.css",
  "analysis.js",
  "app.js",
  "manifest.webmanifest",
  "icon-192.png",
  "icon-512.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  // لا نخزّن ولا نعترض أي طلب إلى Meta، ولا أي طلب غير GET
  if (event.request.method !== "GET" || url.origin !== self.location.origin) return;

  // الشبكة أولًا (لتصل التحديثات)، والكاش عند انقطاع الإنترنت
  event.respondWith(
    fetch(event.request)
      .then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((cache) => cache.put(event.request, copy));
        return res;
      })
      .catch(() => caches.match(event.request))
  );
});
