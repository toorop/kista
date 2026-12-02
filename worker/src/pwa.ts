import type { KistaConfig } from "./types.js";

/** Crisp minimalist Nordic chest monogram icon (works cleanly at 16px..512px). */
export const KISTA_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <rect width="512" height="512" rx="112" fill="#0f1115"/>
  <rect x="24" y="24" width="464" height="464" rx="92" fill="none" stroke="#232732" stroke-width="10"/>
  <rect x="108" y="152" width="296" height="224" rx="28" fill="#161920" stroke="#d4975a" stroke-width="20"/>
  <path d="M108 228 H404" stroke="#d4975a" stroke-width="18"/>
  <rect x="224" y="204" width="64" height="54" rx="12" fill="#0f1115" stroke="#d4975a" stroke-width="16"/>
  <circle cx="256" cy="231" r="8" fill="#d4975a"/>
</svg>`;

export function decodeBase64Bytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

export function buildManifest(config: KistaConfig): string {
  return JSON.stringify(
    {
      id: "/",
      name: config.siteTitle,
      short_name: config.siteTitle,
      description: "Read-only personal cloud vault explorer on Cloudflare R2",
      start_url: "/",
      scope: "/",
      display: "standalone",
      background_color: "#0f1115",
      theme_color: "#0f1115",
      icons: [
        {
          src: "/icon-192.png",
          sizes: "192x192",
          type: "image/png",
          purpose: "any",
        },
        {
          src: "/icon-512.png",
          sizes: "512x512",
          type: "image/png",
          purpose: "any",
        },
        {
          src: "/icon-maskable-512.png",
          sizes: "512x512",
          type: "image/png",
          purpose: "maskable",
        },
        {
          src: "/icon.svg",
          sizes: "any",
          type: "image/svg+xml",
          purpose: "any",
        },
      ],
    },
    null,
    2
  );
}

/**
 * Security-conscious PWA Service Worker:
 * - Caches ONLY the static App Shell (HTML, JS, CSS, icons, manifest).
 * - NEVER persists private /api/* or /raw/* files on disk.
 * - Handles Cloudflare Access session expiration cleanly without trapping redirects.
 */
export function buildServiceWorker(version: string): string {
  return `const CACHE_NAME = 'kista-shell-${version}';
const SHELL_URLS = [
  '/',
  '/assets/styles.css?v=${version}',
  '/assets/app.js?v=${version}',
  '/icon.svg',
  '/icon-192.png',
  '/icon-512.png',
  '/icon-maskable-512.png',
  '/manifest.webmanifest'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_URLS).catch(() => {}))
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

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Never intercept private API calls, raw file downloads, or public share links
  if (
    url.pathname.startsWith('/api/') ||
    url.pathname.startsWith('/raw/') ||
    url.pathname === '/s' ||
    url.pathname.startsWith('/s/')
  ) {
    return;
  }

  // Network-first for HTML navigations so Cloudflare Access redirects always work cleanly
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req).catch(() => caches.match('/'))
    );
    return;
  }

  // Cache-first for static UI assets
  if (
    url.pathname.startsWith('/assets/') ||
    url.pathname === '/icon.svg' ||
    url.pathname === '/icon-192.png' ||
    url.pathname === '/icon-512.png' ||
    url.pathname === '/icon-maskable-512.png' ||
    url.pathname === '/manifest.webmanifest'
  ) {
    event.respondWith(
      caches.match(req).then((cached) => {
        if (cached) return cached;
        return fetch(req).then((res) => {
          if (res.ok && res.type === 'basic') {
            const clone = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, clone));
          }
          return res;
        });
      })
    );
  }
});
`;
}
