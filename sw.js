const CACHE_NAME = 'ronsho-app-cache-v273';
const PRECACHE_URLS = [
  './',
  './index.html',
  './js/core.js',
  './js/theme.js',
  './js/duplicate-check.js',
  './js/entry-edit.js',
  './js/write.js',
  './js/write-history.js',
  './js/orphan-log.js',
  './js/study-table.js',
  './js/quiz.js',
  './js/speech.js',
  './js/countdown.js',
  './js/past-exam.js',
  './js/precedent.js',
  './js/book.js',
  './js/lawref.js',
  './js/exam-docs.js',
  './js/exam-refs.js',
  './js/exam-marks.js',
  './js/exam-hl.js',
  './data/exam/refs.json',
  './data/exam/hl-stats.json',
  './js/gamification.js',
  './js/settings.js',
  './js/backup.js',
  './js/pet.js',
  './js/init.js',
  './style.css',
  './drive-sync.js',
  './manifest.json',
  './assets/icon-192.png',
  './assets/icon-512.png',
  './vendor/jszip/jszip.min.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => Promise.allSettled(PRECACHE_URLS.map((url) => cache.add(url))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function isSyncOrAuthRequest(url) {
  // e-Gov法令APIは条文の最新版を常に取得したいため、キャッシュ対象外にする
  return /googleapis\.com|accounts\.google\.com|google\.com\/gsi|script\.google\.com|laws\.e-gov\.go\.jp/.test(url);
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = req.url;
  if (isSyncOrAuthRequest(url)) return;

  // GitHub Pagesは静的ファイルに10分間のブラウザキャッシュを付けるため、
  // そのまま取得すると新バージョンのindex.htmlと古いjsが混ざることがある。
  // 同じサイト内のファイルは毎回サーバーに更新有無を確認（変更なしなら304で軽い）する
  const sameOrigin = new URL(url).origin === self.location.origin;
  const networkFetch = sameOrigin ? fetch(url, { cache: 'no-cache', credentials: 'same-origin' }) : fetch(req);
  event.respondWith(
    networkFetch
      .then((res) => {
        if (res && res.ok) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, clone));
        }
        return res;
      })
      .catch(() => caches.match(req).then((cached) => {
        if (cached) return cached;
        if (req.mode === 'navigate') return caches.match('./index.html');
        return Promise.reject('offline and not cached');
      }))
  );
});
