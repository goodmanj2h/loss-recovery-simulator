/**
 * 손실복구 시뮬레이터 v2.1 오프라인 서비스 워커 (PWA)
 * - 동일 출처(Same-Origin)의 필수 앱 리소스만 로컬에 캐싱해 오프라인 실행을 지원합니다.
 * - 외부 서버로의 임의 네트워크 요청은 일절 캐싱하거나 중계하지 않습니다.
 */

const CACHE_NAME = 'loss-recovery-sim-v2.1';

// 오프라인에서도 앱이 100% 작동하도록 미리 캐싱할 로컬 파일 목록
const PRECACHE_ASSETS = [
    './',
    './index.html',
    './app.js',
    './guide.html',
    './manifest.json',
    './vendor/tailwindcss.js',
    './vendor/chart.umd.min.js',
    './icons/icon-192.png',
    './icons/icon-512.png',
    './icons/apple-touch-icon.png',
    './icons/favicon-32.png'
];

self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(CACHE_NAME)
            .then((cache) => cache.addAll(PRECACHE_ASSETS))
            .then(() => self.skipWaiting())
    );
});

self.addEventListener('activate', (event) => {
    // 이전 버전 캐시는 깔끔하게 정리합니다.
    event.waitUntil(
        caches.keys().then((keys) =>
            Promise.all(
                keys
                    .filter((key) => key !== CACHE_NAME)
                    .map((oldKey) => caches.delete(oldKey))
            )
        ).then(() => self.clients.claim())
    );
});

self.addEventListener('fetch', (event) => {
    const req = event.request;
    if (req.method !== 'GET') return;

    const url = new URL(req.url);
    // [보안] 동일 출처(같은 앱 서버) 요청만 처리하고, 외부 도메인 요청은 차단합니다.
    if (url.origin !== self.location.origin) {
        return;
    }

    event.respondWith(
        caches.match(req).then((cached) => {
            if (cached) {
                return cached;
            }
            return fetch(req).then((networkResponse) => {
                if (networkResponse && networkResponse.status === 200) {
                    const copy = networkResponse.clone();
                    caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
                }
                return networkResponse;
            });
        })
    );
});
