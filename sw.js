// Service worker: lưu sẵn app để mở được cả khi không có mạng
const CACHE = "cubase-web-0.10";   // đổi theo APP_VERSION mỗi lần cập nhật để máy tải lại bản mới
const FILES = ["./", "index.html", "style.css", "app.js", "manifest.webmanifest", "icon-192.png", "icon-512.png"];
self.addEventListener("install", e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting())); });
self.addEventListener("activate", e => {
    e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", e => {
    if (e.request.method !== "GET") return;
    e.respondWith(caches.match(e.request).then(hit => {
        const net = fetch(e.request).then(res => { if (res.ok) caches.open(CACHE).then(c => c.put(e.request, res.clone())); return res; }).catch(() => hit);
        return hit || net;      // có bản lưu thì dùng ngay, đồng thời cập nhật nền
    }));
});
