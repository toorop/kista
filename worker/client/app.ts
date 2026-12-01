import DOMPurify from "dompurify";
import { marked } from "marked";

interface ConfigData {
  siteTitle: string;
  trashPrefix: string;
  maxZipBytes: number;
  maxZipFiles: number;
  userEmail: string | null;
  stats: {
    totalFiles: number;
    totalDirs: number;
    totalBytes: number;
    indexedDocs: number;
  } | null;
  indexGeneratedAt: string | null;
}

interface DirectoryEntry {
  name: string;
  path: string;
  type: "folder" | "file";
  size?: number;
  uploaded?: string;
  ext?: string;
  category?: string;
}

interface SnippetPart {
  text: string;
  highlight: boolean;
}

interface SearchHit {
  path: string;
  name: string;
  dir: string;
  size: number;
  mtime: number;
  ext: string;
  category: string;
  score: number;
  title?: string;
  tags?: string[];
  matchedIn: string[];
  snippet?: SnippetPart[];
  inTrash?: boolean;
}

interface SearchResponse {
  query: string;
  total: number;
  returned: number;
  tookMs: number;
  indexed: boolean;
  indexGeneratedAt?: string;
  hits: SearchHit[];
}

interface PinItem {
  path: string;
  type: "folder" | "file";
  name: string;
  addedAt: number;
}

interface RecentItem {
  path: string;
  name: string;
  category: string;
  viewedAt: number;
}

// --- Storage helpers (localStorage, 100% read-only server) ---
const PINS_KEY = "kista:pins:v1";
const RECENT_KEY = "kista:recent:v1";
const THEME_KEY = "kista:theme";
const SIDEBAR_KEY = "kista:sidebar-collapsed";

function loadPins(): PinItem[] {
  try {
    const raw = localStorage.getItem(PINS_KEY);
    return raw ? (JSON.parse(raw) as PinItem[]) : [];
  } catch {
    return [];
  }
}

function savePins(pins: PinItem[]): void {
  try {
    localStorage.setItem(PINS_KEY, JSON.stringify(pins));
  } catch {}
}

function isPinned(path: string): boolean {
  return loadPins().some((p) => p.path === path);
}

function togglePin(path: string, type: "folder" | "file"): boolean {
  const pins = loadPins();
  const idx = pins.findIndex((p) => p.path === path);
  if (idx >= 0) {
    pins.splice(idx, 1);
    savePins(pins);
    showToast("Removed from pinned");
    return false;
  }
  const name = path.split("/").pop() || path;
  pins.unshift({ path, type, name, addedAt: Date.now() });
  savePins(pins.slice(0, 50));
  showToast("Pinned for quick access");
  return true;
}

function loadRecent(): RecentItem[] {
  try {
    const raw = localStorage.getItem(RECENT_KEY);
    return raw ? (JSON.parse(raw) as RecentItem[]) : [];
  } catch {
    return [];
  }
}

function recordRecent(path: string, category: string): void {
  try {
    const name = path.split("/").pop() || path;
    const list = loadRecent().filter((r) => r.path !== path);
    list.unshift({ path, name, category, viewedAt: Date.now() });
    localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, 20)));
  } catch {}
}

// --- State ---
const state = {
  config: null as ConfigData | null,
  view: "browse" as "browse" | "file" | "pins",
  currentPath: "",
  currentFolder: "",
  entries: [] as DirectoryEntry[],
  siblingEntries: [] as DirectoryEntry[],
  sortBy: "name" as "name" | "size" | "date",
  sortDir: "asc" as "asc" | "desc",
  localFilter: "",
  mdRawMode: false,
  csvRawMode: false,
  codeWrap: false,
  sidebarCollapsed: localStorage.getItem(SIDEBAR_KEY) === "1",
  // Search modal state
  searchOpen: false,
  searchMode: "all" as "all" | "files" | "text" | "tags",
  searchType: "all",
  searchInFolder: false,
  searchTrash: false,
  searchRegex: false,
  searchHits: [] as SearchHit[],
  searchSelectedIdx: 0,
  cachedTags: null as Array<{ tag: string; count: number }> | null,
};

// --- DOM refs ---
const mainArea = document.getElementById("main-area") as HTMLElement;
const breadcrumbsEl = document.getElementById("breadcrumbs") as HTMLElement;
const brandLink = document.getElementById("brand-link") as HTMLAnchorElement;
const btnOpenSearch = document.getElementById("btn-open-search") as HTMLButtonElement;
const btnPins = document.getElementById("btn-pins") as HTMLButtonElement;
const btnTrash = document.getElementById("btn-trash") as HTMLButtonElement;
const btnTheme = document.getElementById("btn-theme") as HTMLButtonElement;
const mobileNav = document.getElementById("mobile-nav") as HTMLElement;

const searchModal = document.getElementById("search-modal") as HTMLElement;
const searchInput = document.getElementById("search-input") as HTMLInputElement;
const btnCloseSearch = document.getElementById("btn-close-search") as HTMLButtonElement;
const searchModeGroup = document.getElementById("search-mode-group") as HTMLElement;
const searchTypeSelect = document.getElementById("search-type-select") as HTMLSelectElement;
const searchScopeWrap = document.getElementById("search-scope-wrap") as HTMLElement;
const searchScopeCheck = document.getElementById("search-scope-check") as HTMLInputElement;
const searchScopeLabel = document.getElementById("search-scope-label") as HTMLElement;
const searchTrashCheck = document.getElementById("search-trash-check") as HTMLInputElement;
const searchRegexCheck = document.getElementById("search-regex-check") as HTMLInputElement;
const searchMetaEl = document.getElementById("search-meta") as HTMLElement;
const searchResultsEl = document.getElementById("search-results") as HTMLElement;

const lightbox = document.getElementById("lightbox") as HTMLElement;
const lightboxImg = document.getElementById("lightbox-img") as HTMLImageElement;
const lightboxCaption = document.getElementById("lightbox-caption") as HTMLElement;
const lightboxClose = document.getElementById("lightbox-close") as HTMLButtonElement;
const toastEl = document.getElementById("toast") as HTMLElement;

let toastTimer: number | undefined;
function showToast(msg: string, ms = 2400): void {
  toastEl.textContent = msg;
  toastEl.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toastEl.classList.add("hidden"), ms);
}

// --- API helper with Cloudflare Access session expiry detection ---
async function apiFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, redirect: "manual" });
  if (res.type === "opaqueredirect" || res.status === 401 || res.status === 302) {
    showToast("Session expired — redirecting to sign in…", 4000);
    window.location.reload();
    throw new Error("Session expired");
  }
  const ct = res.headers.get("content-type") || "";
  if (!res.ok) {
    if (ct.includes("application/json")) {
      const body = (await res.json()) as { error?: string };
      throw new Error(body.error || `HTTP ${res.status}`);
    }
    throw new Error(`HTTP ${res.status}`);
  }
  if (!ct.includes("application/json")) {
    // Cloudflare Access login HTML intercepted an API call
    window.location.reload();
    throw new Error("Authentication required");
  }
  return (await res.json()) as T;
}

// --- Formatting & Path Helpers ---
function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function encodePathSegments(path: string): string {
  return path
    .split("/")
    .map((s) => encodeURIComponent(s))
    .join("/");
}

function rawUrl(path: string, download = false): string {
  return `/raw/${encodePathSegments(path)}${download ? "?download=1" : ""}`;
}

function formatBytes(bytes?: number): string {
  if (bytes === undefined || bytes === null) return "—";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

function formatDate(isoOrUnix?: string | number): string {
  if (!isoOrUnix) return "—";
  const d = typeof isoOrUnix === "number" ? new Date(isoOrUnix * 1000) : new Date(isoOrUnix);
  if (Number.isNaN(d.getTime())) return "—";
  const now = new Date();
  const sameYear = d.getFullYear() === now.getFullYear();
  return d.toLocaleDateString(undefined, {
    day: "2-digit",
    month: "short",
    ...(sameYear ? {} : { year: "numeric" }),
  });
}

function getExt(path: string): string {
  const name = path.split("/").pop() || path;
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(i + 1).toLowerCase() : "";
}

function getCategory(path: string): string {
  const ext = getExt(path);
  if (ext === "md" || ext === "markdown") return "md";
  if (ext === "epub") return "epub";
  if (ext === "csv" || ext === "tsv") return "csv";
  if (ext === "zip") return "zip";
  if (["png", "jpg", "jpeg", "webp", "gif", "svg", "avif", "bmp", "ico"].includes(ext)) return "image";
  if (ext === "pdf") return "pdf";
  if (["mp3", "wav", "ogg", "m4a", "flac", "aac"].includes(ext)) return "audio";
  if (["mp4", "webm", "mov"].includes(ext)) return "video";
  if (
    [
      "txt", "json", "yaml", "yml", "toml", "ini", "cfg", "conf", "sh", "bash", "zsh",
      "py", "js", "mjs", "ts", "jsx", "tsx", "html", "htm", "css", "scss", "sql",
      "xml", "opf", "org", "rst", "tex", "go", "rs", "c", "cpp", "h",
      "java", "rb", "php", "lua", "log", "asc", "env", "gitignore",
    ].includes(ext)
  ) {
    return "code";
  }
  return "other";
}

function getParentFolder(path: string): string {
  const clean = path.replace(/\/+$/, "");
  const idx = clean.lastIndexOf("/");
  return idx === -1 ? "" : clean.slice(0, idx);
}

function isInTrash(path: string): boolean {
  const tp = state.config?.trashPrefix || "_trash";
  return path === tp || path.startsWith(`${tp}/`);
}

function iconForEntry(type: "folder" | "file", category?: string): string {
  if (type === "folder") {
    return `<svg class="file-icon is-folder" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/></svg>`;
  }
  if (category === "md") {
    return `<svg class="file-icon is-md" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6"/><path d="M8 13h8M8 17h5"/></svg>`;
  }
  if (category === "image") {
    return `<svg class="file-icon is-image" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="m21 16-5-5-6 6-3-3-4 4"/></svg>`;
  }
  return `<svg class="file-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6"/></svg>`;
}

const STAR_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3 6.4 20.2l1.1-6.2L3 9.6l6.2-.9Z"/></svg>`;
const STAR_FILLED_SVG = `<svg viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.5"><path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3 6.4 20.2l1.1-6.2L3 9.6l6.2-.9Z"/></svg>`;
const DOWNLOAD_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 3v12m0 0-4-4m4 4 4-4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/></svg>`;

// --- Navigation / URL Sync ---
function navigateTo(view: "browse" | "file" | "pins", path = "", push = true): void {
  state.view = view;
  state.currentPath = path.replace(/^\/+|\/+$/g, "");
  state.mdRawMode = false;
  state.csvRawMode = false;

  const params = new URLSearchParams();
  if (view === "pins") {
    params.set("v", "pins");
  } else if (view === "file" && state.currentPath) {
    params.set("f", state.currentPath);
  } else if (state.currentPath) {
    params.set("p", state.currentPath);
  }

  const nextUrl = params.toString() ? `/?${params.toString()}` : "/";
  if (push) {
    history.pushState({ view, path: state.currentPath }, "", nextUrl);
  }
  updateNavActiveStates();
  renderCurrentView();
}

function readRouteFromUrl(): void {
  const params = new URLSearchParams(window.location.search);
  const f = params.get("f");
  const p = params.get("p");
  const v = params.get("v");
  if (v === "pins") {
    navigateTo("pins", "", false);
  } else if (f) {
    navigateTo("file", f, false);
  } else {
    navigateTo("browse", p || "", false);
  }
}

function updateNavActiveStates(): void {
  const trashActive = state.view !== "pins" && isInTrash(state.currentPath);
  btnPins.classList.toggle("active", state.view === "pins");
  btnTrash.classList.toggle("active", trashActive);

  mobileNav.querySelectorAll<HTMLButtonElement>(".mobile-nav-btn").forEach((btn) => {
    const target = btn.dataset.nav;
    const isActive =
      (target === "pins" && state.view === "pins") ||
      (target === "trash" && trashActive) ||
      (target === "browse" && state.view !== "pins" && !trashActive && !state.searchOpen) ||
      (target === "search" && state.searchOpen);
    btn.classList.toggle("active", isActive);
  });
}

function renderBreadcrumbs(): void {
  if (state.view === "pins") {
    breadcrumbsEl.innerHTML = `<span class="crumb-sep">/</span><span class="crumb-current">Pinned &amp; Recent</span>`;
    return;
  }

  const path = state.currentPath;
  if (!path) {
    breadcrumbsEl.innerHTML = "";
    return;
  }

  const parts = path.split("/");
  const html: string[] = [];
  let acc = "";
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    acc = acc ? `${acc}/${part}` : part;
    html.push(`<span class="crumb-sep">/</span>`);
    const isLast = i === parts.length - 1;
    const display = i === 0 && part === state.config?.trashPrefix ? "Trash" : part;
    if (isLast) {
      html.push(`<span class="crumb-current" title="${escapeHtml(acc)}">${escapeHtml(display)}</span>`);
    } else {
      html.push(
        `<a href="/?p=${encodeURIComponent(acc)}" class="crumb-link" data-crumb="${escapeHtml(acc)}" title="${escapeHtml(acc)}">${escapeHtml(display)}</a>`
      );
    }
  }
  breadcrumbsEl.innerHTML = html.join("");
  breadcrumbsEl.scrollLeft = breadcrumbsEl.scrollWidth;
}

// --- Render Dispatcher ---
async function renderCurrentView(): Promise<void> {
  renderBreadcrumbs();
  if (state.view === "pins") {
    await renderPinsView();
  } else if (state.view === "file") {
    await renderFileView(state.currentPath);
  } else {
    await renderBrowseView(state.currentPath);
  }
}

// --- Directory Browse View ---
async function renderBrowseView(prefix: string): Promise<void> {
  state.currentFolder = prefix;
  state.localFilter = "";
  mainArea.innerHTML = `<div class="loading-state">Loading folder…</div>`;

  try {
    const data = await apiFetch<{ prefix: string; entries: DirectoryEntry[] }>(
      `/api/list?prefix=${encodeURIComponent(prefix)}`
    );
    state.entries = data.entries;
    paintDirectoryView();
  } catch (err) {
    mainArea.innerHTML = `<div class="empty-state"><strong>Failed to load folder</strong>${escapeHtml(
      err instanceof Error ? err.message : String(err)
    )}</div>`;
  }
}

function getSortedEntries(): DirectoryEntry[] {
  const filter = state.localFilter.trim().toLowerCase();
  const filtered = filter
    ? state.entries.filter((e) => e.name.toLowerCase().includes(filter))
    : [...state.entries];

  const folders = filtered.filter((e) => e.type === "folder");
  const files = filtered.filter((e) => e.type === "file");

  const dir = state.sortDir === "asc" ? 1 : -1;
  folders.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true }) * dir);
  files.sort((a, b) => {
    if (state.sortBy === "size") return ((a.size ?? 0) - (b.size ?? 0)) * dir;
    if (state.sortBy === "date") {
      return ((a.uploaded || "").localeCompare(b.uploaded || "")) * dir;
    }
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true }) * dir;
  });

  return [...folders, ...files];
}

function paintDirectoryView(): void {
  const prefix = state.currentPath;
  const trashMode = isInTrash(prefix);
  const title = !prefix
    ? state.config?.siteTitle || "Kista"
    : prefix === state.config?.trashPrefix
      ? "Trash"
      : prefix.split("/").pop() || prefix;

  const entries = getSortedEntries();
  const folderCount = state.entries.filter((e) => e.type === "folder").length;
  const fileCount = state.entries.filter((e) => e.type === "file").length;
  const totalBytes = state.entries.reduce((sum, e) => sum + (e.size ?? 0), 0);
  const metaParts: string[] = [];
  if (folderCount) metaParts.push(`${folderCount} folder${folderCount > 1 ? "s" : ""}`);
  if (fileCount) metaParts.push(`${fileCount} file${fileCount > 1 ? "s" : ""}`);
  if (totalBytes) metaParts.push(formatBytes(totalBytes));

  const pinned = prefix ? isPinned(prefix) : false;
  const sortArrow = (col: "name" | "size" | "date") =>
    state.sortBy === col ? (state.sortDir === "asc" ? " ↑" : " ↓") : "";

  const trashBanner = trashMode
    ? `<div class="banner banner-trash">
         <span><strong>Trash</strong> — Deleted or overwritten files are kept in dated folders and purged automatically after 30 days.</span>
       </div>`
    : "";

  const rowsHtml =
    entries.length === 0
      ? `<div class="empty-state"><strong>${
          state.localFilter ? "No matching items in this folder" : "This folder is empty"
        }</strong>${trashMode ? "No deleted files archived here yet." : ""}</div>`
      : entries
          .map((e) => {
            const p = isPinned(e.path);
            const href = e.type === "folder" ? `/?p=${encodeURIComponent(e.path)}` : `/?f=${encodeURIComponent(e.path)}`;
            const mobileMeta =
              e.type === "folder"
                ? "Folder"
                : `${formatBytes(e.size)} · ${formatDate(e.uploaded)}`;
            return `<div class="file-row" data-type="${e.type}" data-path="${escapeHtml(e.path)}">
              <a class="file-main" href="${href}" data-nav-link="1">
                ${iconForEntry(e.type, e.category)}
                <div class="file-name-wrap">
                  <span class="file-name" title="${escapeHtml(e.name)}">${escapeHtml(e.name)}</span>
                  <span class="file-sub-mobile">${escapeHtml(mobileMeta)}</span>
                </div>
              </a>
              <div class="file-size">${e.type === "folder" ? "—" : formatBytes(e.size)}</div>
              <div class="file-date">${e.type === "folder" ? "—" : formatDate(e.uploaded)}</div>
              <div class="file-row-actions ${p ? "has-pin" : ""}">
                ${
                  e.type === "file"
                    ? `<a class="row-action-btn" href="${rawUrl(e.path, true)}" title="Download" data-stop="1">${DOWNLOAD_SVG}</a>`
                    : ""
                }
                <button type="button" class="row-action-btn ${p ? "pinned" : ""}" data-pin-path="${escapeHtml(
              e.path
            )}" data-pin-type="${e.type}" title="${p ? "Unpin" : "Pin"}">${p ? STAR_FILLED_SVG : STAR_SVG}</button>
              </div>
            </div>`;
          })
          .join("");

  const stats = state.config?.stats;
  const footerHtml =
    !prefix && stats
      ? `<div class="vault-footer">
           <span>${stats.totalFiles.toLocaleString()} files · ${stats.totalDirs.toLocaleString()} folders · ${formatBytes(
          stats.totalBytes
        )} · ${stats.indexedDocs.toLocaleString()} full-text indexed</span>
           <span>${
             state.config?.indexGeneratedAt
               ? `Index updated ${formatDate(state.config.indexGeneratedAt)}`
               : ""
           }${state.config?.userEmail ? ` · ${escapeHtml(state.config.userEmail)}` : ""}</span>
         </div>`
      : "";

  mainArea.innerHTML = `
    ${trashBanner}
    <div class="dir-header">
      <div class="dir-title-group">
        ${
          prefix
            ? `<button type="button" class="icon-btn" id="btn-parent-dir" title="Up one level">
                 <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="m15 18-6-6 6-6"/></svg>
               </button>`
            : ""
        }
        <h1 class="dir-title">${escapeHtml(title)}</h1>
        <span class="dir-meta">${escapeHtml(metaParts.join(" · "))}</span>
      </div>
      <div class="dir-actions">
        ${
          state.entries.length > 6
            ? `<input type="search" class="inline-filter" id="dir-local-filter" placeholder="Filter folder…" value="${escapeHtml(
                state.localFilter
              )}" />`
            : ""
        }
        ${
          prefix
            ? `<button type="button" class="btn ${pinned ? "btn-active" : ""}" id="btn-pin-current-dir">${
                pinned ? STAR_FILLED_SVG : STAR_SVG
              }<span>${pinned ? "Pinned" : "Pin"}</span></button>
               <button type="button" class="btn" id="btn-download-zip">${DOWNLOAD_SVG}<span>Download .zip</span></button>`
            : ""
        }
      </div>
    </div>

    <div class="file-list">
      <div class="file-list-head">
        <button type="button" class="sort-col" data-sort="name">Name${sortArrow("name")}</button>
        <button type="button" class="sort-col right" data-sort="size">Size${sortArrow("size")}</button>
        <button type="button" class="sort-col" data-sort="date">Modified${sortArrow("date")}</button>
        <div></div>
      </div>
      <div id="file-list-body">${rowsHtml}</div>
    </div>
    ${footerHtml}
  `;

  // Bind directory events
  document.getElementById("btn-parent-dir")?.addEventListener("click", () => {
    navigateTo("browse", getParentFolder(prefix));
  });

  document.getElementById("dir-local-filter")?.addEventListener("input", (e) => {
    state.localFilter = (e.target as HTMLInputElement).value;
    const body = document.getElementById("file-list-body");
    if (body) {
      paintDirectoryView();
      const input = document.getElementById("dir-local-filter") as HTMLInputElement | null;
      if (input) {
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
      }
    }
  });

  document.getElementById("btn-pin-current-dir")?.addEventListener("click", () => {
    togglePin(prefix, "folder");
    paintDirectoryView();
  });

  document.getElementById("btn-download-zip")?.addEventListener("click", () => {
    triggerFolderZip(prefix);
  });

  mainArea.querySelectorAll<HTMLButtonElement>(".sort-col").forEach((btn) => {
    btn.addEventListener("click", () => {
      const col = btn.dataset.sort as "name" | "size" | "date";
      if (state.sortBy === col) {
        state.sortDir = state.sortDir === "asc" ? "desc" : "asc";
      } else {
        state.sortBy = col;
        state.sortDir = col === "name" ? "asc" : "desc";
      }
      paintDirectoryView();
    });
  });

  bindRowListEvents(mainArea);
}

function bindRowListEvents(root: HTMLElement): void {
  root.querySelectorAll<HTMLElement>(".file-row").forEach((row) => {
    row.addEventListener("click", (ev) => {
      const target = ev.target as HTMLElement;
      if (target.closest("[data-stop]") || target.closest("[data-pin-path]")) return;
      if ((ev as MouseEvent).metaKey || (ev as MouseEvent).ctrlKey) return;
      ev.preventDefault();
      const type = row.dataset.type as "folder" | "file";
      const path = row.dataset.path || "";
      navigateTo(type === "folder" ? "browse" : "file", path);
    });
  });

  root.querySelectorAll<HTMLButtonElement>("[data-pin-path]").forEach((btn) => {
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const path = btn.dataset.pinPath || "";
      const type = (btn.dataset.pinType as "folder" | "file") || "file";
      const nowPinned = togglePin(path, type);
      btn.classList.toggle("pinned", nowPinned);
      btn.innerHTML = nowPinned ? STAR_FILLED_SVG : STAR_SVG;
      btn.closest(".file-row-actions")?.classList.toggle("has-pin", nowPinned);
    });
  });
}

async function triggerFolderZip(prefix: string): Promise<void> {
  showToast("Preparing streaming ZIP archive…", 4000);
  const url = `/api/zip?prefix=${encodeURIComponent(prefix)}`;
  try {
    // Use fetch with HEAD-like check? No, GET directly if small, or check response status cleanly:
    const res = await fetch(url);
    if (!res.ok) {
      let msg = `ZIP failed (HTTP ${res.status})`;
      try {
        const body = (await res.json()) as { error?: string };
        if (body.error) msg = body.error;
      } catch {}
      showToast(msg, 5000);
      return;
    }
    const blob = await res.blob();
    const dlUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const folderName = prefix.replace(/\/+$/, "").split("/").pop() || "archive";
    a.href = dlUrl;
    a.download = `${folderName}.zip`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(dlUrl), 10_000);
    showToast(`Downloaded ${folderName}.zip`);
  } catch (err) {
    showToast(err instanceof Error ? err.message : "ZIP download failed", 4000);
  }
}

// --- File Viewer ---
async function renderFileView(path: string): Promise<void> {
  const parentDir = getParentFolder(path);
  state.currentFolder = parentDir;
  const cat = getCategory(path);
  recordRecent(path, cat);

  mainArea.innerHTML = `<div class="loading-state">Loading file…</div>`;

  // Load sibling entries for the sidebar & prev/next image nav (in parallel with HEAD/content)
  const siblingsPromise = apiFetch<{ prefix: string; entries: DirectoryEntry[] }>(
    `/api/list?prefix=${encodeURIComponent(parentDir)}`
  )
    .then((d) => {
      state.siblingEntries = d.entries.filter((e) => e.type === "file");
    })
    .catch(() => {
      state.siblingEntries = [];
    });

  const headRes = await fetch(rawUrl(path), { method: "HEAD" });
  await siblingsPromise;

  if (!headRes.ok) {
    mainArea.innerHTML = `<div class="empty-state"><strong>File not found</strong>${escapeHtml(path)}</div>`;
    return;
  }

  const size = Number(headRes.headers.get("x-kista-size") || headRes.headers.get("content-length") || "0");
  const lastMod = headRes.headers.get("last-modified") || "";
  const contentType = headRes.headers.get("content-type") || "";

  const name = path.split("/").pop() || path;
  const pinned = isPinned(path);

  const sidebarItemsHtml = state.siblingEntries
    .map(
      (s) => `<a class="sibling-item ${s.path === path ? "active" : ""}" href="/?f=${encodeURIComponent(
        s.path
      )}" data-sib-path="${escapeHtml(s.path)}" title="${escapeHtml(s.name)}">
        ${iconForEntry("file", s.category)}
        <span>${escapeHtml(s.name)}</span>
      </a>`
    )
    .join("");

  const extraButtons: string[] = [];
  if (cat === "md") {
    extraButtons.push(
      `<button type="button" class="btn ${state.mdRawMode ? "btn-active" : ""}" id="btn-toggle-raw">${
        state.mdRawMode ? "Rendered" : "Raw"
      }</button>`
    );
  }
  if (cat === "csv") {
    extraButtons.push(
      `<button type="button" class="btn ${state.csvRawMode ? "btn-active" : ""}" id="btn-toggle-csv-raw">${
        state.csvRawMode ? "Table" : "Raw"
      }</button>`
    );
  }
  if (cat === "code" || (cat === "md" && state.mdRawMode) || (cat === "csv" && state.csvRawMode)) {
    extraButtons.push(
      `<button type="button" class="btn ${state.codeWrap ? "btn-active" : ""}" id="btn-toggle-wrap">Wrap</button>`,
      `<button type="button" class="btn" id="btn-copy-text">Copy</button>`
    );
  }
  if (cat === "pdf" || cat === "image") {
    extraButtons.push(
      `<a class="btn" href="${rawUrl(path)}" target="_blank" rel="noopener">Open</a>`
    );
  }

  mainArea.innerHTML = `
    <div class="viewer-layout ${state.sidebarCollapsed ? "sidebar-collapsed" : ""}" id="viewer-layout">
      <aside class="viewer-sidebar ${state.sidebarCollapsed ? "hidden" : ""}" id="viewer-sidebar">
        <div class="viewer-sidebar-head">
          <span>${escapeHtml(parentDir.split("/").pop() || "Files")} (${state.siblingEntries.length})</span>
          <button type="button" class="icon-btn" id="btn-collapse-sidebar" title="Hide sidebar" style="width:24px;height:24px">✕</button>
        </div>
        <div class="viewer-sidebar-list">${sidebarItemsHtml}</div>
      </aside>

      <section class="viewer-main">
        <div class="viewer-toolbar">
          <div class="viewer-toolbar-left">
            <button type="button" class="icon-btn" id="btn-back-folder" title="Back to folder">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="m15 18-6-6 6-6"/></svg>
            </button>
            ${
              state.sidebarCollapsed
                ? `<button type="button" class="icon-btn desktop-only" id="btn-show-sidebar" title="Show folder sidebar">
                     <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/></svg>
                   </button>`
                : ""
            }
            <span class="viewer-filename" title="${escapeHtml(name)}">${escapeHtml(name)}</span>
            <span class="viewer-filemeta">${formatBytes(size)}${lastMod ? ` · ${formatDate(lastMod)}` : ""}</span>
          </div>
          <div class="viewer-toolbar-right">
            ${extraButtons.join("")}
            <button type="button" class="icon-btn ${pinned ? "active" : ""}" id="btn-pin-file" title="${
              pinned ? "Unpin" : "Pin for quick access"
            }">${pinned ? STAR_FILLED_SVG : STAR_SVG}</button>
            <button type="button" class="icon-btn" id="btn-copy-path" title="Copy file path">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
            </button>
            <a class="btn btn-primary" href="${rawUrl(path, true)}">${DOWNLOAD_SVG}<span>Download</span></a>
          </div>
        </div>
        <div id="viewer-body"><div class="loading-state">Loading preview…</div></div>
      </section>
    </div>
  `;

  // Bind common viewer toolbar controls
  document.getElementById("btn-back-folder")?.addEventListener("click", () => {
    navigateTo("browse", parentDir);
  });

  document.getElementById("btn-collapse-sidebar")?.addEventListener("click", () => {
    state.sidebarCollapsed = true;
    localStorage.setItem(SIDEBAR_KEY, "1");
    renderFileView(path);
  });

  document.getElementById("btn-show-sidebar")?.addEventListener("click", () => {
    state.sidebarCollapsed = false;
    localStorage.setItem(SIDEBAR_KEY, "0");
    renderFileView(path);
  });

  document.getElementById("btn-pin-file")?.addEventListener("click", () => {
    const nowPinned = togglePin(path, "file");
    const b = document.getElementById("btn-pin-file");
    if (b) {
      b.classList.toggle("active", nowPinned);
      b.innerHTML = nowPinned ? STAR_FILLED_SVG : STAR_SVG;
    }
  });

  document.getElementById("btn-copy-path")?.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(path);
      showToast("Copied path");
    } catch {
      showToast(path);
    }
  });

  document.getElementById("btn-toggle-raw")?.addEventListener("click", () => {
    state.mdRawMode = !state.mdRawMode;
    renderFileView(path);
  });

  document.getElementById("btn-toggle-csv-raw")?.addEventListener("click", () => {
    state.csvRawMode = !state.csvRawMode;
    renderFileView(path);
  });

  mainArea.querySelectorAll<HTMLAnchorElement>("[data-sib-path]").forEach((a) => {
    a.addEventListener("click", (ev) => {
      if (ev.metaKey || ev.ctrlKey) return;
      ev.preventDefault();
      navigateTo("file", a.dataset.sibPath || "");
    });
  });

  const bodyEl = document.getElementById("viewer-body") as HTMLElement;

  if (cat === "md" && !state.mdRawMode) {
    await renderMarkdownBody(bodyEl, path, size);
  } else if (cat === "epub") {
    await renderEpubBody(bodyEl, path, size);
  } else if (cat === "csv" && !state.csvRawMode) {
    await renderCsvBody(bodyEl, path, size);
  } else if (cat === "zip") {
    await renderZipInspectorBody(bodyEl, path, size);
  } else if (cat === "code" || (cat === "md" && state.mdRawMode) || (cat === "csv" && state.csvRawMode)) {
    await renderCodeBody(bodyEl, path, size);
  } else if (cat === "image") {
    renderImageBody(bodyEl, path);
  } else if (cat === "pdf") {
    bodyEl.innerHTML = `<iframe class="pdf-frame" src="${rawUrl(path)}" title="${escapeHtml(name)}"></iframe>`;
  } else if (cat === "audio") {
    bodyEl.innerHTML = `<div class="media-viewer"><audio controls src="${rawUrl(path)}"></audio></div>`;
  } else if (cat === "video") {
    bodyEl.innerHTML = `<div class="media-viewer"><video controls playsinline src="${rawUrl(path)}"></video></div>`;
  } else {
    bodyEl.innerHTML = `<div class="binary-card">
      <span class="binary-card-ext">${escapeHtml(getExt(path) || "file")}</span>
      <strong>${escapeHtml(name)}</strong>
      <span class="dir-meta">${formatBytes(size)}${contentType ? ` · ${escapeHtml(contentType)}` : ""}</span>
      <a class="btn btn-primary" href="${rawUrl(path, true)}">${DOWNLOAD_SVG}<span>Download file</span></a>
    </div>`;
  }
}

// --- Markdown + Obsidian Renderer ---
function parseFrontmatter(text: string): { meta: Record<string, string | string[]>; body: string } {
  const m = /^---\s*\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n|$)/.exec(text);
  if (!m) return { meta: {}, body: text };

  const meta: Record<string, string | string[]> = {};
  const lines = m[1]!.split(/\r?\n/);
  let currentListKey: string | null = null;

  for (const raw of lines) {
    if (!raw.trim() || raw.trim().startsWith("#")) continue;
    if (currentListKey && /^\s+-\s+/.test(raw)) {
      const val = raw.replace(/^\s+-\s+/, "").trim().replace(/^['"]|['"]$/g, "");
      if (val) {
        const arr = meta[currentListKey];
        if (Array.isArray(arr)) arr.push(val);
      }
      continue;
    }
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(raw);
    if (!kv) {
      currentListKey = null;
      continue;
    }
    const key = kv[1]!.toLowerCase();
    const val = kv[2]!.trim();
    currentListKey = null;

    if (!val) {
      meta[key] = [];
      currentListKey = key;
    } else if (val.startsWith("[") && val.endsWith("]")) {
      meta[key] = val
        .slice(1, -1)
        .split(",")
        .map((x) => x.trim().replace(/^['"]|['"]$/g, ""))
        .filter(Boolean);
    } else {
      meta[key] = val.replace(/^['"]|['"]$/g, "");
    }
  }

  return { meta, body: text.slice(m[0].length) };
}

async function renderMarkdownBody(container: HTMLElement, path: string, size: number): Promise<void> {
  if (size > 3 * 1024 * 1024) {
    container.innerHTML = `<div class="binary-card"><strong>Markdown file is too large to preview (${formatBytes(
      size
    )})</strong><a class="btn btn-primary" href="${rawUrl(path, true)}">Download</a></div>`;
    return;
  }

  const res = await fetch(rawUrl(path));
  const rawText = await res.text();
  const { meta, body } = parseFrontmatter(rawText);

  // Discover all wikilinks [[...]] and embeds ![[...]]
  const wikiRe = /(!?)\[\[([^\]]+)\]\]/g;
  const targets = new Set<string>();
  let wm: RegExpExecArray | null;
  while ((wm = wikiRe.exec(body)) !== null) {
    const inner = wm[2]!;
    const targetPart = inner.split("|")[0]?.trim() || "";
    if (targetPart) targets.add(targetPart);
  }

  let resolvedMap: Record<string, string | null> = {};
  if (targets.size > 0) {
    try {
      const r = await apiFetch<{ resolved: Record<string, string | null> }>("/api/resolve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targets: Array.from(targets), from: path }),
      });
      resolvedMap = r.resolved;
    } catch {
      resolvedMap = {};
    }
  }

  // Replace Obsidian wikilinks & embeds with clean HTML placeholders/links before marked
  const preprocessed = body.replace(wikiRe, (_full, bang: string, inner: string) => {
    const parts = inner.split("|");
    const targetRaw = (parts[0] || "").trim();
    const aliasOrSize = (parts[1] || "").trim();
    const resolved = resolvedMap[targetRaw];
    const isEmbed = bang === "!";

    if (isEmbed) {
      if (!resolved) {
        return `<span class="wikilink-unresolved">[missing embed: ${escapeHtml(targetRaw)}]</span>`;
      }
      const ext = getExt(resolved);
      if (["png", "jpg", "jpeg", "webp", "gif", "svg", "avif", "bmp"].includes(ext)) {
        const widthAttr = /^\d+$/.test(aliasOrSize) ? ` style="max-width:${aliasOrSize}px"` : "";
        const alt = /^\d+$/.test(aliasOrSize) || !aliasOrSize ? targetRaw : aliasOrSize;
        return `<img src="${rawUrl(resolved)}" alt="${escapeHtml(alt)}" loading="lazy"${widthAttr} />`;
      }
      if (ext === "pdf") {
        return `<p><a href="/?f=${encodeURIComponent(resolved)}" data-wikilink="${escapeHtml(
          resolved
        )}">📄 ${escapeHtml(aliasOrSize || targetRaw)}</a></p>`;
      }
      return `<a href="/?f=${encodeURIComponent(resolved)}" data-wikilink="${escapeHtml(resolved)}">${escapeHtml(
        aliasOrSize || targetRaw
      )}</a>`;
    }

    const label = aliasOrSize || targetRaw.split("#")[0] || targetRaw;
    if (!resolved) {
      return `<a class="wikilink-unresolved" title="Not found in vault">${escapeHtml(label)}</a>`;
    }
    return `<a href="/?f=${encodeURIComponent(resolved)}" data-wikilink="${escapeHtml(resolved)}">${escapeHtml(
      label
    )}</a>`;
  });

  // Render Markdown with GFM + sanitize strictly with DOMPurify
  const renderedHtml = marked.parse(preprocessed, { gfm: true, breaks: false }) as string;
  const safeHtml = DOMPurify.sanitize(renderedHtml, {
    USE_PROFILES: { html: true },
    ADD_ATTR: ["data-wikilink", "loading", "target"],
  });

  // Build Frontmatter card
  let fmHtml = "";
  const fmEntries = Object.entries(meta).filter(([k, v]) =>
    k !== "tags" && k !== "tag" && (typeof v === "string" ? v.length > 0 : v.length > 0)
  );
  const rawTags = meta["tags"] ?? meta["tag"];
  const tags = Array.isArray(rawTags)
    ? rawTags
    : typeof rawTags === "string"
      ? rawTags.split(/[,\s]+/).filter(Boolean)
      : [];

  if (fmEntries.length > 0 || tags.length > 0) {
    const kvHtml = fmEntries
      .slice(0, 8)
      .map(
        ([k, v]) => `<div class="fm-kv"><span class="fm-key">${escapeHtml(k)}</span><span class="fm-val">${escapeHtml(
          Array.isArray(v) ? v.join(", ") : v
        )}</span></div>`
      )
      .join("");
    const tagsHtml = tags.length
      ? `<div class="tag-list">${tags
          .map((t) => {
            const clean = t.replace(/^#/, "");
            return `<button type="button" class="tag-pill" data-tag-search="${escapeHtml(clean)}">#${escapeHtml(
              clean
            )}</button>`;
          })
          .join("")}</div>`
      : "";
    fmHtml = `<div class="frontmatter-card"><div class="fm-grid">${kvHtml}</div>${tagsHtml}</div>`;
  }

  container.innerHTML = `
    <div class="md-shell" id="md-shell">
      <div class="md-article-wrap">
        ${fmHtml}
        <article class="md-prose" id="md-prose">${safeHtml}</article>
      </div>
      <aside class="md-toc hidden" id="md-toc"></aside>
    </div>
  `;

  const proseEl = document.getElementById("md-prose") as HTMLElement;

  // Post-process Obsidian Callouts (> [!type] Title)
  proseEl.querySelectorAll("blockquote").forEach((bq) => {
    const firstP = bq.querySelector(":scope > p:first-child");
    if (!firstP) return;
    const html = firstP.innerHTML;
    const cm = /^\[!([a-zA-Z0-9_-]+)\][+-]?\s*([^\n<]*)(?:<br\s*\/?>|\n)?([\s\S]*)$/i.exec(html.trim());
    if (!cm) return;
    const type = cm[1]!.toLowerCase();
    const title = cm[2]!.trim() || type.charAt(0).toUpperCase() + type.slice(1);
    const rest = cm[3]!.trim();

    const callout = document.createElement("div");
    callout.className = `callout callout-${type}`;
    const titleEl = document.createElement("div");
    titleEl.className = "callout-title";
    titleEl.textContent = title;
    const bodyDiv = document.createElement("div");
    bodyDiv.className = "callout-body";
    if (rest) {
      const p = document.createElement("p");
      p.innerHTML = rest;
      bodyDiv.appendChild(p);
    }
    Array.from(bq.children).slice(1).forEach((child) => bodyDiv.appendChild(child));
    callout.appendChild(titleEl);
    callout.appendChild(bodyDiv);
    bq.replaceWith(callout);
  });

  // Resolve relative Markdown images and links cleanly
  const parentDir = getParentFolder(path);
  proseEl.querySelectorAll<HTMLImageElement>("img").forEach((img) => {
    const src = img.getAttribute("src") || "";
    if (src && !src.startsWith("/") && !/^https?:\/\//i.test(src) && !src.startsWith("data:")) {
      const cleanRel = decodeURIComponent(src).replace(/^\.\//, "");
      const full = parentDir ? `${parentDir}/${cleanRel}` : cleanRel;
      img.src = rawUrl(full);
    }
    img.addEventListener("click", () => openLightbox(img.src, img.alt || ""));
  });

  // Intercept internal wikilinks
  proseEl.querySelectorAll<HTMLAnchorElement>("a[data-wikilink]").forEach((a) => {
    a.addEventListener("click", (ev) => {
      if (ev.metaKey || ev.ctrlKey) return;
      ev.preventDefault();
      navigateTo("file", a.dataset.wikilink || "");
    });
  });

  // External links open safely in new tab
  proseEl.querySelectorAll<HTMLAnchorElement>("a[href]").forEach((a) => {
    const href = a.getAttribute("href") || "";
    if (/^https?:\/\//i.test(href)) {
      a.target = "_blank";
      a.rel = "noopener noreferrer";
    }
  });

  // Frontmatter #tag pills jump to search
  container.querySelectorAll<HTMLButtonElement>("[data-tag-search]").forEach((btn) => {
    btn.addEventListener("click", () => {
      openSearchModal(`#${btn.dataset.tagSearch || ""}`);
    });
  });

  // Build Table of Contents if 3+ headings
  const headings = Array.from(proseEl.querySelectorAll<HTMLHeadingElement>("h1, h2, h3"));
  if (headings.length >= 3) {
    const tocEl = document.getElementById("md-toc") as HTMLElement;
    const shellEl = document.getElementById("md-shell") as HTMLElement;
    const links: string[] = [];
    headings.forEach((h, idx) => {
      const id = `h-${idx}`;
      h.id = id;
      const lvl = h.tagName === "H3" ? "toc-l3" : "";
      links.push(`<a href="#${id}" class="${lvl}">${escapeHtml(h.textContent || "")}</a>`);
    });
    tocEl.innerHTML = `<div class="md-toc-title">On this page</div>${links.join("")}`;
    tocEl.classList.remove("hidden");
    shellEl.classList.add("has-toc");
  }
}

// --- Code / Raw Text Viewer ---
async function renderCodeBody(container: HTMLElement, path: string, size: number): Promise<void> {
  if (size > 2 * 1024 * 1024) {
    container.innerHTML = `<div class="binary-card"><strong>Text file exceeds 2 MB preview limit (${formatBytes(
      size
    )})</strong><a class="btn btn-primary" href="${rawUrl(path, true)}">Download</a></div>`;
    return;
  }

  const res = await fetch(rawUrl(path));
  const text = await res.text();
  const lines = text.replace(/\r\n/g, "\n").split("\n");

  const linesHtml = lines
    .map(
      (line, i) =>
        `<div class="code-line"><span class="code-line-num">${i + 1}</span><span class="code-line-text">${
          escapeHtml(line) || " "
        }</span></div>`
    )
    .join("");

  container.innerHTML = `<div class="code-viewer ${state.codeWrap ? "wrap-lines" : ""}" id="code-viewer">${linesHtml}</div>`;

  document.getElementById("btn-toggle-wrap")?.addEventListener("click", () => {
    state.codeWrap = !state.codeWrap;
    document.getElementById("code-viewer")?.classList.toggle("wrap-lines", state.codeWrap);
    document.getElementById("btn-toggle-wrap")?.classList.toggle("btn-active", state.codeWrap);
  });

  document.getElementById("btn-copy-text")?.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(text);
      showToast("Copied file content");
    } catch {
      showToast("Clipboard unavailable");
    }
  });
}

// --- Image Viewer with Prev/Next ---
function renderImageBody(container: HTMLElement, path: string): void {
  const siblingImages = state.siblingEntries.filter((e) => getCategory(e.path) === "image");
  const idx = siblingImages.findIndex((e) => e.path === path);
  const prev = idx > 0 ? siblingImages[idx - 1] : null;
  const next = idx >= 0 && idx < siblingImages.length - 1 ? siblingImages[idx + 1] : null;

  container.innerHTML = `
    <div class="image-viewer">
      <div class="image-stage">
        <img id="preview-image" src="${rawUrl(path)}" alt="${escapeHtml(path.split("/").pop() || "")}" />
      </div>
      <div class="image-nav-row">
        ${prev ? `<button type="button" class="btn" id="btn-img-prev">← Prev</button>` : ""}
        <span id="img-dims">${idx >= 0 ? `${idx + 1} / ${siblingImages.length}` : ""}</span>
        ${next ? `<button type="button" class="btn" id="btn-img-next">Next →</button>` : ""}
      </div>
    </div>
  `;

  const img = document.getElementById("preview-image") as HTMLImageElement;
  img.addEventListener("load", () => {
    const dimsEl = document.getElementById("img-dims");
    if (dimsEl) {
      const pos = idx >= 0 ? `${idx + 1} / ${siblingImages.length} · ` : "";
      dimsEl.textContent = `${pos}${img.naturalWidth} × ${img.naturalHeight}`;
    }
  });
  img.addEventListener("click", () => openLightbox(img.src, path.split("/").pop() || ""));

  document.getElementById("btn-img-prev")?.addEventListener("click", () => {
    if (prev) navigateTo("file", prev.path);
  });
  document.getElementById("btn-img-next")?.addEventListener("click", () => {
    if (next) navigateTo("file", next.path);
  });
}

// --- Lazy-loaded EPUB Reader ---
let epubScriptPromise: Promise<void> | null = null;

function loadEpubModule(): Promise<void> {
  const win = window as unknown as {
    KistaEpub?: {
      render: (
        container: HTMLElement,
        url: string,
        filePath: string,
        size: number,
        onOpenImage?: (src: string, alt: string) => void
      ) => Promise<void>;
    };
  };
  if (win.KistaEpub) return Promise.resolve();
  if (epubScriptPromise) return epubScriptPromise;

  epubScriptPromise = new Promise((resolve, reject) => {
    const v = document.documentElement.getAttribute("data-v") || "";
    const script = document.createElement("script");
    script.src = `/assets/epub.js${v ? `?v=${encodeURIComponent(v)}` : ""}`;
    script.onload = () => resolve();
    script.onerror = () => {
      epubScriptPromise = null;
      reject(new Error("Failed to load EPUB reader module"));
    };
    document.head.appendChild(script);
  });
  return epubScriptPromise;
}

async function renderEpubBody(container: HTMLElement, path: string, size: number): Promise<void> {
  container.innerHTML = `<div class="loading-state">Loading EPUB reader…</div>`;
  try {
    await loadEpubModule();
    const win = window as unknown as {
      KistaEpub?: {
        render: (
          container: HTMLElement,
          url: string,
          filePath: string,
          size: number,
          onOpenImage?: (src: string, alt: string) => void
        ) => Promise<void>;
      };
    };
    if (!win.KistaEpub) throw new Error("EPUB reader unavailable");
    await win.KistaEpub.render(container, rawUrl(path), path, size, openLightbox);
  } catch (err) {
    container.innerHTML = `<div class="binary-card"><strong>Could not load EPUB reader</strong><span class="dir-meta">${escapeHtml(
      err instanceof Error ? err.message : String(err)
    )}</span><a class="btn btn-primary" href="${rawUrl(path, true)}">${DOWNLOAD_SVG}<span>Download EPUB</span></a></div>`;
  }
}

// --- CSV / TSV Interactive Table Viewer ---
function parseDelimitedText(text: string, forcedDelim?: string): { headers: string[]; rows: string[][] } {
  const firstLine = text.split(/\r?\n/, 1)[0] || "";
  let delim = forcedDelim || ",";
  if (!forcedDelim) {
    const counts: Array<[string, number]> = [
      [",", (firstLine.match(/,/g) || []).length],
      [";", (firstLine.match(/;/g) || []).length],
      ["\t", (firstLine.match(/\t/g) || []).length],
    ];
    counts.sort((a, b) => b[1] - a[1]);
    if (counts[0]![1] > 0) delim = counts[0]![0];
  }

  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delim) {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      if (rows.length > 5001) break;
    } else if (ch === "\r") {
      continue;
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  const nonEmpty = rows.filter((r) => r.some((c) => c.trim() !== ""));
  if (nonEmpty.length === 0) return { headers: [], rows: [] };
  return { headers: nonEmpty[0]!, rows: nonEmpty.slice(1) };
}

async function renderCsvBody(container: HTMLElement, path: string, size: number): Promise<void> {
  if (size > 3 * 1024 * 1024) {
    container.innerHTML = `<div class="binary-card"><strong>CSV file exceeds 3 MB table preview limit (${formatBytes(
      size
    )})</strong><a class="btn btn-primary" href="${rawUrl(path, true)}">Download</a></div>`;
    return;
  }

  const res = await fetch(rawUrl(path));
  const text = await res.text();
  const forcedDelim = getExt(path) === "tsv" ? "\t" : undefined;
  const { headers, rows } = parseDelimitedText(text, forcedDelim);

  if (headers.length === 0) {
    container.innerHTML = `<div class="empty-state">Empty CSV file</div>`;
    return;
  }

  let sortCol = -1;
  let sortAsc = true;
  let filterText = "";

  const paintTable = () => {
    const q = filterText.trim().toLowerCase();
    let visible = q
      ? rows.filter((r) => r.some((c) => c.toLowerCase().includes(q)))
      : [...rows];

    if (sortCol >= 0) {
      const dir = sortAsc ? 1 : -1;
      visible.sort((a, b) => {
        const av = a[sortCol] ?? "";
        const bv = b[sortCol] ?? "";
        const an = Number(av.replace(",", "."));
        const bn = Number(bv.replace(",", "."));
        if (av !== "" && bv !== "" && !Number.isNaN(an) && !Number.isNaN(bn)) {
          return (an - bn) * dir;
        }
        return av.localeCompare(bv, undefined, { numeric: true, sensitivity: "base" }) * dir;
      });
    }

    const capped = visible.slice(0, 1000);
    const thHtml = headers
      .map(
        (h, i) =>
          `<th><button type="button" class="csv-sort-btn" data-csv-col="${i}">${escapeHtml(h)}${
            sortCol === i ? (sortAsc ? " ↑" : " ↓") : ""
          }</button></th>`
      )
      .join("");
    const trHtml = capped
      .map(
        (r) =>
          `<tr>${headers
            .map((_, i) => `<td>${escapeHtml(r[i] ?? "")}</td>`)
            .join("")}</tr>`
      )
      .join("");

    const countNote =
      visible.length > 1000
        ? `Showing 1,000 of ${visible.length.toLocaleString()} rows`
        : `${visible.length.toLocaleString()} row${visible.length === 1 ? "" : "s"} · ${headers.length} cols`;

    const bodyWrap = document.getElementById("csv-table-wrap");
    const countEl = document.getElementById("csv-row-count");
    if (countEl) countEl.textContent = countNote;
    if (bodyWrap) {
      bodyWrap.innerHTML = `<table class="data-table"><thead><tr>${thHtml}</tr></thead><tbody>${trHtml}</tbody></table>`;
      bodyWrap.querySelectorAll<HTMLButtonElement>("[data-csv-col]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const col = Number(btn.dataset.csvCol || "0");
          if (sortCol === col) sortAsc = !sortAsc;
          else {
            sortCol = col;
            sortAsc = true;
          }
          paintTable();
        });
      });
    }
  };

  container.innerHTML = `
    <div class="subviewer-bar">
      <input type="search" class="inline-filter" id="csv-filter" placeholder="Filter rows…" />
      <span class="dir-meta" id="csv-row-count"></span>
    </div>
    <div class="data-table-wrap" id="csv-table-wrap"></div>
  `;

  document.getElementById("csv-filter")?.addEventListener("input", (ev) => {
    filterText = (ev.target as HTMLInputElement).value;
    paintTable();
  });

  paintTable();
}

// --- ZIP Archive Inspector (reads Central Directory via HTTP Range — never downloads full archive) ---
interface ZipInspectedEntry {
  name: string;
  size: number;
  compressedSize: number;
  date: Date;
  isDir: boolean;
}

function fromDosDateTime(dosTime: number, dosDate: number): Date {
  const sec = (dosTime & 0x1f) * 2;
  const min = (dosTime >> 5) & 0x3f;
  const hr = (dosTime >> 11) & 0x1f;
  const day = dosDate & 0x1f;
  const mon = ((dosDate >> 5) & 0x0f) - 1;
  const yr = ((dosDate >> 9) & 0x7f) + 1980;
  return new Date(Date.UTC(yr, Math.max(0, mon), Math.max(1, day), hr, min, sec));
}

async function fetchRangeBytes(url: string, start: number, end: number): Promise<Uint8Array> {
  const res = await fetch(url, { headers: { Range: `bytes=${start}-${end}` } });
  if (!res.ok && res.status !== 206) throw new Error(`HTTP ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

async function inspectRemoteZip(url: string, totalSize: number): Promise<ZipInspectedEntry[]> {
  if (totalSize < 22) throw new Error("Archive is too small to be a valid ZIP");

  const tailStart = Math.max(0, totalSize - 65557);
  const tail = await fetchRangeBytes(url, tailStart, totalSize - 1);
  const tailView = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);

  // Locate EOCD signature 0x06054b50 from the end
  let eocdPos = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tailView.getUint32(i, true) === 0x06054b50) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos === -1) throw new Error("ZIP End-of-Central-Directory not found");

  const cdSize = tailView.getUint32(eocdPos + 12, true);
  const cdOffset = tailView.getUint32(eocdPos + 16, true);
  if (cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error("ZIP64 archives are not supported for inline inspection");
  }
  if (cdSize > 16 * 1024 * 1024) {
    throw new Error("ZIP Central Directory is too large to inspect inline");
  }

  let cdBytes: Uint8Array;
  if (cdOffset >= tailStart && cdOffset + cdSize <= totalSize) {
    const rel = cdOffset - tailStart;
    cdBytes = tail.subarray(rel, rel + cdSize);
  } else {
    cdBytes = await fetchRangeBytes(url, cdOffset, cdOffset + cdSize - 1);
  }

  const cdView = new DataView(cdBytes.buffer, cdBytes.byteOffset, cdBytes.byteLength);
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const entries: ZipInspectedEntry[] = [];
  let pos = 0;

  while (pos + 46 <= cdBytes.length) {
    if (cdView.getUint32(pos, true) !== 0x02014b50) break;
    const dosTime = cdView.getUint16(pos + 12, true);
    const dosDate = cdView.getUint16(pos + 14, true);
    const compressedSize = cdView.getUint32(pos + 20, true);
    const size = cdView.getUint32(pos + 24, true);
    const nameLen = cdView.getUint16(pos + 28, true);
    const extraLen = cdView.getUint16(pos + 30, true);
    const commentLen = cdView.getUint16(pos + 32, true);
    const nameBytes = cdBytes.subarray(pos + 46, pos + 46 + nameLen);
    const name = decoder.decode(nameBytes);
    entries.push({
      name,
      size,
      compressedSize,
      date: fromDosDateTime(dosTime, dosDate),
      isDir: name.endsWith("/"),
    });
    pos += 46 + nameLen + extraLen + commentLen;
  }

  return entries;
}

async function renderZipInspectorBody(container: HTMLElement, path: string, size: number): Promise<void> {
  container.innerHTML = `<div class="loading-state">Reading ZIP contents via HTTP Range…</div>`;
  try {
    const entries = await inspectRemoteZip(rawUrl(path), size);
    const filesOnly = entries.filter((e) => !e.isDir);
    const totalUncompressed = filesOnly.reduce((acc, e) => acc + e.size, 0);
    let filterText = "";

    const paintZip = () => {
      const q = filterText.trim().toLowerCase();
      const filtered = q ? filesOnly.filter((e) => e.name.toLowerCase().includes(q)) : filesOnly;
      const capped = filtered.slice(0, 1500);
      const wrap = document.getElementById("zip-table-wrap");
      const meta = document.getElementById("zip-meta-count");
      if (meta) {
        meta.textContent = `${filtered.length.toLocaleString()} file${
          filtered.length === 1 ? "" : "s"
        } · ${formatBytes(totalUncompressed)} uncompressed (${formatBytes(size)} archive)`;
      }
      if (wrap) {
        wrap.innerHTML = `<table class="data-table">
          <thead><tr><th>Path inside archive</th><th style="text-align:right">Size</th><th style="text-align:right">Compressed</th><th>Modified</th></tr></thead>
          <tbody>${capped
            .map(
              (e) =>
                `<tr><td class="mono-cell">${escapeHtml(e.name)}</td><td class="mono-cell" style="text-align:right">${formatBytes(
                  e.size
                )}</td><td class="mono-cell" style="text-align:right">${formatBytes(
                  e.compressedSize
                )}</td><td class="mono-cell">${formatDate(e.date.toISOString())}</td></tr>`
            )
            .join("")}</tbody>
        </table>`;
      }
    };

    container.innerHTML = `
      <div class="subviewer-bar">
        <input type="search" class="inline-filter" id="zip-filter" placeholder="Filter archive entries…" />
        <span class="dir-meta" id="zip-meta-count"></span>
      </div>
      <div class="data-table-wrap" id="zip-table-wrap"></div>
    `;

    document.getElementById("zip-filter")?.addEventListener("input", (ev) => {
      filterText = (ev.target as HTMLInputElement).value;
      paintZip();
    });
    paintZip();
  } catch (err) {
    container.innerHTML = `<div class="binary-card">
      <span class="binary-card-ext">zip</span>
      <strong>${escapeHtml(path.split("/").pop() || "archive.zip")}</strong>
      <span class="dir-meta">${formatBytes(size)} · ${escapeHtml(
        err instanceof Error ? err.message : "Unable to inspect archive"
      )}</span>
      <a class="btn btn-primary" href="${rawUrl(path, true)}">${DOWNLOAD_SVG}<span>Download archive</span></a>
    </div>`;
  }
}

// --- Pinned & Recent View ---
async function renderPinsView(): Promise<void> {
  const pins = loadPins();
  const recent = loadRecent();

  let tagsHtml = "";
  try {
    if (!state.cachedTags) {
      const res = await apiFetch<{ tags: Array<{ tag: string; count: number }> }>("/api/tags");
      state.cachedTags = res.tags;
    }
    if (state.cachedTags.length > 0) {
      tagsHtml = `
        <div class="section-block">
          <div class="section-heading"><span>Top Tags</span><span>${state.cachedTags.length} total</span></div>
          <div class="tag-list">
            ${state.cachedTags
              .slice(0, 30)
              .map(
                (t) =>
                  `<button type="button" class="tag-pill" data-tag-search="${escapeHtml(t.tag)}">#${escapeHtml(
                    t.tag
                  )} <span style="opacity:.65">${t.count}</span></button>`
              )
              .join("")}
          </div>
        </div>`;
    }
  } catch {}

  const renderSimpleList = (items: Array<{ path: string; name: string; type: "folder" | "file"; sub: string }>, emptyMsg: string) => {
    if (items.length === 0) {
      return `<div class="file-list"><div class="empty-state">${emptyMsg}</div></div>`;
    }
    return `<div class="file-list">${items
      .map((item) => {
        const p = isPinned(item.path);
        const cat = item.type === "file" ? getCategory(item.path) : undefined;
        const href = item.type === "folder" ? `/?p=${encodeURIComponent(item.path)}` : `/?f=${encodeURIComponent(item.path)}`;
        return `<div class="file-row" data-type="${item.type}" data-path="${escapeHtml(item.path)}">
          <a class="file-main" href="${href}">
            ${iconForEntry(item.type, cat)}
            <div class="file-name-wrap">
              <span class="file-name">${escapeHtml(item.name)}</span>
              <span class="file-sub-mobile" style="display:block">${escapeHtml(item.sub)}</span>
            </div>
          </a>
          <div class="file-size"></div>
          <div class="file-date">${escapeHtml(item.type)}</div>
          <div class="file-row-actions ${p ? "has-pin" : ""}">
            <button type="button" class="row-action-btn ${p ? "pinned" : ""}" data-pin-path="${escapeHtml(
          item.path
        )}" data-pin-type="${item.type}" title="${p ? "Unpin" : "Pin"}">${p ? STAR_FILLED_SVG : STAR_SVG}</button>
          </div>
        </div>`;
      })
      .join("")}</div>`;
  };

  mainArea.innerHTML = `
    <div class="section-block">
      <div class="section-heading"><span>Pinned (saved on this device)</span><span>${pins.length}</span></div>
      ${renderSimpleList(
        pins.map((p) => ({ path: p.path, name: p.name, type: p.type, sub: p.path })),
        "<strong>No pinned notes or folders yet</strong>Tap the star ★ on any note or folder for 1-tap access on mobile."
      )}
    </div>

    <div class="section-block">
      <div class="section-heading"><span>Recently Opened</span><span>${recent.length}</span></div>
      ${renderSimpleList(
        recent.map((r) => ({ path: r.path, name: r.name, type: "file" as const, sub: r.path })),
        "Files you open will appear here automatically."
      )}
    </div>

    ${tagsHtml}
  `;

  bindRowListEvents(mainArea);
  mainArea.querySelectorAll<HTMLButtonElement>("[data-tag-search]").forEach((btn) => {
    btn.addEventListener("click", () => openSearchModal(`#${btn.dataset.tagSearch || ""}`));
  });
}

// --- Deep Search Modal ---
let searchDebounceTimer: number | undefined;

function openSearchModal(initialQuery?: string): void {
  state.searchOpen = true;
  searchModal.classList.remove("hidden");
  updateNavActiveStates();

  if (state.currentFolder && !isInTrash(state.currentFolder)) {
    searchScopeWrap.style.display = "inline-flex";
    const shortFolder = state.currentFolder.split("/").pop() || state.currentFolder;
    searchScopeLabel.textContent = `In "${shortFolder}"`;
  } else {
    searchScopeWrap.style.display = "none";
    state.searchInFolder = false;
    searchScopeCheck.checked = false;
  }

  if (initialQuery !== undefined) {
    searchInput.value = initialQuery;
  }
  searchInput.focus();
  searchInput.select();

  if (searchInput.value.trim()) {
    executeSearchNow();
  } else {
    renderSearchEmptyHelp();
  }
}

function closeSearchModal(): void {
  state.searchOpen = false;
  searchModal.classList.add("hidden");
  updateNavActiveStates();
}

async function renderSearchEmptyHelp(): Promise<void> {
  searchMetaEl.textContent = "Type to search filenames, paths, Markdown content, headings, and #tags";
  const pins = loadPins().slice(0, 6);

  if (!state.cachedTags) {
    try {
      const res = await apiFetch<{ tags: Array<{ tag: string; count: number }> }>("/api/tags");
      state.cachedTags = res.tags;
    } catch {
      state.cachedTags = [];
    }
  }

  const pinsHtml = pins.length
    ? `<div class="section-heading" style="margin-bottom:6px"><span>Quick Pinned</span></div>
       ${pins
         .map(
           (p) => `<div class="search-hit" data-quick-path="${escapeHtml(p.path)}" data-quick-type="${p.type}">
             <div class="search-hit-top"><span class="search-hit-title">★ ${escapeHtml(p.name)}</span></div>
             <div class="search-hit-path">${escapeHtml(p.path)}</div>
           </div>`
         )
         .join("")}`
    : "";

  const tagsHtml =
    state.cachedTags && state.cachedTags.length > 0
      ? `<div class="section-heading" style="margin:14px 0 8px"><span>Popular Tags</span></div>
         <div class="tag-list">${state.cachedTags
           .slice(0, 18)
           .map(
             (t) =>
               `<button type="button" class="tag-pill" data-modal-tag="${escapeHtml(t.tag)}">#${escapeHtml(
                 t.tag
               )} <span style="opacity:.65">${t.count}</span></button>`
           )
           .join("")}</div>`
      : "";

  searchResultsEl.innerHTML = `
    <div class="search-empty-help">
      ${pinsHtml}
      ${tagsHtml}
      <div class="search-tips">
        <strong>Syntax tips:</strong>
        <code>"exact phrase"</code> · <code>#tag</code> · <code>ext:pdf</code> · <code>-exclude</code> · accent-insensitive
      </div>
    </div>
  `;

  searchResultsEl.querySelectorAll<HTMLElement>("[data-quick-path]").forEach((el) => {
    el.addEventListener("click", () => {
      closeSearchModal();
      navigateTo(el.dataset.quickType === "folder" ? "browse" : "file", el.dataset.quickPath || "");
    });
  });

  searchResultsEl.querySelectorAll<HTMLButtonElement>("[data-modal-tag]").forEach((btn) => {
    btn.addEventListener("click", () => {
      searchInput.value = `#${btn.dataset.modalTag || ""}`;
      executeSearchNow();
    });
  });
}

function scheduleSearch(): void {
  clearTimeout(searchDebounceTimer);
  const q = searchInput.value.trim();
  if (!q && state.searchType === "all") {
    renderSearchEmptyHelp();
    return;
  }
  searchDebounceTimer = window.setTimeout(executeSearchNow, 180);
}

async function executeSearchNow(): Promise<void> {
  const q = searchInput.value.trim();
  if (!q && state.searchType === "all") {
    renderSearchEmptyHelp();
    return;
  }

  searchMetaEl.textContent = "Searching…";
  const params = new URLSearchParams({
    q,
    mode: state.searchMode,
    type: state.searchType,
    trash: state.searchTrash ? "1" : "0",
    regex: state.searchRegex ? "1" : "0",
    limit: "80",
  });
  if (state.searchInFolder && state.currentFolder) {
    params.set("scope", state.currentFolder);
  }

  try {
    const res = await apiFetch<SearchResponse>(`/api/search?${params.toString()}`);
    state.searchHits = res.hits;
    state.searchSelectedIdx = 0;

    const indexNote = res.indexed ? "" : " (live R2 filename scan — index not built yet)";
    searchMetaEl.textContent = `${res.total.toLocaleString()} result${res.total === 1 ? "" : "s"} in ${
      res.tookMs
    } ms${indexNote}`;
    paintSearchResults();
  } catch (err) {
    searchMetaEl.textContent = "Search failed";
    searchResultsEl.innerHTML = `<div class="empty-state">${escapeHtml(
      err instanceof Error ? err.message : String(err)
    )}</div>`;
  }
}

function paintSearchResults(): void {
  if (state.searchHits.length === 0) {
    searchResultsEl.innerHTML = `<div class="empty-state"><strong>No results found</strong>Try fewer keywords or switch to All types.</div>`;
    return;
  }

  searchResultsEl.innerHTML = state.searchHits
    .map((hit, idx) => {
      const snippetHtml = hit.snippet
        ? `<div class="search-hit-snippet">${hit.snippet
            .map((p) => (p.highlight ? `<mark>${escapeHtml(p.text)}</mark>` : escapeHtml(p.text)))
            .join("")}</div>`
        : "";
      const badges = [
        hit.inTrash ? `<span class="hit-badge hit-badge-trash">trash</span>` : "",
        ...hit.matchedIn.slice(0, 2).map((m) => `<span class="hit-badge">${escapeHtml(m)}</span>`),
        `<span class="hit-badge">${formatBytes(hit.size)}</span>`,
      ]
        .filter(Boolean)
        .join("");

      return `<a class="search-hit ${idx === state.searchSelectedIdx ? "selected" : ""}" href="/?f=${encodeURIComponent(
        hit.path
      )}" data-hit-idx="${idx}">
        <div class="search-hit-top">
          <span class="search-hit-title">${escapeHtml(hit.title || hit.name)}</span>
          <div class="search-hit-badges">${badges}</div>
        </div>
        <div class="search-hit-path">${escapeHtml(hit.path)}</div>
        ${snippetHtml}
      </a>`;
    })
    .join("");

  searchResultsEl.querySelectorAll<HTMLAnchorElement>(".search-hit").forEach((el) => {
    el.addEventListener("click", (ev) => {
      if (ev.metaKey || ev.ctrlKey) return;
      ev.preventDefault();
      const idx = Number(el.dataset.hitIdx || "0");
      const hit = state.searchHits[idx];
      if (hit) {
        closeSearchModal();
        navigateTo("file", hit.path);
      }
    });
  });
}

// --- Lightbox ---
function openLightbox(src: string, caption: string): void {
  lightboxImg.src = src;
  lightboxCaption.textContent = caption;
  lightbox.classList.remove("hidden");
}

function closeLightbox(): void {
  lightbox.classList.add("hidden");
  lightboxImg.src = "";
}

// --- Theme ---
function toggleTheme(): void {
  const cur = document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark";
  const next = cur === "dark" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", next);
  try {
    localStorage.setItem(THEME_KEY, next);
  } catch {}
  const meta = document.getElementById("meta-theme-color");
  if (meta) meta.setAttribute("content", next === "light" ? "#faf9f7" : "#0f1115");
}

// --- Global Event Wiring ---
brandLink.addEventListener("click", (ev) => {
  if (ev.metaKey || ev.ctrlKey) return;
  ev.preventDefault();
  navigateTo("browse", "");
});

breadcrumbsEl.addEventListener("click", (ev) => {
  const link = (ev.target as HTMLElement).closest<HTMLAnchorElement>("[data-crumb]");
  if (!link) return;
  if (ev.metaKey || ev.ctrlKey) return;
  ev.preventDefault();
  navigateTo("browse", link.dataset.crumb || "");
});

btnOpenSearch.addEventListener("click", () => openSearchModal());
btnCloseSearch.addEventListener("click", () => closeSearchModal());
searchModal.addEventListener("click", (ev) => {
  if (ev.target === searchModal) closeSearchModal();
});

btnPins.addEventListener("click", () => navigateTo("pins"));
btnTrash.addEventListener("click", () => {
  const tp = state.config?.trashPrefix || "_trash";
  navigateTo("browse", tp);
});
btnTheme.addEventListener("click", toggleTheme);

mobileNav.querySelectorAll<HTMLButtonElement>(".mobile-nav-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const nav = btn.dataset.nav;
    if (nav === "browse") {
      closeSearchModal();
      navigateTo("browse", isInTrash(state.currentFolder) ? "" : state.currentFolder);
    } else if (nav === "search") {
      openSearchModal();
    } else if (nav === "pins") {
      closeSearchModal();
      navigateTo("pins");
    } else if (nav === "trash") {
      closeSearchModal();
      navigateTo("browse", state.config?.trashPrefix || "_trash");
    }
  });
});

searchInput.addEventListener("input", scheduleSearch);

searchModeGroup.querySelectorAll<HTMLButtonElement>(".seg-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    state.searchMode = (btn.dataset.mode as "all" | "files" | "text" | "tags") || "all";
    searchModeGroup.querySelectorAll(".seg-btn").forEach((b) => b.classList.toggle("active", b === btn));
    if (searchInput.value.trim()) executeSearchNow();
  });
});

searchTypeSelect.addEventListener("change", () => {
  state.searchType = searchTypeSelect.value;
  executeSearchNow();
});

searchScopeCheck.addEventListener("change", () => {
  state.searchInFolder = searchScopeCheck.checked;
  if (searchInput.value.trim() || state.searchType !== "all") executeSearchNow();
});

searchTrashCheck.addEventListener("change", () => {
  state.searchTrash = searchTrashCheck.checked;
  if (searchInput.value.trim() || state.searchType !== "all") executeSearchNow();
});

searchRegexCheck.addEventListener("change", () => {
  state.searchRegex = searchRegexCheck.checked;
  if (searchInput.value.trim()) executeSearchNow();
});

lightboxClose.addEventListener("click", closeLightbox);
lightbox.addEventListener("click", (ev) => {
  if (ev.target === lightbox) closeLightbox();
});

document.addEventListener("keydown", (ev) => {
  if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "k") {
    ev.preventDefault();
    if (state.searchOpen) closeSearchModal();
    else openSearchModal();
    return;
  }

  if (ev.key === "Escape") {
    if (!lightbox.classList.contains("hidden")) {
      closeLightbox();
      return;
    }
    if (state.searchOpen) {
      closeSearchModal();
      return;
    }
  }

  if (state.searchOpen && state.searchHits.length > 0) {
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      state.searchSelectedIdx = Math.min(state.searchHits.length - 1, state.searchSelectedIdx + 1);
      paintSearchResults();
      searchResultsEl.querySelector(".search-hit.selected")?.scrollIntoView({ block: "nearest" });
      return;
    }
    if (ev.key === "ArrowUp") {
      ev.preventDefault();
      state.searchSelectedIdx = Math.max(0, state.searchSelectedIdx - 1);
      paintSearchResults();
      searchResultsEl.querySelector(".search-hit.selected")?.scrollIntoView({ block: "nearest" });
      return;
    }
    if (ev.key === "Enter" && document.activeElement === searchInput) {
      const hit = state.searchHits[state.searchSelectedIdx];
      if (hit) {
        ev.preventDefault();
        closeSearchModal();
        navigateTo("file", hit.path);
      }
      return;
    }
  }

  // "/" opens search when not typing in an input
  const tag = (document.activeElement?.tagName || "").toLowerCase();
  if (ev.key === "/" && !state.searchOpen && tag !== "input" && tag !== "textarea" && tag !== "select") {
    ev.preventDefault();
    openSearchModal();
    return;
  }

  // Left/Right arrows navigate images in image viewer
  if (!state.searchOpen && state.view === "file" && getCategory(state.currentPath) === "image") {
    if (ev.key === "ArrowLeft") document.getElementById("btn-img-prev")?.click();
    if (ev.key === "ArrowRight") document.getElementById("btn-img-next")?.click();
  }
});

window.addEventListener("popstate", readRouteFromUrl);

// --- Bootstrap ---
async function boot(): Promise<void> {
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  }

  try {
    state.config = await apiFetch<ConfigData>("/api/config");
    document.title = state.config.siteTitle;
  } catch {
    state.config = {
      siteTitle: "Kista",
      trashPrefix: "_trash",
      maxZipBytes: 536870912,
      maxZipFiles: 2000,
      userEmail: null,
      stats: null,
      indexGeneratedAt: null,
    };
  }

  readRouteFromUrl();
}

boot();
