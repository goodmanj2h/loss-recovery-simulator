/**
 * 손실복구 시뮬레이터 v3.0 오프라인·실시간 갱신 서비스 워커 (PWA)
 * - HTML·JS·매니페스트 핵심 파일은 Network-First(cache: 'no-store')로 받아와 새 배포본이 즉시 반영됩니다.
 * - 정적 라이브러리·아이콘은 Cache-First로 빠르게 로드하며, 오프라인에서도 전체 앱이 작동합니다.
 * - 외부 서버로의 임의 네트워크 요청은 캐싱하거나 중계하지 않습니다.
 */

const CACHE_NAME = 'loss-recovery-sim-v4.6';

// 오프라인에서도 앱이 100% 작동하도록 미리 캐싱할 로컬 파일 목록
const PRECACHE_ASSETS = [
    './',
    './index.html',
    './app.js',
    './sync.js',
    './guide.html',
    './manifest.json',
    './vendor/tailwindcss.js',
    './vendor/chart.umd.min.js',
    './vendor/qrcode.js',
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

self.addEventListener('message', (event) => {
    if (event.data && event.data.type === 'SKIP_WAITING') {
        self.skipWaiting();
    }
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

/** 앱 핵심 파일(HTML/JS/Manifest) 여부 판별 — 항상 최신 배포본을 우선 수신 */
function isAppShellRequest(req, url) {
    if (req.mode === 'navigate') return true;
    const p = url.pathname || '';
    return (
        p.endsWith('/') ||
        p.endsWith('/index.html') ||
        p.endsWith('/app.js') ||
        p.endsWith('/sync.js') ||
        p.endsWith('/manifest.json') ||
        p.endsWith('/guide.html')
    );
}

self.addEventListener('fetch', (event) => {
    const req = event.request;
    if (req.method !== 'GET') return;

    const url = new URL(req.url);
    // [보안] 동일 출처(같은 앱 서버) 요청만 처리하고, 외부 API(환율·Supabase)는 캐싱하지 않습니다.
    if (url.origin !== self.location.origin) {
        return;
    }

    if (isAppShellRequest(req, url)) {
        // Network-First: 온라인이면 즉시 서버의 최신 파일을 받아오고, 오프라인일 때만 캐시 사용
        event.respondWith(
            fetch(req, { cache: 'no-store' })
                .then((networkResponse) => {
                    if (networkResponse && networkResponse.status === 200) {
                        const copy = networkResponse.clone();
                        caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
                    }
                    return networkResponse;
                })
                .catch(() => caches.match(req))
        );
        return;
    }

    // 정적 자산(icons, vendor)은 Cache-First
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
