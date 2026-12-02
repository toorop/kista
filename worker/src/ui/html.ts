import type { KistaConfig, ShareGuestContext } from "../types.js";
import { ASSET_VERSION } from "./generated-assets.js";

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function safeJsonForScript(data: unknown): string {
  return JSON.stringify(data).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

export function renderHtml(config: KistaConfig, share?: ShareGuestContext): string {
  const isGuest = Boolean(share);
  const title = escapeHtml(share ? `${share.label || share.name} — ${config.siteTitle}` : config.siteTitle);
  const brandTitle = escapeHtml(config.siteTitle);
  const v = ASSET_VERSION;
  const assetBase = isGuest ? "/s/assets" : "/assets";
  const iconHref = isGuest ? "/s/icon.svg" : "/icon.svg";

  const headExtra = isGuest
    ? `  <meta name="robots" content="noindex, nofollow" />
  <link rel="icon" type="image/svg+xml" href="${iconHref}" />`
    : `  <meta name="mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
  <meta name="apple-mobile-web-app-title" content="${brandTitle}" />
  <link rel="icon" type="image/svg+xml" href="/icon.svg" />
  <link rel="icon" type="image/png" sizes="192x192" href="/icon-192.png" />
  <link rel="apple-touch-icon" href="/icon-192.png" />
  <link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials" />`;

  const shareBootstrapScript = share
    ? `\n  <script>window.__KISTA_SHARE__ = ${safeJsonForScript(share)};</script>`
    : "";

  const topbarLeft = isGuest
    ? `        <span class="brand brand-static" id="brand-link" title="${brandTitle}">
          <svg class="brand-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <rect x="3" y="6" width="18" height="13" rx="2.5"></rect>
            <path d="M3 10.5h18"></path>
            <rect x="9.5" y="9" width="5" height="3.5" rx="0.8" fill="var(--bg)"></rect>
          </svg>
          <span class="brand-name">${brandTitle}</span>
        </span>
        <nav class="breadcrumbs" id="breadcrumbs" aria-label="Breadcrumb"></nav>`
    : `        <button type="button" class="icon-btn" id="btn-toggle-sidebar" title="Toggle sidebar (⌘B)" aria-label="Toggle sidebar">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"></rect><path d="M9 4v16"></path></svg>
        </button>
        <a href="/" class="brand" id="brand-link" title="Home">
          <svg class="brand-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <rect x="3" y="6" width="18" height="13" rx="2.5"></rect>
            <path d="M3 10.5h18"></path>
            <rect x="9.5" y="9" width="5" height="3.5" rx="0.8" fill="var(--bg)"></rect>
          </svg>
          <span class="brand-name">${brandTitle}</span>
        </a>
        <nav class="breadcrumbs" id="breadcrumbs" aria-label="Breadcrumb"></nav>`;

  const topbarRight = isGuest
    ? `        <span class="share-guest-pill" id="share-guest-pill">Shared ${share?.type === "folder" ? "folder" : "file"}</span>
        <button type="button" class="icon-btn" id="btn-theme" title="Toggle Dark / Light theme" aria-label="Toggle theme">
          <svg class="icon-sun" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="12" cy="12" r="4"></circle><path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41m11.32-11.32 1.41-1.41"></path></svg>
          <svg class="icon-moon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"></path></svg>
        </button>`
    : `        <button type="button" class="search-trigger" id="btn-open-search" aria-label="Search">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="11" cy="11" r="7"></circle><path d="m20 20-3.5-3.5"></path></svg>
          <span class="search-trigger-label">Search files &amp; notes…</span>
          <kbd class="kbd">⌘K</kbd>
        </button>

        <button type="button" class="icon-btn desktop-only" id="btn-pins" title="Pinned &amp; Recent">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3 6.4 20.2l1.1-6.2L3 9.6l6.2-.9Z"></path></svg>
        </button>

        ${
          config.enableShares
            ? `<button type="button" class="icon-btn desktop-only" id="btn-shares" title="Shared links">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"></path><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"></path></svg>
        </button>`
            : ""
        }

        <button type="button" class="icon-btn desktop-only" id="btn-trash" title="Trash (30d retention)">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M3 6h18"></path><path d="M8 6V4h8v2"></path><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path></svg>
        </button>

        <button type="button" class="icon-btn" id="btn-theme" title="Toggle Dark / Light theme" aria-label="Toggle theme">
          <svg class="icon-sun" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="12" cy="12" r="4"></circle><path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41m11.32-11.32 1.41-1.41"></path></svg>
          <svg class="icon-moon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"></path></svg>
        </button>`;

  const ownerOverlays = isGuest
    ? ""
    : `
    <nav class="mobile-nav" id="mobile-nav" aria-label="Primary mobile navigation">
      <button type="button" class="mobile-nav-btn" data-nav="browse">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"></path></svg>
        <span>Files</span>
      </button>
      <button type="button" class="mobile-nav-btn" data-nav="search">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="11" cy="11" r="7"></circle><path d="m20 20-3.5-3.5"></path></svg>
        <span>Search</span>
      </button>
      <button type="button" class="mobile-nav-btn" data-nav="pins">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3 6.4 20.2l1.1-6.2L3 9.6l6.2-.9Z"></path></svg>
        <span>Pinned</span>
      </button>
      ${
        config.enableShares
          ? `<button type="button" class="mobile-nav-btn" data-nav="shares">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"></path><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"></path></svg>
        <span>Shares</span>
      </button>`
          : ""
      }
      <button type="button" class="mobile-nav-btn" data-nav="trash">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 6h18"></path><path d="M8 6V4h8v2"></path><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path></svg>
        <span>Trash</span>
      </button>
    </nav>
  </div>

  <!-- Search Modal -->
  <div class="modal-backdrop hidden" id="search-modal" role="dialog" aria-modal="true" aria-label="Search">
    <div class="search-dialog">
      <div class="search-input-row">
        <svg class="search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="11" cy="11" r="7"></circle><path d="m20 20-3.5-3.5"></path></svg>
        <input type="search" id="search-input" class="search-input" placeholder='Search names, full-text, #tag, "exact phrase", ext:pdf, -exclude…' autocomplete="off" spellcheck="false" />
        <button type="button" class="icon-btn" id="btn-close-search" title="Close (Esc)" aria-label="Close">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M18 6 6 18M6 6l12 12"></path></svg>
        </button>
      </div>

      <div class="search-filters">
        <div class="segmented" id="search-mode-group">
          <button type="button" class="seg-btn active" data-mode="all">All</button>
          <button type="button" class="seg-btn" data-mode="files">Names</button>
          <button type="button" class="seg-btn" data-mode="text">Full-text</button>
          <button type="button" class="seg-btn" data-mode="tags">Tags</button>
        </div>

        <select id="search-type-select" class="filter-select" aria-label="File type">
          <option value="all">All types</option>
          <option value="md">Markdown</option>
          <option value="doc">Documents</option>
          <option value="image">Images</option>
          <option value="code">Code &amp; text</option>
          <option value="media">Audio &amp; video</option>
          <option value="archive">Archives</option>
        </select>

        <label class="filter-check" id="search-scope-wrap" style="display:none">
          <input type="checkbox" id="search-scope-check" />
          <span id="search-scope-label">In folder</span>
        </label>

        <label class="filter-check">
          <input type="checkbox" id="search-trash-check" />
          <span>Trash</span>
        </label>

        <label class="filter-check">
          <input type="checkbox" id="search-regex-check" />
          <span>Regex</span>
        </label>
      </div>

      <div class="search-meta" id="search-meta"></div>
      <div class="search-results" id="search-results"></div>
    </div>
  </div>

  <!-- Share Modal -->
  <div class="modal-backdrop hidden" id="share-modal" role="dialog" aria-modal="true" aria-label="Share link">
    <div class="share-dialog" id="share-dialog"></div>
  </div>`;

  return `<!doctype html>
<html lang="en" data-theme="dark" data-v="${v}" data-asset-base="${assetBase}"${isGuest ? ' data-guest="1"' : ""}>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <meta name="theme-color" content="#0f1115" id="meta-theme-color" />
  <title>${title}</title>
${headExtra}
  <link rel="stylesheet" href="${assetBase}/styles.css?v=${v}" />
  <script>
    (function () {
      try {
        var saved = localStorage.getItem('kista:theme');
        var theme = saved === 'light' || saved === 'dark' ? saved : 'dark';
        document.documentElement.setAttribute('data-theme', theme);
        var meta = document.getElementById('meta-theme-color');
        if (meta) meta.setAttribute('content', theme === 'light' ? '#faf9f7' : '#0f1115');
      } catch (e) {}
    })();
  </script>${shareBootstrapScript}
</head>
<body>
  <div id="app" class="app-shell${isGuest ? " is-guest-share" : ""}">
    <header class="topbar">
      <div class="topbar-left">
${topbarLeft}
      </div>

      <div class="topbar-right">
${topbarRight}
      </div>
    </header>

    <div class="workspace-shell${isGuest ? " sidebar-collapsed" : ""}" id="workspace-shell">
      <div class="sidebar-backdrop hidden" id="sidebar-backdrop"></div>
      <aside class="global-sidebar" id="global-sidebar" aria-label="Vault navigation">
        <div class="global-sidebar-inner" id="global-sidebar-inner"></div>
      </aside>
      <main class="main-area" id="main-area">
        <div class="loading-state">Loading…</div>
      </main>
    </div>
${isGuest ? "  </div>" : ownerOverlays}

  <!-- Image Lightbox & Slideshow -->
  <div class="lightbox hidden" id="lightbox" role="dialog" aria-modal="true" aria-label="Image preview">
    <div class="lightbox-topbar">
      <div class="lightbox-title-group">
        <span class="lightbox-counter" id="lightbox-counter"></span>
        <span class="lightbox-caption" id="lightbox-caption"></span>
      </div>
      <div class="lightbox-actions">
        <button type="button" class="lb-btn hidden" id="lightbox-slideshow" title="Play / Pause slideshow (Space)">▶ Slideshow</button>
        <button type="button" class="lb-btn" id="lightbox-fullscreen" title="Fullscreen (F)">⛶ Fullscreen</button>
        <a class="lb-btn hidden" id="lightbox-download" download title="Download image">↓ Download</a>
        <button type="button" class="lb-btn lb-btn-close" id="lightbox-close" title="Close (Esc)" aria-label="Close">✕</button>
      </div>
    </div>
    <div class="lightbox-stage" id="lightbox-stage">
      <button type="button" class="lb-nav lb-prev hidden" id="lightbox-prev" aria-label="Previous image">‹</button>
      <img id="lightbox-img" alt="" />
      <button type="button" class="lb-nav lb-next hidden" id="lightbox-next" aria-label="Next image">›</button>
    </div>
  </div>

  <!-- Toast -->
  <div class="toast hidden" id="toast" role="status" aria-live="polite"></div>

  <script src="${assetBase}/app.js?v=${v}" defer></script>
</body>
</html>`;
}
