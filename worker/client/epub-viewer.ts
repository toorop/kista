import DOMPurify from "dompurify";
import { unzipSync } from "fflate";

interface TocItem {
  label: string;
  href: string; // resolved full zip path (without hash)
  hash: string;
  depth: number;
}

interface ParsedEpub {
  title: string;
  author: string;
  spine: string[]; // full zip paths in reading order
  toc: TocItem[];
  files: Map<string, Uint8Array>;
  filesLower: Map<string, Uint8Array>;
  mimeByPath: Map<string, string>;
}

type ReadingMode = "paginated" | "scroll";

interface SavedPosition {
  chapter: number;
  ratio: number; // 0..1 progress inside chapter
}

const POS_STORAGE_KEY = "kista:epub-pos:v1";
const FONT_STORAGE_KEY = "kista:epub-font-px";
const MODE_STORAGE_KEY = "kista:epub-mode";
const PAGE_GAP = 32;

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function resolveZipPath(baseDir: string, rel: string): string {
  let clean = rel;
  try {
    clean = decodeURIComponent(rel);
  } catch {}
  clean = clean.replace(/^\/+/, "");
  const parts = (baseDir ? `${baseDir}/${clean}` : clean).split("/");
  const out: string[] = [];
  for (const p of parts) {
    if (!p || p === ".") continue;
    if (p === "..") out.pop();
    else out.push(p);
  }
  return out.join("/");
}

function dirOf(path: string): string {
  const i = path.lastIndexOf("/");
  return i === -1 ? "" : path.slice(0, i);
}

function getFileBytes(
  epub: { files: Map<string, Uint8Array>; filesLower: Map<string, Uint8Array> },
  path: string
): Uint8Array | undefined {
  return epub.files.get(path) ?? epub.filesLower.get(path.toLowerCase());
}

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

function parseXml(xmlText: string): Document {
  const parser = new DOMParser();
  const doc = parser.parseFromString(xmlText, "application/xml");
  if (doc.querySelector("parsererror")) {
    return parser.parseFromString(xmlText, "text/html");
  }
  return doc;
}

function findFirstByLocalName(root: Document | Element, localName: string): Element | null {
  const target = localName.toLowerCase();
  const all = root.getElementsByTagName("*");
  for (let i = 0; i < all.length; i++) {
    const el = all[i]!;
    if (el.localName.toLowerCase() === target || el.tagName.toLowerCase().endsWith(`:${target}`)) {
      return el;
    }
  }
  return null;
}

function findAllByLocalName(root: Document | Element, localName: string): Element[] {
  const target = localName.toLowerCase();
  const res: Element[] = [];
  const all = root.getElementsByTagName("*");
  for (let i = 0; i < all.length; i++) {
    const el = all[i]!;
    if (el.localName.toLowerCase() === target || el.tagName.toLowerCase().endsWith(`:${target}`)) {
      res.push(el);
    }
  }
  return res;
}

function guessMime(path: string): string {
  const ext = path.split(".").pop()?.toLowerCase() || "";
  const map: Record<string, string> = {
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
    gif: "image/gif",
    webp: "image/webp",
    svg: "image/svg+xml",
    bmp: "image/bmp",
  };
  return map[ext] || "application/octet-stream";
}

function parseEpubArchive(rawBytes: Uint8Array): ParsedEpub {
  const unzipped = unzipSync(rawBytes);
  const files = new Map<string, Uint8Array>();
  const filesLower = new Map<string, Uint8Array>();
  for (const [k, v] of Object.entries(unzipped)) {
    const norm = k.replace(/^\/+/, "");
    files.set(norm, v);
    filesLower.set(norm.toLowerCase(), v);
  }

  // 1. Locate OPF via META-INF/container.xml
  let opfPath = "";
  const containerBytes = getFileBytes({ files, filesLower }, "META-INF/container.xml");
  if (containerBytes) {
    const containerDoc = parseXml(decodeUtf8(containerBytes));
    const rootfile = findFirstByLocalName(containerDoc, "rootfile");
    opfPath = rootfile?.getAttribute("full-path")?.trim() || "";
  }
  if (!opfPath) {
    for (const k of files.keys()) {
      if (k.toLowerCase().endsWith(".opf")) {
        opfPath = k;
        break;
      }
    }
  }
  if (!opfPath) {
    throw new Error("Invalid EPUB: package .opf file not found");
  }

  const opfBytes = getFileBytes({ files, filesLower }, opfPath);
  if (!opfBytes) {
    throw new Error(`Invalid EPUB: cannot read ${opfPath}`);
  }

  const opfDir = dirOf(opfPath);
  const opfDoc = parseXml(decodeUtf8(opfBytes));

  const title = findFirstByLocalName(opfDoc, "title")?.textContent?.trim() || "Untitled Book";
  const author = findFirstByLocalName(opfDoc, "creator")?.textContent?.trim() || "";

  // 2. Manifest
  const manifest = new Map<string, { href: string; mediaType: string; properties: string }>();
  const mimeByPath = new Map<string, string>();
  let navPath = "";
  let ncxPath = "";

  for (const item of findAllByLocalName(opfDoc, "item")) {
    const id = item.getAttribute("id") || "";
    const rawHref = item.getAttribute("href") || "";
    const mediaType = item.getAttribute("media-type") || "";
    const properties = item.getAttribute("properties") || "";
    if (!rawHref) continue;
    const fullHref = resolveZipPath(opfDir, rawHref);
    if (id) manifest.set(id, { href: fullHref, mediaType, properties });
    if (mediaType) mimeByPath.set(fullHref.toLowerCase(), mediaType);
    if (properties.split(/\s+/).includes("nav")) {
      navPath = fullHref;
    }
    if (mediaType === "application/x-dtbncx+xml") {
      ncxPath = fullHref;
    }
  }

  // 3. Spine
  const spineEl = findFirstByLocalName(opfDoc, "spine");
  if (!ncxPath && spineEl) {
    const tocId = spineEl.getAttribute("toc");
    if (tocId && manifest.has(tocId)) {
      ncxPath = manifest.get(tocId)!.href;
    }
  }

  const spine: string[] = [];
  for (const ref of findAllByLocalName(opfDoc, "itemref")) {
    const idref = ref.getAttribute("idref") || "";
    const entry = manifest.get(idref);
    if (entry && entry.href) {
      spine.push(entry.href);
    }
  }

  if (spine.length === 0) {
    for (const k of Array.from(files.keys()).sort()) {
      if (/\.(xhtml|html|htm)$/i.test(k)) spine.push(k);
    }
  }

  // 4. TOC (EPUB 3 nav.xhtml preferred, fallback EPUB 2 toc.ncx)
  const toc: TocItem[] = [];
  if (navPath) {
    const navBytes = getFileBytes({ files, filesLower }, navPath);
    if (navBytes) {
      const navDir = dirOf(navPath);
      const navDoc = new DOMParser().parseFromString(decodeUtf8(navBytes), "text/html");
      const tocNav =
        navDoc.querySelector('nav[epub\\:type="toc"], nav[role="doc-toc"], nav#toc') ||
        navDoc.querySelector("nav");
      if (tocNav) {
        const walkList = (list: Element, depth: number) => {
          for (const li of Array.from(list.children)) {
            if (li.tagName.toLowerCase() !== "li") continue;
            const a = li.querySelector(":scope > a");
            if (a) {
              const rawHref = a.getAttribute("href") || "";
              const [pathPart, hashPart] = rawHref.split("#");
              const label = (a.textContent || "").replace(/\s+/g, " ").trim();
              if (label && pathPart) {
                toc.push({
                  label,
                  href: resolveZipPath(navDir, pathPart),
                  hash: hashPart || "",
                  depth,
                });
              }
            }
            const sub = li.querySelector(":scope > ol, :scope > ul");
            if (sub) walkList(sub, depth + 1);
          }
        };
        const rootOl = tocNav.querySelector("ol, ul");
        if (rootOl) walkList(rootOl, 0);
      }
    }
  }

  if (toc.length === 0 && ncxPath) {
    const ncxBytes = getFileBytes({ files, filesLower }, ncxPath);
    if (ncxBytes) {
      const ncxDir = dirOf(ncxPath);
      const ncxDoc = parseXml(decodeUtf8(ncxBytes));
      const navMap = findFirstByLocalName(ncxDoc, "navMap");
      if (navMap) {
        const walkNavPoints = (parent: Element, depth: number) => {
          for (const child of Array.from(parent.children)) {
            if (child.localName.toLowerCase() !== "navpoint") continue;
            const textEl = findFirstByLocalName(child, "text");
            const contentEl = findFirstByLocalName(child, "content");
            const label = textEl?.textContent?.replace(/\s+/g, " ").trim() || "";
            const rawSrc = contentEl?.getAttribute("src") || "";
            if (label && rawSrc) {
              const [pathPart, hashPart] = rawSrc.split("#");
              if (pathPart) {
                toc.push({
                  label,
                  href: resolveZipPath(ncxDir, pathPart),
                  hash: hashPart || "",
                  depth,
                });
              }
            }
            walkNavPoints(child, depth + 1);
          }
        };
        walkNavPoints(navMap, 0);
      }
    }
  }

  return { title, author, spine, toc, files, filesLower, mimeByPath };
}

function loadSavedPosition(filePath: string): SavedPosition {
  try {
    const raw = localStorage.getItem(POS_STORAGE_KEY);
    if (!raw) return { chapter: 0, ratio: 0 };
    const map = JSON.parse(raw) as Record<string, number | { c?: number; r?: number }>;
    const v = map[filePath];
    if (typeof v === "number" && v >= 0) {
      return { chapter: v, ratio: 0 };
    }
    if (v && typeof v === "object") {
      const c = typeof v.c === "number" && v.c >= 0 ? v.c : 0;
      const r = typeof v.r === "number" && v.r >= 0 && v.r <= 1 ? v.r : 0;
      return { chapter: c, ratio: r };
    }
    return { chapter: 0, ratio: 0 };
  } catch {
    return { chapter: 0, ratio: 0 };
  }
}

function savePosition(filePath: string, chapter: number, ratio: number): void {
  try {
    const raw = localStorage.getItem(POS_STORAGE_KEY);
    const map: Record<string, { c: number; r: number }> = raw
      ? (JSON.parse(raw) as Record<string, { c: number; r: number }>)
      : {};
    map[filePath] = { c: chapter, r: Math.max(0, Math.min(1, Math.round(ratio * 1000) / 1000)) };
    const keys = Object.keys(map);
    if (keys.length > 200) {
      delete map[keys[0]!];
    }
    localStorage.setItem(POS_STORAGE_KEY, JSON.stringify(map));
  } catch {}
}

function loadFontSize(): number {
  try {
    const v = Number(localStorage.getItem(FONT_STORAGE_KEY));
    if (v >= 13 && v <= 26) return v;
  } catch {}
  return 16;
}

function saveFontSize(px: number): void {
  try {
    localStorage.setItem(FONT_STORAGE_KEY, String(px));
  } catch {}
}

function loadReadingMode(): ReadingMode {
  try {
    const v = localStorage.getItem(MODE_STORAGE_KEY);
    if (v === "scroll" || v === "paginated") return v;
  } catch {}
  return "paginated";
}

function saveReadingMode(mode: ReadingMode): void {
  try {
    localStorage.setItem(MODE_STORAGE_KEY, mode);
  } catch {}
}

export async function renderEpubViewer(
  container: HTMLElement,
  rawUrl: string,
  filePath: string,
  sizeBytes: number,
  onOpenImage?: (src: string, alt: string) => void
): Promise<void> {
  if (sizeBytes > 80 * 1024 * 1024) {
    container.innerHTML = `<div class="binary-card"><strong>EPUB exceeds 80 MB browser preview limit</strong><a class="btn btn-primary" href="${escapeHtml(
      rawUrl
    )}?download=1">Download EPUB</a></div>`;
    return;
  }

  container.innerHTML = `<div class="loading-state">Downloading &amp; opening EPUB…</div>`;

  let epub: ParsedEpub;
  try {
    const res = await fetch(rawUrl);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = new Uint8Array(await res.arrayBuffer());
    epub = parseEpubArchive(buf);
  } catch (err) {
    container.innerHTML = `<div class="binary-card"><strong>Could not open EPUB</strong><span class="dir-meta">${escapeHtml(
      err instanceof Error ? err.message : String(err)
    )}</span><a class="btn btn-primary" href="${escapeHtml(rawUrl)}?download=1">Download EPUB</a></div>`;
    return;
  }

  const saved = loadSavedPosition(filePath);
  let currentIdx = Math.min(saved.chapter, Math.max(0, epub.spine.length - 1));
  let currentPage = 0;
  let totalPages = 1;
  let currentStride = 0;
  let fontSize = loadFontSize();
  let readingMode: ReadingMode = loadReadingMode();
  let tocOpen = false;
  let focusMode = false;
  let activeBlobUrls: string[] = [];
  let activeResizeObserver: ResizeObserver | null = null;
  let pageTurnHandler: { prev: () => void; next: () => void } | null = null;

  const revokeBlobs = () => {
    for (const u of activeBlobUrls) URL.revokeObjectURL(u);
    activeBlobUrls = [];
  };

  const cleanupChapterObservers = () => {
    if (activeResizeObserver) {
      activeResizeObserver.disconnect();
      activeResizeObserver = null;
    }
  };

  const setFocusBodyLock = (locked: boolean) => {
    document.body.classList.toggle("epub-focus-active", locked);
  };

  // Cleanup blob URLs, listeners, and body lock when container is replaced
  const observer = new MutationObserver(() => {
    if (!document.body.contains(container)) {
      revokeBlobs();
      cleanupChapterObservers();
      setFocusBodyLock(false);
      document.removeEventListener("keydown", onKeyDown);
      observer.disconnect();
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });

  const findSpineIndex = (targetPath: string): number => {
    const low = targetPath.toLowerCase();
    return epub.spine.findIndex((p) => p.toLowerCase() === low);
  };

  const getCurrentRatio = (): number => {
    if (readingMode !== "paginated" || totalPages <= 1) return 0;
    return currentPage / (totalPages - 1);
  };

  const renderChapter = (
    idx: number,
    opts?: { hash?: string; startAt?: "first" | "last" | "ratio"; ratio?: number }
  ) => {
    currentIdx = Math.max(0, Math.min(epub.spine.length - 1, idx));
    cleanupChapterObservers();
    revokeBlobs();

    const chapPath = epub.spine[currentIdx]!;
    const chapDir = dirOf(chapPath);
    const bytes = getFileBytes(epub, chapPath);
    let bodyHtml = "<p><em>Empty chapter.</em></p>";

    if (bytes) {
      const rawHtml = decodeUtf8(bytes);
      const parsed = new DOMParser().parseFromString(rawHtml, "text/html");
      const body = parsed.body || parsed.documentElement;

      // Remove embedded stylesheets/scripts so book cleanly follows Kista Dark/Light theme
      body.querySelectorAll("script, style, link[rel='stylesheet']").forEach((el) => el.remove());

      // Rewrite <img src> to Blob URLs
      body.querySelectorAll("img").forEach((img) => {
        const src = img.getAttribute("src") || "";
        if (!src || /^https?:|^data:|^blob:/i.test(src)) return;
        const resolved = resolveZipPath(chapDir, src);
        const imgBytes = getFileBytes(epub, resolved);
        if (imgBytes) {
          const mime = epub.mimeByPath.get(resolved.toLowerCase()) || guessMime(resolved);
          const url = URL.createObjectURL(new Blob([imgBytes as BlobPart], { type: mime }));
          activeBlobUrls.push(url);
          img.setAttribute("src", url);
          if (readingMode === "scroll") {
            img.setAttribute("loading", "lazy");
          }
        }
      });

      // Convert SVG-wrapped cover images (very common in Calibre EPUBs) into clean <img>
      body.querySelectorAll("svg").forEach((svg) => {
        const svgImg = svg.querySelector("image");
        if (!svgImg) return;
        const href = svgImg.getAttribute("xlink:href") || svgImg.getAttribute("href") || "";
        if (!href) return;
        const resolved = resolveZipPath(chapDir, href);
        const imgBytes = getFileBytes(epub, resolved);
        if (imgBytes) {
          const mime = epub.mimeByPath.get(resolved.toLowerCase()) || guessMime(resolved);
          const url = URL.createObjectURL(new Blob([imgBytes as BlobPart], { type: mime }));
          activeBlobUrls.push(url);
          const replacement = parsed.createElement("img");
          replacement.setAttribute("src", url);
          replacement.setAttribute("alt", epub.title);
          replacement.className = "epub-cover-img";
          svg.replaceWith(replacement);
        }
      });

      // Tag internal links so clicks navigate chapters smoothly
      body.querySelectorAll<HTMLAnchorElement>("a[href]").forEach((a) => {
        const href = a.getAttribute("href") || "";
        if (!href || /^https?:|^mailto:/i.test(href)) {
          if (/^https?:/i.test(href)) {
            a.setAttribute("target", "_blank");
            a.setAttribute("rel", "noopener noreferrer");
          }
          return;
        }
        const [pathPart, hashPart] = href.split("#");
        const resolved = pathPart ? resolveZipPath(chapDir, pathPart) : chapPath;
        a.setAttribute("data-epub-href", resolved);
        if (hashPart) a.setAttribute("data-epub-hash", hashPart);
        a.setAttribute("href", "#");
      });

      bodyHtml = DOMPurify.sanitize(body.innerHTML, {
        USE_PROFILES: { html: true },
        ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto|blob|data):|#)/i,
        ADD_ATTR: ["data-epub-href", "data-epub-hash", "target", "rel", "loading"],
      });
    }

    const tocHtml = epub.toc.length
      ? epub.toc
          .map((t) => {
            const active = t.href.toLowerCase() === chapPath.toLowerCase();
            return `<button type="button" class="epub-toc-item ${active ? "active" : ""}" style="padding-left:${
              10 + Math.min(t.depth, 3) * 14
            }px" data-toc-href="${escapeHtml(t.href)}" data-toc-hash="${escapeHtml(t.hash)}">${escapeHtml(
              t.label
            )}</button>`;
          })
          .join("")
      : epub.spine
          .map(
            (_p, i) =>
              `<button type="button" class="epub-toc-item ${i === currentIdx ? "active" : ""}" data-toc-idx="${i}">Section ${
                i + 1
              }</button>`
          )
          .join("");

    const isPaginated = readingMode === "paginated";
    setFocusBodyLock(focusMode);

    const readerInnerHtml = isPaginated
      ? `
        <div class="epub-page-stage" id="epub-page-stage">
          <div class="epub-page-frame" id="epub-page-frame">
            <button type="button" class="epub-edge-nav epub-edge-prev" id="epub-edge-prev" aria-label="Previous page" title="Previous page (←)">‹</button>
            <div class="epub-page-viewport" id="epub-page-viewport">
              <article class="md-prose epub-prose epub-paginated" id="epub-prose" style="font-size:${fontSize}px">${bodyHtml}</article>
            </div>
            <button type="button" class="epub-edge-nav epub-edge-next" id="epub-edge-next" aria-label="Next page" title="Next page (→)">›</button>
          </div>
          <div class="epub-page-footer">
            <button type="button" class="btn" id="epub-page-prev">← Prev</button>
            <div class="epub-page-status">
              <span class="epub-page-counter" id="epub-page-counter">Page 1 / 1 · Ch. ${currentIdx + 1} / ${
                epub.spine.length
              }</span>
              <div class="epub-progress-bar"><div class="epub-progress-fill" id="epub-progress-fill"></div></div>
            </div>
            <button type="button" class="btn" id="epub-page-next">Next →</button>
          </div>
        </div>
      `
      : `
        <div class="epub-reader-col">
          <div class="epub-nav-bar">
            <button type="button" class="btn" data-epub-prev="1" ${currentIdx <= 0 ? "disabled" : ""}>← Previous</button>
            <span class="dir-meta">Chapter ${currentIdx + 1} / ${epub.spine.length}</span>
            <button type="button" class="btn" data-epub-next="1" ${
              currentIdx >= epub.spine.length - 1 ? "disabled" : ""
            }>Next →</button>
          </div>
          <article class="md-prose epub-prose" id="epub-prose" style="font-size:${fontSize}px">${bodyHtml}</article>
          <div class="epub-nav-bar">
            <button type="button" class="btn" data-epub-prev="1" ${currentIdx <= 0 ? "disabled" : ""}>← Previous</button>
            <span class="dir-meta">Chapter ${currentIdx + 1} / ${epub.spine.length}</span>
            <button type="button" class="btn" data-epub-next="1" ${
              currentIdx >= epub.spine.length - 1 ? "disabled" : ""
            }>Next →</button>
          </div>
        </div>
      `;

    container.innerHTML = `
      <div class="epub-shell ${focusMode ? "epub-focus-mode" : ""} ${isPaginated ? "is-paginated" : "is-scroll"}">
        <div class="epub-bar">
          <div class="epub-book-meta">
            <button type="button" class="btn ${tocOpen ? "btn-active" : ""}" id="epub-btn-toc">Contents</button>
            <div class="epub-book-titles">
              <strong>${escapeHtml(epub.title)}</strong>
              ${epub.author ? `<span>${escapeHtml(epub.author)}</span>` : ""}
            </div>
          </div>
          <div class="epub-controls">
            <div class="segmented epub-mode-seg" role="group" aria-label="Reading mode">
              <button type="button" class="seg-btn ${isPaginated ? "active" : ""}" id="epub-mode-pages" title="Kindle-style page by page">Pages</button>
              <button type="button" class="seg-btn ${!isPaginated ? "active" : ""}" id="epub-mode-scroll" title="Continuous vertical scroll">Scroll</button>
            </div>
            <button type="button" class="btn" id="epub-font-dec" title="Smaller text">A−</button>
            <button type="button" class="btn" id="epub-font-inc" title="Larger text">A+</button>
            <button type="button" class="btn ${focusMode ? "btn-active" : ""}" id="epub-btn-focus" title="${
              focusMode ? "Exit reading focus (Esc)" : "Fullscreen reading mode"
            }">${focusMode ? "✕" : "⛶"}</button>
          </div>
        </div>

        <div class="epub-body-layout ${tocOpen ? "toc-open" : ""}">
          <aside class="epub-toc-panel ${tocOpen ? "" : "hidden"}" id="epub-toc-panel">
            <div class="epub-toc-head">
              <span>Table of Contents</span>
              <button type="button" class="icon-btn" id="epub-toc-close" style="width:24px;height:24px">✕</button>
            </div>
            <div class="epub-toc-list">${tocHtml}</div>
          </aside>

          ${readerInnerHtml}
        </div>
      </div>
    `;

    // Bind TOC & mode & focus controls
    document.getElementById("epub-btn-toc")?.addEventListener("click", () => {
      const ratio = getCurrentRatio();
      tocOpen = !tocOpen;
      renderChapter(currentIdx, { startAt: "ratio", ratio });
    });
    document.getElementById("epub-toc-close")?.addEventListener("click", () => {
      const ratio = getCurrentRatio();
      tocOpen = false;
      renderChapter(currentIdx, { startAt: "ratio", ratio });
    });
    document.getElementById("epub-mode-pages")?.addEventListener("click", () => {
      if (readingMode === "paginated") return;
      readingMode = "paginated";
      saveReadingMode(readingMode);
      renderChapter(currentIdx, { startAt: "first" });
    });
    document.getElementById("epub-mode-scroll")?.addEventListener("click", () => {
      if (readingMode === "scroll") return;
      readingMode = "scroll";
      saveReadingMode(readingMode);
      renderChapter(currentIdx);
    });
    document.getElementById("epub-btn-focus")?.addEventListener("click", () => {
      const ratio = getCurrentRatio();
      focusMode = !focusMode;
      renderChapter(currentIdx, { startAt: "ratio", ratio });
    });

    container.querySelectorAll<HTMLButtonElement>(".epub-toc-item").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idxAttr = btn.dataset.tocIdx;
        if (idxAttr !== undefined) {
          if (window.innerWidth < 900 || focusMode) tocOpen = false;
          renderChapter(Number(idxAttr), { startAt: "first" });
          return;
        }
        const href = btn.dataset.tocHref || "";
        const hash = btn.dataset.tocHash || "";
        const targetIdx = findSpineIndex(href);
        if (targetIdx >= 0) {
          if (window.innerWidth < 900 || focusMode) tocOpen = false;
          renderChapter(targetIdx, { hash, startAt: "first" });
        }
      });
    });

    const prose = document.getElementById("epub-prose") as HTMLElement | null;
    prose?.querySelectorAll<HTMLAnchorElement>("a[data-epub-href]").forEach((a) => {
      a.addEventListener("click", (ev) => {
        ev.preventDefault();
        const href = a.dataset.epubHref || "";
        const hash = a.dataset.epubHash || "";
        const targetIdx = findSpineIndex(href);
        if (targetIdx >= 0) renderChapter(targetIdx, { hash, startAt: "first" });
      });
    });

    if (onOpenImage && prose) {
      prose.querySelectorAll<HTMLImageElement>("img").forEach((img) => {
        img.addEventListener("click", (ev) => {
          ev.stopPropagation();
          onOpenImage(img.src, img.alt || epub.title);
        });
      });
    }

    if (!isPaginated) {
      // --- Scroll mode ---
      savePosition(filePath, currentIdx, 0);
      pageTurnHandler = {
        prev: () => {
          if (currentIdx > 0) renderChapter(currentIdx - 1);
        },
        next: () => {
          if (currentIdx < epub.spine.length - 1) renderChapter(currentIdx + 1);
        },
      };

      document.getElementById("epub-font-dec")?.addEventListener("click", () => {
        fontSize = Math.max(13, fontSize - 1);
        saveFontSize(fontSize);
        if (prose) prose.style.fontSize = `${fontSize}px`;
      });
      document.getElementById("epub-font-inc")?.addEventListener("click", () => {
        fontSize = Math.min(26, fontSize + 1);
        saveFontSize(fontSize);
        if (prose) prose.style.fontSize = `${fontSize}px`;
      });

      container.querySelectorAll<HTMLButtonElement>("[data-epub-prev]").forEach((b) =>
        b.addEventListener("click", () => {
          if (currentIdx > 0) renderChapter(currentIdx - 1);
        })
      );
      container.querySelectorAll<HTMLButtonElement>("[data-epub-next]").forEach((b) =>
        b.addEventListener("click", () => {
          if (currentIdx < epub.spine.length - 1) renderChapter(currentIdx + 1);
        })
      );

      if (opts?.hash) {
        const targetEl = document.getElementById(opts.hash);
        if (targetEl) {
          targetEl.scrollIntoView({ behavior: "smooth" });
          return;
        }
      }
      window.scrollTo({ top: 0, behavior: "instant" as ScrollBehavior });
      return;
    }

    // --- Kindle-style Paginated mode (CSS multi-column) ---
    const viewport = document.getElementById("epub-page-viewport") as HTMLElement;
    const prevBtn = document.getElementById("epub-page-prev") as HTMLButtonElement;
    const nextBtn = document.getElementById("epub-page-next") as HTMLButtonElement;
    const edgePrevBtn = document.getElementById("epub-edge-prev") as HTMLButtonElement;
    const edgeNextBtn = document.getElementById("epub-edge-next") as HTMLButtonElement;
    const counterEl = document.getElementById("epub-page-counter") as HTMLElement;
    const progressFill = document.getElementById("epub-progress-fill") as HTMLElement;

    const updatePageDisplay = (animate: boolean) => {
      if (!prose) return;
      currentPage = Math.max(0, Math.min(totalPages - 1, currentPage));
      prose.style.transition = animate ? "transform 0.22s cubic-bezier(0.22, 1, 0.36, 1)" : "none";
      prose.style.transform = `translateX(${-currentPage * currentStride}px)`;

      const atBookStart = currentIdx === 0 && currentPage === 0;
      const atBookEnd = currentIdx >= epub.spine.length - 1 && currentPage >= totalPages - 1;
      prevBtn.disabled = atBookStart;
      nextBtn.disabled = atBookEnd;
      edgePrevBtn.disabled = atBookStart;
      edgeNextBtn.disabled = atBookEnd;

      counterEl.textContent = `Page ${currentPage + 1} / ${totalPages} · Ch. ${currentIdx + 1} / ${epub.spine.length}`;

      const chapFrac = totalPages > 0 ? (currentPage + 1) / totalPages : 1;
      const bookPct = Math.min(100, Math.max(1, ((currentIdx + chapFrac) / Math.max(1, epub.spine.length)) * 100));
      progressFill.style.width = `${bookPct.toFixed(1)}%`;

      savePosition(filePath, currentIdx, totalPages > 1 ? currentPage / (totalPages - 1) : 0);
    };

    const measureLayout = (mode: "preserve" | "first" | "last" | "ratio" | "hash", targetRatio = 0, hash?: string) => {
      if (!prose || !viewport) return;
      const vw = Math.floor(viewport.clientWidth);
      const vh = Math.floor(viewport.clientHeight);
      if (vw <= 40 || vh <= 40) return;

      const prevRatio = totalPages > 1 ? currentPage / (totalPages - 1) : 0;

      // Apply exact pixel column geometry so page stride is 100% deterministic
      prose.style.setProperty("--epub-page-h", `${vh}px`);
      prose.style.width = `${vw}px`;
      prose.style.columnWidth = `${vw}px`;
      prose.style.columnGap = `${PAGE_GAP}px`;
      currentStride = vw + PAGE_GAP;

      // Temporarily reset transform to measure unshifted scrollWidth & anchor offsets cleanly
      prose.style.transition = "none";
      prose.style.transform = "translateX(0px)";
      const sw = prose.scrollWidth;
      totalPages = Math.max(1, Math.round((sw + PAGE_GAP) / currentStride));

      if (mode === "hash" && hash) {
        const anchorEl = document.getElementById(hash);
        if (anchorEl) {
          const proseRect = prose.getBoundingClientRect();
          const anchorRect = anchorEl.getBoundingClientRect();
          const relLeft = Math.max(0, anchorRect.left - proseRect.left);
          currentPage = Math.max(0, Math.min(totalPages - 1, Math.floor(relLeft / currentStride)));
        } else {
          currentPage = 0;
        }
      } else if (mode === "last") {
        currentPage = totalPages - 1;
      } else if (mode === "ratio") {
        currentPage = Math.round(Math.max(0, Math.min(1, targetRatio)) * (totalPages - 1));
      } else if (mode === "preserve") {
        currentPage = Math.round(prevRatio * (totalPages - 1));
      } else {
        currentPage = 0;
      }

      updatePageDisplay(false);
    };

    const goPrevPage = () => {
      if (currentPage > 0) {
        currentPage -= 1;
        updatePageDisplay(true);
      } else if (currentIdx > 0) {
        renderChapter(currentIdx - 1, { startAt: "last" });
      }
    };

    const goNextPage = () => {
      if (currentPage < totalPages - 1) {
        currentPage += 1;
        updatePageDisplay(true);
      } else if (currentIdx < epub.spine.length - 1) {
        renderChapter(currentIdx + 1, { startAt: "first" });
      }
    };

    pageTurnHandler = { prev: goPrevPage, next: goNextPage };

    prevBtn.addEventListener("click", goPrevPage);
    nextBtn.addEventListener("click", goNextPage);
    edgePrevBtn.addEventListener("click", goPrevPage);
    edgeNextBtn.addEventListener("click", goNextPage);

    document.getElementById("epub-font-dec")?.addEventListener("click", () => {
      fontSize = Math.max(13, fontSize - 1);
      saveFontSize(fontSize);
      if (prose) prose.style.fontSize = `${fontSize}px`;
      measureLayout("preserve");
    });
    document.getElementById("epub-font-inc")?.addEventListener("click", () => {
      fontSize = Math.min(26, fontSize + 1);
      saveFontSize(fontSize);
      if (prose) prose.style.fontSize = `${fontSize}px`;
      measureLayout("preserve");
    });

    // Touch swipe left/right to flip pages smoothly
    let touchStartX = 0;
    let touchStartY = 0;
    let touchHandledSwipe = false;

    viewport.addEventListener(
      "touchstart",
      (ev) => {
        if (ev.touches.length !== 1) return;
        touchStartX = ev.touches[0]!.clientX;
        touchStartY = ev.touches[0]!.clientY;
        touchHandledSwipe = false;
      },
      { passive: true }
    );

    viewport.addEventListener(
      "touchend",
      (ev) => {
        if (ev.changedTouches.length !== 1) return;
        const dx = ev.changedTouches[0]!.clientX - touchStartX;
        const dy = ev.changedTouches[0]!.clientY - touchStartY;
        if (Math.abs(dx) > 42 && Math.abs(dx) > Math.abs(dy) * 1.2) {
          touchHandledSwipe = true;
          if (dx < 0) goNextPage();
          else goPrevPage();
        }
      },
      { passive: true }
    );

    // Kindle-style tap zones on left/right 28% edges of the page
    viewport.addEventListener("click", (ev) => {
      if (touchHandledSwipe) {
        touchHandledSwipe = false;
        return;
      }
      const target = ev.target as HTMLElement | null;
      if (target?.closest("a, button, img, input, summary")) return;
      const sel = window.getSelection();
      if (sel && sel.toString().trim().length > 0) return;

      const rect = viewport.getBoundingClientRect();
      const relX = (ev.clientX - rect.left) / Math.max(1, rect.width);
      if (relX < 0.28) goPrevPage();
      else if (relX > 0.72) goNextPage();
    });

    // Initial pagination measurement on next frame so layout dimensions are settled
    const initialMode = opts?.hash
      ? "hash"
      : opts?.startAt === "last"
        ? "last"
        : opts?.startAt === "ratio"
          ? "ratio"
          : "first";

    requestAnimationFrame(() => {
      measureLayout(initialMode, opts?.ratio ?? 0, opts?.hash);
    });

    // Re-measure if images finish decoding and change page count
    prose?.querySelectorAll("img").forEach((img) => {
      if (!img.complete) {
        img.addEventListener("load", () => measureLayout("preserve"), { once: true });
      }
    });

    // Re-measure on viewport resize / phone rotation
    let lastW = viewport.clientWidth;
    let lastH = viewport.clientHeight;
    activeResizeObserver = new ResizeObserver(() => {
      const nw = viewport.clientWidth;
      const nh = viewport.clientHeight;
      if (Math.abs(nw - lastW) < 4 && Math.abs(nh - lastH) < 4) return;
      lastW = nw;
      lastH = nh;
      measureLayout("preserve");
    });
    activeResizeObserver.observe(viewport);
  };

  const onKeyDown = (ev: KeyboardEvent) => {
    const tag = (document.activeElement?.tagName || "").toLowerCase();
    if (tag === "input" || tag === "textarea" || tag === "select") return;
    if (ev.key === "Escape" && focusMode) {
      ev.preventDefault();
      const ratio = getCurrentRatio();
      focusMode = false;
      renderChapter(currentIdx, { startAt: "ratio", ratio });
      return;
    }
    if (!pageTurnHandler) return;
    if (ev.key === "ArrowLeft" || ev.key === "PageUp") {
      ev.preventDefault();
      pageTurnHandler.prev();
    } else if (ev.key === "ArrowRight" || ev.key === "PageDown") {
      ev.preventDefault();
      pageTurnHandler.next();
    } else if (ev.key === " " && readingMode === "paginated") {
      ev.preventDefault();
      if (ev.shiftKey) pageTurnHandler.prev();
      else pageTurnHandler.next();
    }
  };
  document.addEventListener("keydown", onKeyDown);

  renderChapter(currentIdx, { startAt: "ratio", ratio: saved.ratio });
}

// Expose global entrypoint for lazy script loader
(window as unknown as { KistaEpub?: { render: typeof renderEpubViewer } }).KistaEpub = {
  render: renderEpubViewer,
};
