// sw.js - LINE HUNTER オフライン＆微弱電波即時復帰 Service Worker
const CACHE_PREFIX = 'lh-stealth-shell-';
const CACHE_VERSION = 'v1.0.0';
const CACHE_NAME = `${CACHE_PREFIX}${CACHE_VERSION}`;

async function fetchVerifiedHtmlShell(scope) {
  const candidates = [
    new URL('./', scope).href,
    new URL('./index.html', scope).href
  ];
  let lastErr = null;
  for (const targetUrl of candidates) {
    try {
      const req = new Request(targetUrl, { cache: 'reload', credentials: 'same-origin' });
      const res = await fetch(req);
      if (!res.ok) {
        lastErr = new Error(`HTTP ${res.status} on ${targetUrl}`);
        continue;
      }
      const finalHref = res.url || targetUrl;
      if (!finalHref.startsWith(scope)) {
        lastErr = new Error(`OutOfScopeRedirect: ${finalHref}`);
        continue;
      }
      const htmlText = await res.text();
      // 店舗フリーWi-Fiのキャプティブポータル画面やエラーHTMLによるキャッシュ上書きを防止
      if (!htmlText.includes('id="app-shell"')) {
        lastErr = new Error(`InvalidShellSignature on ${targetUrl}`);
        continue;
      }
      return htmlText;
    } catch (err) {
      lastErr = err;
    }
  }
  throw (lastErr || new Error('ShellFetchFailed'));
}

async function fetchVerifiedManifest(scope) {
  const manifestUrl = new URL('./manifest.webmanifest', scope).href;
  const req = new Request(manifestUrl, { cache: 'reload', credentials: 'same-origin' });
  const res = await fetch(req);
  if (!res.ok) {
    throw new Error(`ManifestHTTP ${res.status}`);
  }
  const finalHref = res.url || manifestUrl;
  if (!finalHref.startsWith(scope)) {
    throw new Error(`ManifestRedirectOutOfScope: ${finalHref}`);
  }
  const text = await res.text();
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed.name !== 'string') {
    throw new Error('InvalidManifestJson');
  }
  return { manifestUrl, text };
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const scope = self.registration.scope;
    const [htmlText, manifestData] = await Promise.all([
      fetchVerifiedHtmlShell(scope),
      fetchVerifiedManifest(scope)
    ]);

    const cache = await caches.open(CACHE_NAME);
    const rootUrl = new URL('./', scope).href;
    const indexUrl = new URL('./index.html', scope).href;
    const htmlHeaders = { 'Content-Type': 'text/html; charset=utf-8' };

    // Chromiumのリダイレクト済みResponse拒否エラーを防ぐため新規Responseとして両方へ格納
    await Promise.all([
      cache.put(rootUrl, new Response(htmlText, { status: 200, headers: htmlHeaders })),
      cache.put(indexUrl, new Response(htmlText, { status: 200, headers: htmlHeaders })),
      cache.put(
        manifestData.manifestUrl,
        new Response(manifestData.text, {
          status: 200,
          headers: { 'Content-Type': 'application/manifest+json; charset=utf-8' }
        })
      )
    ]);

    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    // 微弱電波エリアでの余計な通信待機を防ぐためNavigation Preloadを無効化
    if (self.registration.navigationPreload) {
      try {
        await self.registration.navigationPreload.disable();
      } catch (_) {}
    }

    // 同一オリジン上の別アプリキャッシュを保護しつつ、本アプリの旧バージョンのみ削除
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
        .map((oldKey) => caches.delete(oldKey))
    );

    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  const scope = self.registration.scope;
  const isFavicon = url.pathname.endsWith('/favicon.ico');
  if (!url.href.startsWith(scope) && !isFavicon) return;

  // 1. アプリ起動・Gemini復帰時のタブ再読込（通信待ち0msで即座にキャッシュから復帰）
  if (req.mode === 'navigate') {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      const indexUrl = new URL('./index.html', scope).href;
      const rootUrl = new URL('./', scope).href;

      const cachedShell =
        (await cache.match(req, { ignoreSearch: true })) ||
        (await cache.match(indexUrl)) ||
        (await cache.match(rootUrl));

      if (cachedShell) {
        return cachedShell;
      }

      try {
        const netRes = await fetch(req);
        if (netRes && netRes.ok) {
          const finalHref = netRes.url || req.url;
          if (finalHref.startsWith(scope)) {
            const text = await netRes.text();
            const cleanRes = new Response(text, {
              status: 200,
              headers: { 'Content-Type': 'text/html; charset=utf-8' }
            });
            if (text.includes('id="app-shell"')) {
              cache.put(indexUrl, cleanRes.clone()).catch(() => {});
              cache.put(rootUrl, cleanRes.clone()).catch(() => {});
            }
            return cleanRes;
          }
        }
        return netRes;
      } catch (_) {
        // 万一ストレージ消去直後に圏外で開いた場合も白画面・恐竜画面を出さず暗色画面を維持
        return new Response(
          '<!DOCTYPE html><html lang="ja"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>LINE</title><style>body{margin:0;height:100dvh;display:flex;align-items:center;justify-content:center;background:#1F2329;color:#ADB5BD;font-family:sans-serif;font-size:13px;}</style></head><body>接続待機中（電波のある場所で一度再読み込みしてください）</body></html>',
          {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8' }
          }
        );
      }
    })());
    return;
  }

  // 2. favicon.ico 未配置時の不要な404エラー抑止
  if (isFavicon) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      const hit = await cache.match(req);
      if (hit) return hit;
      return new Response(null, { status: 204 });
    })());
    return;
  }

  // 3. sw.js 自体はブラウザの更新検知に任せるためキャッシュ対象から除外
  const swScriptUrl = new URL('./sw.js', scope).href;
  if (url.href === swScriptUrl) return;

  // 4. スコープ内の静的アセット（manifest.webmanifest や後から追加したPNGアイコン等）
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(req, { ignoreSearch: true });
    if (cached) {
      return cached;
    }
    try {
      const netRes = await fetch(req);
      if (netRes && netRes.ok && !netRes.redirected) {
        cache.put(req, netRes.clone()).catch(() => {});
      }
      return netRes;
    } catch (_) {
      return new Response(null, { status: 504 });
    }
  })());
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});
