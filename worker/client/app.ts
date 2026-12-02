import DOMPurify from "dompurify";
import { marked } from "marked";
import { buildQrSvg, buildShareCardPng } from "./qr.js";

interface ConfigData {
  siteTitle: string;
  trashPrefix: string;
  maxZipBytes: number;
  maxZipFiles: number;
  enableShares?: boolean;
  userEmail: string | null;
  stats: {
    totalFiles: number;
    totalDirs: number;
    totalBytes: number;
    indexedDocs: number;
  } | null;
  indexGeneratedAt: string | null;
}

interface ShareSummary {
  token: string;
  path: string;
  name: string;
  type: "file" | "folder";
  mode: "view" | "download";
  label?: string;
  createdAt: string;
  createdBy?: string | null;
  expiresAt: string | null;
  maxAccesses: number | null;
  accessCount: number;
  lastAccessedAt: string | null;
  status: "active" | "expired" | "exhausted";
}

interface ShareGuestContext {
  token: string;
  grant: string;
  name: string;
  type: "file" | "folder";
  mode: "view" | "download";
  label?: string;
  expiresAt: string | null;
  maxAccesses: number | null;
  accessCount: number;
  fileSize?: number;
  fileUploaded?: string;
  fileContentType?: string;
}

const GUEST_SHARE: ShareGuestContext | null =
  (window as unknown as { __KISTA_SHARE__?: ShareGuestContext }).__KISTA_SHARE__ ?? null;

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
  view: "browse" as "browse" | "file" | "pins" | "shares",
  currentPath: "",
  currentFolder: "",
  entries: [] as DirectoryEntry[],
  siblingEntries: [] as DirectoryEntry[],
  sortBy: "name" as "name" | "size" | "date",
  sortDir: "asc" as "asc" | "desc",
  localFilter: "",
  mdRawMode: false,
  csvRawMode: false,
  pdfMode: "auto" as "auto" | "reader" | "native",
  codeWrap: false,
  galleryMode: false,
  sidebarCollapsed: GUEST_SHARE ? true : localStorage.getItem(SIDEBAR_KEY) === "1",
  mobileSidebarOpen: false,
  rootFolders: [] as DirectoryEntry[],
  // Search modal state
  searchOpen: false,
  shareModalOpen: false,
  searchMode: "all" as "all" | "files" | "text" | "tags",
  searchType: "all",
  searchInFolder: false,
  searchTrash: false,
  searchRegex: false,
  searchHits: [] as SearchHit[],
  searchSelectedIdx: 0,
  cachedTags: null as Array<{ tag: string; count: number }> | null,
};

// Client-side SWR cache for instant directory re-navigation
const dirCache = new Map<string, DirectoryEntry[]>();

// --- DOM refs ---
const workspaceShell = document.getElementById("workspace-shell") as HTMLElement;
const globalSidebarInner = document.getElementById("global-sidebar-inner") as HTMLElement;
const sidebarBackdrop = document.getElementById("sidebar-backdrop") as HTMLElement;
const btnToggleSidebar = document.getElementById("btn-toggle-sidebar") as HTMLButtonElement | null;
const mainArea = document.getElementById("main-area") as HTMLElement;
const breadcrumbsEl = document.getElementById("breadcrumbs") as HTMLElement;
const brandLink = document.getElementById("brand-link") as HTMLElement;
const btnOpenSearch = document.getElementById("btn-open-search") as HTMLButtonElement | null;
const btnPins = document.getElementById("btn-pins") as HTMLButtonElement | null;
const btnShares = document.getElementById("btn-shares") as HTMLButtonElement | null;
const btnTrash = document.getElementById("btn-trash") as HTMLButtonElement | null;
const btnTheme = document.getElementById("btn-theme") as HTMLButtonElement;
const mobileNav = document.getElementById("mobile-nav") as HTMLElement | null;

const searchModal = document.getElementById("search-modal") as HTMLElement | null;
const searchInput = document.getElementById("search-input") as HTMLInputElement | null;
const btnCloseSearch = document.getElementById("btn-close-search") as HTMLButtonElement | null;
const searchModeGroup = document.getElementById("search-mode-group") as HTMLElement | null;
const searchTypeSelect = document.getElementById("search-type-select") as HTMLSelectElement | null;
const searchScopeWrap = document.getElementById("search-scope-wrap") as HTMLElement | null;
const searchScopeCheck = document.getElementById("search-scope-check") as HTMLInputElement | null;
const searchScopeLabel = document.getElementById("search-scope-label") as HTMLElement | null;
const searchTrashCheck = document.getElementById("search-trash-check") as HTMLInputElement | null;
const searchRegexCheck = document.getElementById("search-regex-check") as HTMLInputElement | null;
const searchMetaEl = document.getElementById("search-meta") as HTMLElement | null;
const searchResultsEl = document.getElementById("search-results") as HTMLElement | null;

const shareModal = document.getElementById("share-modal") as HTMLElement | null;
const shareDialog = document.getElementById("share-dialog") as HTMLElement | null;

const lightbox = document.getElementById("lightbox") as HTMLElement;
const lightboxStage = document.getElementById("lightbox-stage") as HTMLElement;
const lightboxImg = document.getElementById("lightbox-img") as HTMLImageElement;
const lightboxCaption = document.getElementById("lightbox-caption") as HTMLElement;
const lightboxCounter = document.getElementById("lightbox-counter") as HTMLElement;
const lightboxPrev = document.getElementById("lightbox-prev") as HTMLButtonElement;
const lightboxNext = document.getElementById("lightbox-next") as HTMLButtonElement;
const lightboxSlideshow = document.getElementById("lightbox-slideshow") as HTMLButtonElement;
const lightboxFullscreen = document.getElementById("lightbox-fullscreen") as HTMLButtonElement;
const lightboxDownload = document.getElementById("lightbox-download") as HTMLAnchorElement;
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
  if (!GUEST_SHARE && (res.type === "opaqueredirect" || res.status === 401 || res.status === 302)) {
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
    if (!GUEST_SHARE) {
      // Cloudflare Access login HTML intercepted an API call
      window.location.reload();
    }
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

function getAssetBase(): string {
  return document.documentElement.getAttribute("data-asset-base") || "/assets";
}

function rawUrl(path: string, download = false): string {
  if (GUEST_SHARE) {
    const g = encodeURIComponent(GUEST_SHARE.grant);
    const dl = download ? "&download=1" : "";
    if (GUEST_SHARE.type === "file") {
      return `/s/${GUEST_SHARE.token}/raw/${encodeURIComponent(GUEST_SHARE.name)}?g=${g}${dl}`;
    }
    return `/s/${GUEST_SHARE.token}/raw/${encodePathSegments(path)}?g=${g}${dl}`;
  }
  return `/raw/${encodePathSegments(path)}${download ? "?download=1" : ""}`;
}

function listApiUrl(prefix: string, fresh = false): string {
  const clean = prefix.replace(/^\/+|\/+$/g, "");
  if (GUEST_SHARE) {
    return `/s/${GUEST_SHARE.token}/api/list?prefix=${encodeURIComponent(clean)}&g=${encodeURIComponent(
      GUEST_SHARE.grant
    )}${fresh ? "&fresh=1" : ""}`;
  }
  return `/api/list?prefix=${encodeURIComponent(clean)}${fresh ? "&fresh=1" : ""}`;
}

function zipApiUrl(prefix: string): string {
  const clean = prefix.replace(/^\/+|\/+$/g, "");
  if (GUEST_SHARE) {
    return `/s/${GUEST_SHARE.token}/api/zip?prefix=${encodeURIComponent(clean)}&g=${encodeURIComponent(
      GUEST_SHARE.grant
    )}`;
  }
  return `/api/zip?prefix=${encodeURIComponent(clean)}`;
}

function pageUrl(view: "browse" | "file" | "pins" | "shares", path = ""): string {
  const clean = path.replace(/^\/+|\/+$/g, "");
  const params = new URLSearchParams();
  if (GUEST_SHARE) {
    if (GUEST_SHARE.type === "folder") {
      if (view === "file" && clean) params.set("f", clean);
      else if (clean) params.set("p", clean);
    }
    const base = `/s/${GUEST_SHARE.token}`;
    return params.toString() ? `${base}?${params.toString()}` : base;
  }
  if (view === "pins") params.set("v", "pins");
  else if (view === "shares") params.set("v", "shares");
  else if (view === "file" && clean) params.set("f", clean);
  else if (clean) params.set("p", clean);
  return params.toString() ? `/?${params.toString()}` : "/";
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
const SHARE_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>`;

// --- Navigation / URL Sync ---
function navigateTo(view: "browse" | "file" | "pins" | "shares", path = "", push = true): void {
  if (GUEST_SHARE) {
    if (GUEST_SHARE.type === "file") {
      view = "file";
      path = GUEST_SHARE.name;
    } else if (view === "pins" || view === "shares") {
      view = "browse";
      path = "";
    }
  }

  state.view = view;
  state.currentPath = path.replace(/^\/+|\/+$/g, "");
  state.mdRawMode = false;
  state.csvRawMode = false;

  const nextUrl = pageUrl(view, state.currentPath);
  if (push) {
    history.pushState({ view, path: state.currentPath }, "", nextUrl);
  }
  updateNavActiveStates();
  renderCurrentView();
}

function readRouteFromUrl(): void {
  if (GUEST_SHARE) {
    if (GUEST_SHARE.type === "file") {
      navigateTo("file", GUEST_SHARE.name, false);
      return;
    }
    const params = new URLSearchParams(window.location.search);
    const f = params.get("f");
    const p = params.get("p");
    if (f) navigateTo("file", f, false);
    else navigateTo("browse", p || "", false);
    return;
  }

  const params = new URLSearchParams(window.location.search);
  const f = params.get("f");
  const p = params.get("p");
  const v = params.get("v");
  if (v === "pins") {
    navigateTo("pins", "", false);
  } else if (v === "shares" && state.config?.enableShares !== false) {
    navigateTo("shares", "", false);
  } else if (f) {
    navigateTo("file", f, false);
  } else {
    navigateTo("browse", p || "", false);
  }
}

function updateNavActiveStates(): void {
  if (GUEST_SHARE) return;
  const trashActive = state.view !== "pins" && state.view !== "shares" && isInTrash(state.currentPath);
  btnPins?.classList.toggle("active", state.view === "pins");
  btnShares?.classList.toggle("active", state.view === "shares");
  btnTrash?.classList.toggle("active", trashActive);

  mobileNav?.querySelectorAll<HTMLButtonElement>(".mobile-nav-btn").forEach((btn) => {
    const target = btn.dataset.nav;
    const isActive =
      (target === "pins" && state.view === "pins") ||
      (target === "shares" && state.view === "shares") ||
      (target === "trash" && trashActive) ||
      (target === "browse" &&
        state.view !== "pins" &&
        state.view !== "shares" &&
        !trashActive &&
        !state.searchOpen) ||
      (target === "search" && state.searchOpen);
    btn.classList.toggle("active", isActive);
  });
}

function renderBreadcrumbs(): void {
  if (GUEST_SHARE) {
    const rootTitle = GUEST_SHARE.label || GUEST_SHARE.name;
    if (GUEST_SHARE.type === "file") {
      breadcrumbsEl.innerHTML = `<span class="crumb-sep">/</span><span class="crumb-current" title="${escapeHtml(
        rootTitle
      )}">${escapeHtml(rootTitle)}</span>`;
      return;
    }
    const path = state.currentPath;
    if (!path) {
      breadcrumbsEl.innerHTML = `<span class="crumb-sep">/</span><span class="crumb-current" title="${escapeHtml(
        rootTitle
      )}">${escapeHtml(rootTitle)}</span>`;
      return;
    }
    const html: string[] = [
      `<span class="crumb-sep">/</span>`,
      `<a href="${pageUrl("browse", "")}" class="crumb-link" data-crumb="" title="${escapeHtml(rootTitle)}">${escapeHtml(
        rootTitle
      )}</a>`,
    ];
    const parts = path.split("/");
    let acc = "";
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      acc = acc ? `${acc}/${part}` : part;
      html.push(`<span class="crumb-sep">/</span>`);
      const isLast = i === parts.length - 1;
      if (isLast) {
        html.push(`<span class="crumb-current" title="${escapeHtml(acc)}">${escapeHtml(part)}</span>`);
      } else {
        html.push(
          `<a href="${pageUrl("browse", acc)}" class="crumb-link" data-crumb="${escapeHtml(acc)}" title="${escapeHtml(
            acc
          )}">${escapeHtml(part)}</a>`
        );
      }
    }
    breadcrumbsEl.innerHTML = html.join("");
    breadcrumbsEl.scrollLeft = breadcrumbsEl.scrollWidth;
    return;
  }

  if (state.view === "pins") {
    breadcrumbsEl.innerHTML = `<span class="crumb-sep">/</span><span class="crumb-current">Pinned &amp; Recent</span>`;
    return;
  }
  if (state.view === "shares") {
    breadcrumbsEl.innerHTML = `<span class="crumb-sep">/</span><span class="crumb-current">Shared Links</span>`;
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

// --- Global Persistent Sidebar & SWR Directory Cache ---
function isMobileViewport(): boolean {
  return window.innerWidth <= 960;
}

function applySidebarState(): void {
  if (GUEST_SHARE) {
    workspaceShell.classList.add("sidebar-collapsed");
    workspaceShell.classList.remove("mobile-sidebar-open");
    sidebarBackdrop.classList.add("hidden");
    return;
  }
  if (isMobileViewport()) {
    workspaceShell.classList.remove("sidebar-collapsed");
    workspaceShell.classList.toggle("mobile-sidebar-open", state.mobileSidebarOpen);
    sidebarBackdrop.classList.toggle("hidden", !state.mobileSidebarOpen);
    btnToggleSidebar?.classList.toggle("active", state.mobileSidebarOpen);
  } else {
    state.mobileSidebarOpen = false;
    workspaceShell.classList.remove("mobile-sidebar-open");
    sidebarBackdrop.classList.add("hidden");
    workspaceShell.classList.toggle("sidebar-collapsed", state.sidebarCollapsed);
    btnToggleSidebar?.classList.toggle("active", !state.sidebarCollapsed);
  }
}

function toggleSidebar(): void {
  if (GUEST_SHARE) return;
  if (isMobileViewport()) {
    state.mobileSidebarOpen = !state.mobileSidebarOpen;
  } else {
    state.sidebarCollapsed = !state.sidebarCollapsed;
    try {
      localStorage.setItem(SIDEBAR_KEY, state.sidebarCollapsed ? "1" : "0");
    } catch {}
  }
  applySidebarState();
}

function closeMobileSidebar(): void {
  if (state.mobileSidebarOpen) {
    state.mobileSidebarOpen = false;
    applySidebarState();
  }
}

async function fetchDirectoryEntries(prefix: string, fresh = false): Promise<DirectoryEntry[]> {
  const clean = prefix.replace(/^\/+|\/+$/g, "");
  const url = listApiUrl(clean, fresh);
  const data = await apiFetch<{ prefix: string; entries: DirectoryEntry[] }>(url);
  dirCache.set(clean, data.entries);
  if (!GUEST_SHARE && clean === "") {
    state.rootFolders = data.entries.filter((e) => e.type === "folder");
    renderGlobalSidebar();
  }
  return data.entries;
}

function entriesSignature(entries: DirectoryEntry[]): string {
  return entries.map((e) => `${e.type}:${e.path}:${e.size ?? 0}:${e.uploaded ?? ""}`).join("|");
}

function renderGlobalSidebar(): void {
  if (GUEST_SHARE) return;
  const trashPrefix = state.config?.trashPrefix || "_trash";
  const inTrash = state.view !== "pins" && state.view !== "shares" && isInTrash(state.currentPath);
  const activeRootSeg =
    state.view !== "pins" && state.view !== "shares" && !inTrash && state.currentPath
      ? state.currentPath.split("/")[0] || ""
      : "";

  const currentFolderSiblingsHtml =
    state.view === "file" && state.siblingEntries.length > 0
      ? `<div>
           <div class="gs-section-head">
             <span>${escapeHtml(state.currentFolder.split("/").pop() || "Current folder")} (${
          state.siblingEntries.length
        })</span>
           </div>
           <div class="gs-list">
             ${state.siblingEntries
               .map(
                 (s) =>
                   `<a class="gs-item ${s.path === state.currentPath ? "active" : ""}" href="/?f=${encodeURIComponent(
                     s.path
                   )}" data-gs-file="${escapeHtml(s.path)}" title="${escapeHtml(s.name)}">
                     ${iconForEntry("file", s.category)}
                     <span>${escapeHtml(s.name)}</span>
                   </a>`
               )
               .join("")}
           </div>
         </div>
         <div class="gs-divider"></div>`
      : "";

  const rootFoldersHtml =
    state.rootFolders.length > 0
      ? state.rootFolders
          .map(
            (f) =>
              `<a class="gs-item ${activeRootSeg === f.path ? "active" : ""}" href="/?p=${encodeURIComponent(
                f.path
              )}" data-gs-folder="${escapeHtml(f.path)}" title="${escapeHtml(f.name)}">
                ${iconForEntry("folder")}
                <span>${escapeHtml(f.name)}</span>
              </a>`
          )
          .join("")
      : `<div style="padding:4px 9px;font-size:12px;color:var(--text-dim)">Loading…</div>`;

  const sharesSidebarLink =
    state.config?.enableShares !== false
      ? `<a class="gs-item ${state.view === "shares" ? "active" : ""}" href="/?v=shares" data-gs-shares="1">
          ${SHARE_SVG}
          <span>Shared Links</span>
        </a>`
      : "";

  globalSidebarInner.innerHTML = `
    ${currentFolderSiblingsHtml}
    <div>
      <div class="gs-section-head"><span>Vault</span></div>
      <div class="gs-list">
        <a class="gs-item ${state.view === "browse" && state.currentPath === "" ? "active" : ""}" href="/" data-gs-folder="">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5.5v-6h-5v6H4a1 1 0 0 1-1-1Z"/></svg>
          <span>All Files</span>
        </a>
        <a class="gs-item ${state.view === "pins" ? "active" : ""}" href="/?v=pins" data-gs-pins="1">
          ${STAR_SVG}
          <span>Pinned &amp; Recent</span>
        </a>
        ${sharesSidebarLink}
        <a class="gs-item ${inTrash ? "active" : ""}" href="/?p=${encodeURIComponent(trashPrefix)}" data-gs-folder="${escapeHtml(trashPrefix)}">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>
          <span>Trash</span>
        </a>
      </div>
    </div>

    <div class="gs-divider"></div>

    <div>
      <div class="gs-section-head"><span>Root Folders</span><span>${state.rootFolders.length || ""}</span></div>
      <div class="gs-list">${rootFoldersHtml}</div>
    </div>
  `;

  globalSidebarInner.querySelectorAll<HTMLAnchorElement>("[data-gs-folder]").forEach((a) => {
    a.addEventListener("click", (ev) => {
      if (ev.metaKey || ev.ctrlKey) return;
      ev.preventDefault();
      closeMobileSidebar();
      navigateTo("browse", a.dataset.gsFolder || "");
    });
  });

  globalSidebarInner.querySelectorAll<HTMLAnchorElement>("[data-gs-file]").forEach((a) => {
    a.addEventListener("click", (ev) => {
      if (ev.metaKey || ev.ctrlKey) return;
      ev.preventDefault();
      closeMobileSidebar();
      navigateTo("file", a.dataset.gsFile || "");
    });
  });

  globalSidebarInner.querySelector<HTMLAnchorElement>("[data-gs-pins]")?.addEventListener("click", (ev) => {
    if (ev.metaKey || ev.ctrlKey) return;
    ev.preventDefault();
    closeMobileSidebar();
    navigateTo("pins");
  });

  globalSidebarInner.querySelector<HTMLAnchorElement>("[data-gs-shares]")?.addEventListener("click", (ev) => {
    if (ev.metaKey || ev.ctrlKey) return;
    ev.preventDefault();
    closeMobileSidebar();
    navigateTo("shares");
  });
}

// --- Render Dispatcher ---
async function renderCurrentView(): Promise<void> {
  renderBreadcrumbs();
  renderGlobalSidebar();
  if (state.view === "pins") {
    await renderPinsView();
  } else if (state.view === "shares") {
    await renderSharesView();
  } else if (state.view === "file") {
    await renderFileView(state.currentPath);
  } else {
    await renderBrowseView(state.currentPath);
  }
}

// --- Directory Browse View (with SWR client cache) ---
async function renderBrowseView(prefix: string, forceFresh = false): Promise<void> {
  const clean = prefix.replace(/^\/+|\/+$/g, "");
  state.currentFolder = clean;
  state.localFilter = "";
  state.galleryMode = false;

  const cached = !forceFresh ? dirCache.get(clean) : undefined;
  if (cached) {
    // Instant 0ms paint from SWR cache, then silently revalidate in background
    state.entries = cached;
    paintDirectoryView();
    const prevSig = entriesSignature(cached);
    fetchDirectoryEntries(clean, false)
      .then((updated) => {
        if (
          state.view === "browse" &&
          state.currentPath === clean &&
          entriesSignature(updated) !== prevSig
        ) {
          state.entries = updated;
          paintDirectoryView();
        }
      })
      .catch(() => {});
    return;
  }

  mainArea.innerHTML = `<div class="loading-state">Loading folder…</div>`;

  try {
    state.entries = await fetchDirectoryEntries(clean, forceFresh);
    if (state.view === "browse" && state.currentPath === clean) {
      paintDirectoryView();
      if (forceFresh) showToast("Folder refreshed");
    }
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
  const trashMode = !GUEST_SHARE && isInTrash(prefix);
  const title = !prefix
    ? GUEST_SHARE
      ? GUEST_SHARE.label || GUEST_SHARE.name
      : state.config?.siteTitle || "Kista"
    : !GUEST_SHARE && prefix === state.config?.trashPrefix
      ? "Trash"
      : prefix.split("/").pop() || prefix;

  const entries = getSortedEntries();
  const folderEntries = entries.filter((e) => e.type === "folder");
  const imageEntries = entries.filter((e) => e.type === "file" && getCategory(e.path) === "image");
  const nonImageFiles = entries.filter((e) => e.type === "file" && getCategory(e.path) !== "image");
  const hasImages = state.entries.some((e) => e.type === "file" && getCategory(e.path) === "image");

  const folderCount = state.entries.filter((e) => e.type === "folder").length;
  const fileCount = state.entries.filter((e) => e.type === "file").length;
  const totalBytes = state.entries.reduce((sum, e) => sum + (e.size ?? 0), 0);
  const metaParts: string[] = [];
  if (folderCount) metaParts.push(`${folderCount} folder${folderCount > 1 ? "s" : ""}`);
  if (fileCount) metaParts.push(`${fileCount} file${fileCount > 1 ? "s" : ""}`);
  if (totalBytes) metaParts.push(formatBytes(totalBytes));

  const pinned = !GUEST_SHARE && prefix ? isPinned(prefix) : false;
  const canShareFolder = !GUEST_SHARE && Boolean(prefix) && !trashMode && state.config?.enableShares !== false;
  const canDownloadZip = Boolean(prefix) || Boolean(GUEST_SHARE && GUEST_SHARE.type === "folder");
  const sortArrow = (col: "name" | "size" | "date") =>
    state.sortBy === col ? (state.sortDir === "asc" ? " ↑" : " ↓") : "";

  const trashBanner = trashMode
    ? `<div class="banner banner-trash">
         <span><strong>Trash</strong> — Deleted or overwritten files are kept in dated folders and purged automatically after 30 days.</span>
       </div>`
    : "";

  const renderRows = (list: DirectoryEntry[]) =>
    list.length === 0
      ? `<div class="empty-state"><strong>${
          state.localFilter ? "No matching items in this folder" : "This folder is empty"
        }</strong>${trashMode ? "No deleted files archived here yet." : ""}</div>`
      : list
          .map((e) => {
            const p = !GUEST_SHARE && isPinned(e.path);
            const href = pageUrl(e.type === "folder" ? "browse" : "file", e.path);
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
                ${
                  !GUEST_SHARE
                    ? `<button type="button" class="row-action-btn ${p ? "pinned" : ""}" data-pin-path="${escapeHtml(
                        e.path
                      )}" data-pin-type="${e.type}" title="${p ? "Unpin" : "Pin"}">${p ? STAR_FILLED_SVG : STAR_SVG}</button>`
                    : ""
                }
              </div>
            </div>`;
          })
          .join("");

  const contentHtml =
    state.galleryMode && hasImages
      ? `
        ${
          folderEntries.length > 0
            ? `<div class="gallery-folders-bar">${folderEntries
                .map(
                  (f) =>
                    `<a class="gallery-folder-chip" href="${pageUrl("browse", f.path)}" data-g-folder="${escapeHtml(
                      f.path
                    )}">${iconForEntry("folder")}<span>${escapeHtml(f.name)}</span></a>`
                )
                .join("")}</div>`
            : ""
        }
        ${
          imageEntries.length > 0
            ? `<div class="gallery-grid" id="gallery-grid">${imageEntries
                .map(
                  (img, idx) =>
                    `<div class="gallery-card" data-g-idx="${idx}">
                      <div class="gallery-thumb-wrap">
                        <img class="gallery-thumb" src="${rawUrl(img.path)}" alt="${escapeHtml(img.name)}" loading="lazy" />
                      </div>
                      <div class="gallery-card-foot">
                        <div class="gallery-card-meta">
                          <span class="gallery-card-name" title="${escapeHtml(img.name)}">${escapeHtml(img.name)}</span>
                          <span class="gallery-card-size">${formatBytes(img.size)}</span>
                        </div>
                        <a class="row-action-btn" href="${rawUrl(img.path, true)}" title="Download" data-stop="1">${DOWNLOAD_SVG}</a>
                      </div>
                    </div>`
                )
                .join("")}</div>`
            : `<div class="empty-state"><strong>No matching images</strong></div>`
        }
        ${
          nonImageFiles.length > 0
            ? `<div class="file-list">
                <div class="file-list-head">
                  <button type="button" class="sort-col" data-sort="name">Other files${sortArrow("name")}</button>
                  <button type="button" class="sort-col right" data-sort="size">Size${sortArrow("size")}</button>
                  <button type="button" class="sort-col" data-sort="date">Modified${sortArrow("date")}</button>
                  <div></div>
                </div>
                <div id="file-list-body">${renderRows(nonImageFiles)}</div>
              </div>`
            : ""
        }
      `
      : `<div class="file-list">
          <div class="file-list-head">
            <button type="button" class="sort-col" data-sort="name">Name${sortArrow("name")}</button>
            <button type="button" class="sort-col right" data-sort="size">Size${sortArrow("size")}</button>
            <button type="button" class="sort-col" data-sort="date">Modified${sortArrow("date")}</button>
            <div></div>
          </div>
          <div id="file-list-body">${renderRows(entries)}</div>
        </div>`;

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
          hasImages
            ? `<button type="button" class="btn ${state.galleryMode ? "btn-active" : ""}" id="btn-toggle-gallery" title="Toggle Gallery / List view">
                 <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>
                 <span>${state.galleryMode ? "List" : "Gallery"}</span>
               </button>`
            : ""
        }
        ${
          state.galleryMode && imageEntries.length > 1
            ? `<button type="button" class="btn" id="btn-start-slideshow" title="Start slideshow">▶ <span>Slideshow</span></button>`
            : ""
        }
        <button type="button" class="icon-btn" id="btn-refresh-dir" title="Refresh folder (bypass cache)">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>
        </button>
        ${
          !GUEST_SHARE && prefix
            ? `<button type="button" class="btn ${pinned ? "btn-active" : ""}" id="btn-pin-current-dir">${
                pinned ? STAR_FILLED_SVG : STAR_SVG
              }<span>${pinned ? "Pinned" : "Pin"}</span></button>`
            : ""
        }
        ${
          canShareFolder
            ? `<button type="button" class="btn" id="btn-share-current-dir">${SHARE_SVG}<span>Share</span></button>`
            : ""
        }
        ${
          canDownloadZip
            ? `<button type="button" class="btn" id="btn-download-zip">${DOWNLOAD_SVG}<span>Download .zip</span></button>`
            : ""
        }
      </div>
    </div>

    ${contentHtml}
    ${footerHtml}
  `;

  // Bind directory events
  document.getElementById("btn-parent-dir")?.addEventListener("click", () => {
    navigateTo("browse", getParentFolder(prefix));
  });

  document.getElementById("btn-refresh-dir")?.addEventListener("click", () => {
    renderBrowseView(prefix, true);
  });

  document.getElementById("btn-toggle-gallery")?.addEventListener("click", () => {
    state.galleryMode = !state.galleryMode;
    paintDirectoryView();
  });

  document.getElementById("btn-start-slideshow")?.addEventListener("click", () => {
    const items = imageEntries.map((img) => ({
      src: rawUrl(img.path),
      downloadUrl: rawUrl(img.path, true),
      caption: img.name,
    }));
    openLightboxGallery(items, 0, true);
  });

  document.getElementById("dir-local-filter")?.addEventListener("input", (e) => {
    state.localFilter = (e.target as HTMLInputElement).value;
    paintDirectoryView();
    const input = document.getElementById("dir-local-filter") as HTMLInputElement | null;
    if (input) {
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    }
  });

  document.getElementById("btn-pin-current-dir")?.addEventListener("click", () => {
    togglePin(prefix, "folder");
    paintDirectoryView();
  });

  document.getElementById("btn-share-current-dir")?.addEventListener("click", () => {
    openShareModal(prefix, "folder");
  });

  document.getElementById("btn-download-zip")?.addEventListener("click", () => {
    triggerFolderZip(prefix);
  });

  mainArea.querySelectorAll<HTMLAnchorElement>("[data-g-folder]").forEach((a) => {
    a.addEventListener("click", (ev) => {
      if (ev.metaKey || ev.ctrlKey) return;
      ev.preventDefault();
      navigateTo("browse", a.dataset.gFolder || "");
    });
  });

  mainArea.querySelectorAll<HTMLElement>(".gallery-card").forEach((card) => {
    card.addEventListener("click", (ev) => {
      if ((ev.target as HTMLElement).closest("[data-stop]")) return;
      const idx = Number(card.dataset.gIdx || "0");
      const items = imageEntries.map((img) => ({
        src: rawUrl(img.path),
        downloadUrl: rawUrl(img.path, true),
        caption: img.name,
      }));
      openLightboxGallery(items, idx, false);
    });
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
  const url = zipApiUrl(prefix);
  try {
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
    const folderName =
      prefix.replace(/\/+$/, "").split("/").pop() || (GUEST_SHARE ? GUEST_SHARE.name : "archive");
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
  const isSingleFileGuest = Boolean(GUEST_SHARE && GUEST_SHARE.type === "file");
  const parentDir = isSingleFileGuest ? "" : getParentFolder(path);
  state.currentFolder = parentDir;
  const cat = getCategory(path);
  if (!GUEST_SHARE) recordRecent(path, cat);

  mainArea.innerHTML = `<div class="loading-state">Loading file…</div>`;

  // Load sibling entries from SWR cache or API for persistent sidebar & prev/next image nav
  const siblingsPromise = isSingleFileGuest
    ? Promise.resolve().then(() => {
        state.siblingEntries = [];
      })
    : (() => {
        const cachedSiblings = dirCache.get(parentDir);
        return cachedSiblings
          ? Promise.resolve(cachedSiblings).then((entries) => {
              state.siblingEntries = entries.filter((e) => e.type === "file");
              renderGlobalSidebar();
            })
          : fetchDirectoryEntries(parentDir)
              .then((entries) => {
                state.siblingEntries = entries.filter((e) => e.type === "file");
                renderGlobalSidebar();
              })
              .catch(() => {
                state.siblingEntries = [];
              });
      })();

  let size = 0;
  let lastMod = "";
  let contentType = "";

  if (isSingleFileGuest && GUEST_SHARE?.fileSize !== undefined) {
    size = GUEST_SHARE.fileSize;
    lastMod = GUEST_SHARE.fileUploaded || "";
    contentType = GUEST_SHARE.fileContentType || "";
    await siblingsPromise;
  } else {
    const headRes = await fetch(rawUrl(path), { method: "HEAD" });
    await siblingsPromise;

    if (!headRes.ok) {
      mainArea.innerHTML = `<div class="empty-state"><strong>File not found</strong>${escapeHtml(path)}</div>`;
      return;
    }

    size = Number(headRes.headers.get("x-kista-size") || headRes.headers.get("content-length") || "0");
    lastMod = headRes.headers.get("last-modified") || "";
    contentType = headRes.headers.get("content-type") || "";
  }

  const name = isSingleFileGuest && GUEST_SHARE ? GUEST_SHARE.name : path.split("/").pop() || path;
  const pinned = !GUEST_SHARE && isPinned(path);
  const canShareFile = !GUEST_SHARE && state.config?.enableShares !== false;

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
  if (cat === "pdf") {
    const useReader = shouldUsePdfJs();
    extraButtons.push(
      `<button type="button" class="btn ${useReader ? "btn-active" : ""}" id="btn-toggle-pdf-mode" title="${
        useReader ? "Switch to browser native PDF viewer" : "Switch to built-in PDF.js reader"
      }">${useReader ? "Native" : "Reader"}</button>`
    );
  }
  if (cat === "pdf" || cat === "image") {
    extraButtons.push(
      `<a class="btn" href="${rawUrl(path)}" target="_blank" rel="noopener">Open</a>`
    );
  }

  const ownerFileActions = GUEST_SHARE
    ? ""
    : `${
        canShareFile
          ? `<button type="button" class="btn" id="btn-share-file" title="Create share link & QR code">${SHARE_SVG}<span>Share</span></button>`
          : ""
      }
      <button type="button" class="icon-btn ${pinned ? "active" : ""}" id="btn-pin-file" title="${
        pinned ? "Unpin" : "Pin for quick access"
      }">${pinned ? STAR_FILLED_SVG : STAR_SVG}</button>
      <button type="button" class="icon-btn" id="btn-copy-path" title="Copy file path">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
      </button>`;

  mainArea.innerHTML = `
    <div class="viewer-layout" id="viewer-layout">
      <section class="viewer-main">
        <div class="viewer-toolbar">
          <div class="viewer-toolbar-left">
            ${
              !isSingleFileGuest
                ? `<button type="button" class="icon-btn" id="btn-back-folder" title="Back to folder">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="m15 18-6-6 6-6"/></svg>
                  </button>`
                : ""
            }
            <span class="viewer-filename" title="${escapeHtml(name)}">${escapeHtml(name)}</span>
            <span class="viewer-filemeta">${formatBytes(size)}${lastMod ? ` · ${formatDate(lastMod)}` : ""}</span>
          </div>
          <div class="viewer-toolbar-right">
            ${extraButtons.join("")}
            ${ownerFileActions}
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

  document.getElementById("btn-share-file")?.addEventListener("click", () => {
    openShareModal(path, "file");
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

  document.getElementById("btn-toggle-pdf-mode")?.addEventListener("click", () => {
    state.pdfMode = shouldUsePdfJs() ? "native" : "reader";
    renderFileView(path);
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
    if (shouldUsePdfJs()) {
      await renderPdfBody(bodyEl, path, name);
    } else {
      bodyEl.innerHTML = `<iframe class="pdf-frame" src="${rawUrl(path)}" title="${escapeHtml(name)}"></iframe>`;
    }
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
  if (!GUEST_SHARE && targets.size > 0) {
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
  img.addEventListener("click", () => {
    const items = siblingImages.map((s) => ({
      src: rawUrl(s.path),
      downloadUrl: rawUrl(s.path, true),
      caption: s.name,
    }));
    if (items.length > 0 && idx >= 0) {
      openLightboxGallery(items, idx, false);
    } else {
      openLightbox(img.src, path.split("/").pop() || "");
    }
  });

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
    script.src = `${getAssetBase()}/epub.js${v ? `?v=${encodeURIComponent(v)}` : ""}`;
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

// --- Lazy-loaded Hybrid PDF.js Reader ---
let pdfScriptPromise: Promise<void> | null = null;

function shouldUsePdfJs(): boolean {
  if (state.pdfMode === "reader") return true;
  if (state.pdfMode === "native") return false;
  const nav = navigator as Navigator & { pdfViewerEnabled?: boolean };
  if (nav.pdfViewerEnabled === false) return true;
  const ua = navigator.userAgent || "";
  if (/Android|iPhone|iPad|iPod|Mobile/i.test(ua)) return true;
  if (navigator.maxTouchPoints > 1 && /Macintosh/i.test(ua)) return true;
  return false;
}

function loadPdfModule(): Promise<void> {
  const win = window as unknown as {
    KistaPdf?: {
      render: (container: HTMLElement, url: string, fileName: string) => Promise<void>;
    };
  };
  if (win.KistaPdf) return Promise.resolve();
  if (pdfScriptPromise) return pdfScriptPromise;

  pdfScriptPromise = new Promise((resolve, reject) => {
    const v = document.documentElement.getAttribute("data-v") || "";
    const script = document.createElement("script");
    script.src = `${getAssetBase()}/pdf.js${v ? `?v=${encodeURIComponent(v)}` : ""}`;
    script.onload = () => resolve();
    script.onerror = () => {
      pdfScriptPromise = null;
      reject(new Error("Failed to load PDF reader module"));
    };
    document.head.appendChild(script);
  });
  return pdfScriptPromise;
}

async function renderPdfBody(container: HTMLElement, path: string, fileName: string): Promise<void> {
  container.innerHTML = `<div class="loading-state">Loading PDF reader…</div>`;
  try {
    await loadPdfModule();
    const win = window as unknown as {
      KistaPdf?: {
        render: (container: HTMLElement, url: string, fileName: string) => Promise<void>;
      };
    };
    if (!win.KistaPdf) throw new Error("PDF reader unavailable");
    await win.KistaPdf.render(container, rawUrl(path), fileName);
  } catch (err) {
    container.innerHTML = `<div class="binary-card"><strong>Could not load PDF reader</strong><span class="dir-meta">${escapeHtml(
      err instanceof Error ? err.message : String(err)
    )}</span><div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:center"><a class="btn" href="${rawUrl(
      path
    )}" target="_blank" rel="noopener">Open in browser</a><a class="btn btn-primary" href="${rawUrl(
      path,
      true
    )}">${DOWNLOAD_SVG}<span>Download PDF</span></a></div></div>`;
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

// --- Share Link Creation Modal, QR Code & Active Shares View ---
function shareUrlForToken(token: string): string {
  return `${window.location.origin}/s/${token}`;
}

function formatExpiryLabel(expiresAt: string | null): string {
  if (!expiresAt) return "Permanent";
  const ms = Date.parse(expiresAt);
  if (!Number.isFinite(ms)) return "Permanent";
  const diff = ms - Date.now();
  if (diff <= 0) return `Expired ${formatDate(expiresAt)}`;
  const mins = Math.round(diff / 60000);
  if (mins < 60) return `Expires in ${mins}m`;
  const hrs = Math.round(mins / 60);
  if (hrs < 48) return `Expires in ${hrs}h`;
  const days = Math.round(hrs / 24);
  if (days <= 60) return `Expires in ${days}d (${formatDate(expiresAt)})`;
  return `Expires ${formatDate(expiresAt)}`;
}

function formatAccessesLabel(share: ShareSummary): string {
  if (share.maxAccesses === null) {
    return `${share.accessCount} access${share.accessCount === 1 ? "" : "es"} · Unlimited`;
  }
  return `${share.accessCount} / ${share.maxAccesses} access${share.maxAccesses === 1 ? "" : "es"}`;
}

function closeShareModal(): void {
  state.shareModalOpen = false;
  shareModal?.classList.add("hidden");
}

function openShareResultModal(share: ShareSummary, shareUrl: string, onChanged?: () => void): void {
  if (!shareModal || !shareDialog) return;
  state.shareModalOpen = true;
  shareModal.classList.remove("hidden");

  const qrSvg = buildQrSvg(shareUrl);
  const canNativeShare = typeof navigator !== "undefined" && typeof navigator.share === "function";
  const modeLabel = share.mode === "download" ? "Direct download" : "Consult & Download";
  const statusClass =
    share.status === "active"
      ? "share-status-active"
      : share.status === "exhausted"
        ? "share-status-warn"
        : "share-status-expired";
  const statusLabel =
    share.status === "active" ? "Active" : share.status === "exhausted" ? "Limit reached" : "Expired";

  shareDialog.innerHTML = `
    <div class="share-dialog-head">
      <div>
        <h2 class="share-dialog-title">${escapeHtml(share.label || share.name)}</h2>
        <div class="share-dialog-sub">${escapeHtml(share.path)}</div>
      </div>
      <button type="button" class="icon-btn" id="btn-close-share-modal" aria-label="Close">✕</button>
    </div>

    <div class="share-result-body">
      <div class="share-qr-card" id="share-qr-card">${qrSvg}</div>

      <div class="share-url-row">
        <input type="text" class="share-url-input" id="share-url-input" value="${escapeHtml(shareUrl)}" readonly />
        <button type="button" class="btn btn-primary" id="btn-copy-share-url">Copy</button>
      </div>

      <div class="share-meta-pills">
        <span class="share-pill ${statusClass}">${statusLabel}</span>
        <span class="share-pill">${share.type === "folder" ? "Folder" : "File"} · ${modeLabel}</span>
        <span class="share-pill">${escapeHtml(formatExpiryLabel(share.expiresAt))}</span>
        <span class="share-pill">${escapeHtml(formatAccessesLabel(share))}</span>
      </div>

      <div class="share-result-actions">
        ${
          canNativeShare
            ? `<button type="button" class="btn btn-primary" id="btn-native-share">Share link…</button>`
            : ""
        }
        <button type="button" class="btn" id="btn-download-qr">Download card (PNG)</button>
        <a class="btn" href="${escapeHtml(shareUrl)}" target="_blank" rel="noopener">${
          share.maxAccesses !== null ? "Open (uses 1 access)" : "Open link"
        }</a>
        <button type="button" class="btn btn-danger" id="btn-revoke-this-share">Revoke</button>
      </div>

      <div class="share-result-foot">
        <button type="button" class="share-text-link" id="btn-goto-all-shares">Manage all shared links →</button>
      </div>
    </div>
  `;

  document.getElementById("btn-close-share-modal")?.addEventListener("click", closeShareModal);

  const urlInput = document.getElementById("share-url-input") as HTMLInputElement | null;
  urlInput?.addEventListener("focus", () => urlInput.select());

  document.getElementById("btn-copy-share-url")?.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(shareUrl);
      showToast("Share link copied");
    } catch {
      urlInput?.select();
      showToast("Select and copy the URL");
    }
  });

  document.getElementById("btn-native-share")?.addEventListener("click", async () => {
    try {
      await navigator.share({
        title: share.label || share.name,
        url: shareUrl,
      });
    } catch {}
  });

  document.getElementById("btn-download-qr")?.addEventListener("click", async (ev) => {
    const btn = ev.currentTarget as HTMLButtonElement;
    btn.disabled = true;
    try {
      const badgeParts = [
        share.type === "folder" ? "Shared folder" : "Shared file",
        formatExpiryLabel(share.expiresAt),
      ];
      if (share.maxAccesses !== null) {
        badgeParts.push(`Max ${share.maxAccesses} access${share.maxAccesses === 1 ? "" : "es"}`);
      }
      const pngBlob = await buildShareCardPng({
        url: shareUrl,
        title: share.label || share.name,
        siteTitle: state.config?.siteTitle || "Kista",
        badgeText: badgeParts.join(" · "),
      });
      const safeName = (share.label || share.name).replace(/[^a-zA-Z0-9._-]+/g, "_");
      const filename = `kista-share-${safeName}.png`;

      // On mobile devices supporting file sharing, offer direct OS share sheet with fallback to download
      const file = new File([pngBlob], filename, { type: "image/png" });
      if (
        typeof navigator !== "undefined" &&
        typeof navigator.canShare === "function" &&
        navigator.canShare({ files: [file] }) &&
        /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent || "")
      ) {
        try {
          await navigator.share({
            title: share.label || share.name,
            files: [file],
          });
          return;
        } catch (err) {
          if ((err as { name?: string })?.name === "AbortError") return;
        }
      }

      const u = URL.createObjectURL(pngBlob);
      const a = document.createElement("a");
      a.href = u;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(u), 5000);
      showToast("Saved QR card PNG");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to generate PNG", 4000);
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById("btn-revoke-this-share")?.addEventListener("click", async (ev) => {
    const btn = ev.currentTarget as HTMLButtonElement;
    btn.disabled = true;
    try {
      await apiFetch(`/api/shares/${encodeURIComponent(share.token)}`, { method: "DELETE" });
      showToast("Share link revoked");
      closeShareModal();
      onChanged?.();
    } catch (err) {
      btn.disabled = false;
      showToast(err instanceof Error ? err.message : "Failed to revoke share", 4000);
    }
  });

  document.getElementById("btn-goto-all-shares")?.addEventListener("click", () => {
    closeShareModal();
    navigateTo("shares");
  });
}

function openShareModal(path: string, type: "file" | "folder"): void {
  if (GUEST_SHARE || !shareModal || !shareDialog) return;
  state.shareModalOpen = true;
  shareModal.classList.remove("hidden");

  const name = path.split("/").pop() || path;
  let selectedMode: "view" | "download" = "view";
  let selectedExpiry = "0"; // "0" permanent | seconds | "custom"
  let selectedLimit = "0";  // "0" unlimited | count | "custom"

  shareDialog.innerHTML = `
    <div class="share-dialog-head">
      <div>
        <h2 class="share-dialog-title">Share ${type === "folder" ? "folder" : "file"}</h2>
        <div class="share-dialog-sub">${escapeHtml(path)}</div>
      </div>
      <button type="button" class="icon-btn" id="btn-close-share-modal" aria-label="Close">✕</button>
    </div>

    <form class="share-form" id="share-create-form">
      <div class="share-field">
        <label class="share-label">Guest experience</label>
        <div class="share-mode-grid">
          <button type="button" class="share-mode-card active" data-smode="view">
            <strong>Consult &amp; Download</strong>
            <span>${
              type === "folder"
                ? "Browse folder, gallery, preview files &amp; download .zip"
                : "Built-in viewer (PDF, EPUB, Markdown, image…) + Download"
            }</span>
          </button>
          <button type="button" class="share-mode-card" data-smode="download">
            <strong>Direct Download</strong>
            <span>${type === "folder" ? "Starts streaming .zip immediately" : "Downloads file immediately"}</span>
          </button>
        </div>
      </div>

      <div class="share-field">
        <label class="share-label">Expiration</label>
        <div class="share-chip-row" id="share-expiry-chips">
          <button type="button" class="share-chip active" data-exp="0">Permanent</button>
          <button type="button" class="share-chip" data-exp="3600">1 hour</button>
          <button type="button" class="share-chip" data-exp="86400">24 hours</button>
          <button type="button" class="share-chip" data-exp="604800">7 days</button>
          <button type="button" class="share-chip" data-exp="2592000">30 days</button>
          <button type="button" class="share-chip" data-exp="custom">Custom…</button>
        </div>
        <div class="share-custom-row hidden" id="share-expiry-custom">
          <input type="number" id="share-expiry-num" min="1" max="3650" value="3" class="share-input" style="width:90px" />
          <select id="share-expiry-unit" class="filter-select">
            <option value="3600">hours</option>
            <option value="86400" selected>days</option>
          </select>
        </div>
      </div>

      <div class="share-field">
        <label class="share-label">Access limit <span class="share-hint">(1 visit = 1 open, browsing stays active)</span></label>
        <div class="share-chip-row" id="share-limit-chips">
          <button type="button" class="share-chip active" data-lim="0">Unlimited</button>
          <button type="button" class="share-chip" data-lim="1">1</button>
          <button type="button" class="share-chip" data-lim="3">3</button>
          <button type="button" class="share-chip" data-lim="5">5</button>
          <button type="button" class="share-chip" data-lim="10">10</button>
          <button type="button" class="share-chip" data-lim="custom">Custom…</button>
        </div>
        <div class="share-custom-row hidden" id="share-limit-custom">
          <input type="number" id="share-limit-num" min="1" max="10000" value="3" class="share-input" style="width:110px" />
          <span class="dir-meta">maximum accesses</span>
        </div>
      </div>

      <div class="share-field">
        <label class="share-label" for="share-label-input">Label <span class="share-hint">(optional, shown in Shares list &amp; guest header)</span></label>
        <input type="text" id="share-label-input" class="share-input" placeholder="${escapeHtml(name)}" maxlength="120" autocomplete="off" />
      </div>

      <div class="share-form-error hidden" id="share-form-error"></div>

      <div class="share-form-actions">
        <button type="button" class="btn" id="btn-cancel-share">Cancel</button>
        <button type="submit" class="btn btn-primary" id="btn-submit-share">${SHARE_SVG}<span>Create share link</span></button>
      </div>
    </form>
  `;

  document.getElementById("btn-close-share-modal")?.addEventListener("click", closeShareModal);
  document.getElementById("btn-cancel-share")?.addEventListener("click", closeShareModal);

  shareDialog.querySelectorAll<HTMLButtonElement>("[data-smode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      selectedMode = btn.dataset.smode === "download" ? "download" : "view";
      shareDialog.querySelectorAll("[data-smode]").forEach((b) => b.classList.toggle("active", b === btn));
    });
  });

  const expCustom = document.getElementById("share-expiry-custom") as HTMLElement;
  shareDialog.querySelectorAll<HTMLButtonElement>("[data-exp]").forEach((btn) => {
    btn.addEventListener("click", () => {
      selectedExpiry = btn.dataset.exp || "0";
      shareDialog.querySelectorAll("[data-exp]").forEach((b) => b.classList.toggle("active", b === btn));
      expCustom.classList.toggle("hidden", selectedExpiry !== "custom");
    });
  });

  const limCustom = document.getElementById("share-limit-custom") as HTMLElement;
  shareDialog.querySelectorAll<HTMLButtonElement>("[data-lim]").forEach((btn) => {
    btn.addEventListener("click", () => {
      selectedLimit = btn.dataset.lim || "0";
      shareDialog.querySelectorAll("[data-lim]").forEach((b) => b.classList.toggle("active", b === btn));
      limCustom.classList.toggle("hidden", selectedLimit !== "custom");
    });
  });

  document.getElementById("share-create-form")?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const errEl = document.getElementById("share-form-error") as HTMLElement;
    const submitBtn = document.getElementById("btn-submit-share") as HTMLButtonElement;
    errEl.classList.add("hidden");

    let expiresInSeconds: number | null = null;
    if (selectedExpiry === "custom") {
      const n = Number((document.getElementById("share-expiry-num") as HTMLInputElement).value);
      const unit = Number((document.getElementById("share-expiry-unit") as HTMLSelectElement).value);
      if (!Number.isFinite(n) || n < 1) {
        errEl.textContent = "Please enter a valid expiration duration.";
        errEl.classList.remove("hidden");
        return;
      }
      expiresInSeconds = Math.round(n * unit);
    } else if (Number(selectedExpiry) > 0) {
      expiresInSeconds = Number(selectedExpiry);
    }

    let maxAccesses: number | null = null;
    if (selectedLimit === "custom") {
      const n = Math.floor(Number((document.getElementById("share-limit-num") as HTMLInputElement).value));
      if (!Number.isFinite(n) || n < 1) {
        errEl.textContent = "Please enter a valid access limit.";
        errEl.classList.remove("hidden");
        return;
      }
      maxAccesses = n;
    } else if (Number(selectedLimit) > 0) {
      maxAccesses = Number(selectedLimit);
    }

    const label = (document.getElementById("share-label-input") as HTMLInputElement).value.trim();

    submitBtn.disabled = true;
    try {
      const res = await apiFetch<{ share: ShareSummary; url: string }>("/api/shares", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          path,
          type,
          mode: selectedMode,
          expiresInSeconds,
          maxAccesses,
          label: label || undefined,
        }),
      });
      openShareResultModal(res.share, res.url);
    } catch (err) {
      submitBtn.disabled = false;
      errEl.textContent = err instanceof Error ? err.message : "Failed to create share link";
      errEl.classList.remove("hidden");
    }
  });
}

async function renderSharesView(): Promise<void> {
  if (GUEST_SHARE) return;
  mainArea.innerHTML = `<div class="loading-state">Loading shared links…</div>`;

  let shares: ShareSummary[] = [];
  try {
    const res = await apiFetch<{ shares: ShareSummary[] }>("/api/shares");
    shares = res.shares;
  } catch (err) {
    mainArea.innerHTML = `<div class="empty-state"><strong>Could not load shared links</strong>${escapeHtml(
      err instanceof Error ? err.message : String(err)
    )}</div>`;
    return;
  }

  const activeCount = shares.filter((s) => s.status === "active").length;
  const inactiveCount = shares.length - activeCount;

  const listHtml =
    shares.length === 0
      ? `<div class="empty-state"><strong>No shared links yet</strong>Open any file or folder and click <strong>Share</strong> to generate a link &amp; QR code.</div>`
      : `<div class="shares-list">${shares
          .map((s) => {
            const statusClass =
              s.status === "active"
                ? "share-status-active"
                : s.status === "exhausted"
                  ? "share-status-warn"
                  : "share-status-expired";
            const statusLabel =
              s.status === "active" ? "Active" : s.status === "exhausted" ? "Limit reached" : "Expired";
            const targetHref = pageUrl(s.type === "folder" ? "browse" : "file", s.path);
            return `<div class="share-card ${s.status !== "active" ? "is-inactive" : ""}" data-share-token="${escapeHtml(
              s.token
            )}">
              <div class="share-card-main">
                <div class="share-card-top">
                  ${iconForEntry(s.type, s.type === "file" ? getCategory(s.path) : undefined)}
                  <strong class="share-card-title">${escapeHtml(s.label || s.name)}</strong>
                  <span class="share-pill ${statusClass}">${statusLabel}</span>
                </div>
                <a class="share-card-path" href="${targetHref}" data-share-nav-type="${s.type}" data-share-nav-path="${escapeHtml(
              s.path
            )}">${escapeHtml(s.path)}</a>
                <div class="share-meta-pills">
                  <span class="share-pill">${s.mode === "download" ? "Direct download" : "Consult & Download"}</span>
                  <span class="share-pill">${escapeHtml(formatExpiryLabel(s.expiresAt))}</span>
                  <span class="share-pill">${escapeHtml(formatAccessesLabel(s))}</span>
                  ${
                    s.lastAccessedAt
                      ? `<span class="share-pill">Last used ${formatDate(s.lastAccessedAt)}</span>`
                      : `<span class="share-pill">Created ${formatDate(s.createdAt)}</span>`
                  }
                </div>
              </div>
              <div class="share-card-actions">
                <button type="button" class="btn" data-share-copy="${escapeHtml(s.token)}">Copy</button>
                <button type="button" class="btn" data-share-qr="${escapeHtml(s.token)}">QR</button>
                <button type="button" class="btn btn-danger" data-share-revoke="${escapeHtml(s.token)}">Revoke</button>
              </div>
            </div>`;
          })
          .join("")}</div>`;

  mainArea.innerHTML = `
    <div class="dir-header">
      <div class="dir-title-group">
        <h1 class="dir-title">Shared Links</h1>
        <span class="dir-meta">${activeCount} active${inactiveCount ? ` · ${inactiveCount} inactive` : ""}</span>
      </div>
      <div class="dir-actions">
        ${
          inactiveCount > 0
            ? `<button type="button" class="btn" id="btn-purge-shares">Purge inactive (${inactiveCount})</button>`
            : ""
        }
        <button type="button" class="icon-btn" id="btn-refresh-shares" title="Refresh">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>
        </button>
      </div>
    </div>
    ${listHtml}
  `;

  document.getElementById("btn-refresh-shares")?.addEventListener("click", () => renderSharesView());
  document.getElementById("btn-purge-shares")?.addEventListener("click", async () => {
    try {
      const res = await apiFetch<{ purged: number }>("/api/shares?expired=1", { method: "DELETE" });
      showToast(`Purged ${res.purged} inactive share${res.purged === 1 ? "" : "s"}`);
      renderSharesView();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to purge shares", 4000);
    }
  });

  mainArea.querySelectorAll<HTMLAnchorElement>("[data-share-nav-path]").forEach((a) => {
    a.addEventListener("click", (ev) => {
      if (ev.metaKey || ev.ctrlKey) return;
      ev.preventDefault();
      navigateTo(
        a.dataset.shareNavType === "folder" ? "browse" : "file",
        a.dataset.shareNavPath || ""
      );
    });
  });

  mainArea.querySelectorAll<HTMLButtonElement>("[data-share-copy]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const url = shareUrlForToken(btn.dataset.shareCopy || "");
      try {
        await navigator.clipboard.writeText(url);
        showToast("Share link copied");
      } catch {
        showToast(url, 4000);
      }
    });
  });

  mainArea.querySelectorAll<HTMLButtonElement>("[data-share-qr]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const token = btn.dataset.shareQr || "";
      const found = shares.find((x) => x.token === token);
      if (found) openShareResultModal(found, shareUrlForToken(token), () => renderSharesView());
    });
  });

  mainArea.querySelectorAll<HTMLButtonElement>("[data-share-revoke]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const token = btn.dataset.shareRevoke || "";
      btn.disabled = true;
      try {
        await apiFetch(`/api/shares/${encodeURIComponent(token)}`, { method: "DELETE" });
        showToast("Share link revoked");
        renderSharesView();
      } catch (err) {
        btn.disabled = false;
        showToast(err instanceof Error ? err.message : "Failed to revoke share", 4000);
      }
    });
  });
}

// --- Deep Search Modal ---
let searchDebounceTimer: number | undefined;

function openSearchModal(initialQuery?: string): void {
  if (GUEST_SHARE || !searchModal || !searchInput) return;
  state.searchOpen = true;
  searchModal.classList.remove("hidden");
  updateNavActiveStates();

  if (state.currentFolder && !isInTrash(state.currentFolder)) {
    if (searchScopeWrap) searchScopeWrap.style.display = "inline-flex";
    const shortFolder = state.currentFolder.split("/").pop() || state.currentFolder;
    if (searchScopeLabel) searchScopeLabel.textContent = `In "${shortFolder}"`;
  } else {
    if (searchScopeWrap) searchScopeWrap.style.display = "none";
    state.searchInFolder = false;
    if (searchScopeCheck) searchScopeCheck.checked = false;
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
  searchModal?.classList.add("hidden");
  updateNavActiveStates();
}

async function renderSearchEmptyHelp(): Promise<void> {
  if (!searchMetaEl || !searchResultsEl || !searchInput) return;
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
  if (!searchInput) return;
  clearTimeout(searchDebounceTimer);
  const q = searchInput.value.trim();
  if (!q && state.searchType === "all") {
    renderSearchEmptyHelp();
    return;
  }
  searchDebounceTimer = window.setTimeout(executeSearchNow, 180);
}

async function executeSearchNow(): Promise<void> {
  if (!searchInput || !searchMetaEl || !searchResultsEl) return;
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
  if (!searchResultsEl) return;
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

// --- Lightbox & Slideshow ---
interface LightboxItem {
  src: string;
  caption: string;
  downloadUrl?: string;
}

const lbState = {
  items: [] as LightboxItem[],
  index: 0,
  playing: false,
  timer: undefined as number | undefined,
  touchStartX: 0,
};

function renderLightboxSlide(): void {
  const item = lbState.items[lbState.index];
  if (!item) return;
  lightboxImg.src = item.src;
  lightboxImg.alt = item.caption;
  lightboxCaption.textContent = item.caption;

  const multi = lbState.items.length > 1;
  lightboxCounter.textContent = multi ? `${lbState.index + 1} / ${lbState.items.length}` : "";
  lightboxPrev.classList.toggle("hidden", !multi);
  lightboxNext.classList.toggle("hidden", !multi);
  lightboxSlideshow.classList.toggle("hidden", !multi);
  lightboxSlideshow.classList.toggle("active", lbState.playing);
  lightboxSlideshow.textContent = lbState.playing ? "⏸ Pause" : "▶ Slideshow";

  if (item.downloadUrl) {
    lightboxDownload.href = item.downloadUrl;
    lightboxDownload.classList.remove("hidden");
  } else {
    lightboxDownload.classList.add("hidden");
  }
}

function stopSlideshow(): void {
  lbState.playing = false;
  clearInterval(lbState.timer);
  lbState.timer = undefined;
  lightboxSlideshow.classList.remove("active");
  lightboxSlideshow.textContent = "▶ Slideshow";
}

function startSlideshow(): void {
  if (lbState.items.length <= 1) return;
  stopSlideshow();
  lbState.playing = true;
  lightboxSlideshow.classList.add("active");
  lightboxSlideshow.textContent = "⏸ Pause";
  lbState.timer = window.setInterval(() => {
    stepLightbox(1);
  }, 4000);
}

function toggleSlideshow(): void {
  if (lbState.playing) stopSlideshow();
  else startSlideshow();
}

function stepLightbox(delta: number): void {
  if (lbState.items.length <= 1) return;
  lbState.index = (lbState.index + delta + lbState.items.length) % lbState.items.length;
  renderLightboxSlide();
}

function toggleLightboxFullscreen(): void {
  if (document.fullscreenElement) {
    document.exitFullscreen().catch(() => {});
  } else {
    lightbox.requestFullscreen?.().catch(() => {});
  }
}

function openLightboxGallery(items: LightboxItem[], startIndex = 0, autoPlay = false): void {
  if (items.length === 0) return;
  stopSlideshow();
  lbState.items = items;
  lbState.index = Math.max(0, Math.min(items.length - 1, startIndex));
  lightbox.classList.remove("hidden");
  renderLightboxSlide();
  if (autoPlay) startSlideshow();
}

function openLightbox(src: string, caption: string): void {
  openLightboxGallery([{ src, caption }], 0, false);
}

function closeLightbox(): void {
  stopSlideshow();
  if (document.fullscreenElement === lightbox) {
    document.exitFullscreen().catch(() => {});
  }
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
btnToggleSidebar?.addEventListener("click", toggleSidebar);
sidebarBackdrop.addEventListener("click", closeMobileSidebar);
window.addEventListener("resize", applySidebarState);

brandLink.addEventListener("click", (ev) => {
  if (GUEST_SHARE) {
    if (GUEST_SHARE.type === "folder") {
      ev.preventDefault();
      navigateTo("browse", "");
    }
    return;
  }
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

btnOpenSearch?.addEventListener("click", () => openSearchModal());
btnCloseSearch?.addEventListener("click", () => closeSearchModal());
searchModal?.addEventListener("click", (ev) => {
  if (ev.target === searchModal) closeSearchModal();
});
shareModal?.addEventListener("click", (ev) => {
  if (ev.target === shareModal) closeShareModal();
});

btnPins?.addEventListener("click", () => navigateTo("pins"));
btnShares?.addEventListener("click", () => navigateTo("shares"));
btnTrash?.addEventListener("click", () => {
  const tp = state.config?.trashPrefix || "_trash";
  navigateTo("browse", tp);
});
btnTheme.addEventListener("click", toggleTheme);

mobileNav?.querySelectorAll<HTMLButtonElement>(".mobile-nav-btn").forEach((btn) => {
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
    } else if (nav === "shares") {
      closeSearchModal();
      navigateTo("shares");
    } else if (nav === "trash") {
      closeSearchModal();
      navigateTo("browse", state.config?.trashPrefix || "_trash");
    }
  });
});

searchInput?.addEventListener("input", scheduleSearch);

searchModeGroup?.querySelectorAll<HTMLButtonElement>(".seg-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    state.searchMode = (btn.dataset.mode as "all" | "files" | "text" | "tags") || "all";
    searchModeGroup.querySelectorAll(".seg-btn").forEach((b) => b.classList.toggle("active", b === btn));
    if (searchInput?.value.trim()) executeSearchNow();
  });
});

searchTypeSelect?.addEventListener("change", () => {
  state.searchType = searchTypeSelect.value;
  executeSearchNow();
});

searchScopeCheck?.addEventListener("change", () => {
  state.searchInFolder = searchScopeCheck.checked;
  if (searchInput?.value.trim() || state.searchType !== "all") executeSearchNow();
});

searchTrashCheck?.addEventListener("change", () => {
  state.searchTrash = searchTrashCheck.checked;
  if (searchInput?.value.trim() || state.searchType !== "all") executeSearchNow();
});

searchRegexCheck?.addEventListener("change", () => {
  state.searchRegex = searchRegexCheck.checked;
  if (searchInput?.value.trim()) executeSearchNow();
});

lightboxClose.addEventListener("click", closeLightbox);
lightboxPrev.addEventListener("click", () => stepLightbox(-1));
lightboxNext.addEventListener("click", () => stepLightbox(1));
lightboxSlideshow.addEventListener("click", toggleSlideshow);
lightboxFullscreen.addEventListener("click", toggleLightboxFullscreen);
lightboxStage.addEventListener("click", (ev) => {
  if (ev.target === lightboxStage) closeLightbox();
});
lightboxStage.addEventListener(
  "touchstart",
  (ev) => {
    lbState.touchStartX = ev.touches[0]?.clientX ?? 0;
  },
  { passive: true }
);
lightboxStage.addEventListener(
  "touchend",
  (ev) => {
    const endX = ev.changedTouches[0]?.clientX ?? 0;
    const dx = endX - lbState.touchStartX;
    if (Math.abs(dx) > 48) {
      stepLightbox(dx < 0 ? 1 : -1);
    }
  },
  { passive: true }
);

document.addEventListener("keydown", (ev) => {
  if (!GUEST_SHARE && (ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "k") {
    ev.preventDefault();
    if (state.searchOpen) closeSearchModal();
    else openSearchModal();
    return;
  }

  if (!GUEST_SHARE && (ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "b") {
    ev.preventDefault();
    toggleSidebar();
    return;
  }

  const lightboxVisible = !lightbox.classList.contains("hidden");
  if (lightboxVisible) {
    if (ev.key === "Escape") {
      closeLightbox();
      return;
    }
    if (ev.key === "ArrowLeft") {
      ev.preventDefault();
      stepLightbox(-1);
      return;
    }
    if (ev.key === "ArrowRight") {
      ev.preventDefault();
      stepLightbox(1);
      return;
    }
    if (ev.key === " ") {
      ev.preventDefault();
      toggleSlideshow();
      return;
    }
    if (ev.key.toLowerCase() === "f") {
      ev.preventDefault();
      toggleLightboxFullscreen();
      return;
    }
  }

  if (ev.key === "Escape") {
    if (state.shareModalOpen) {
      closeShareModal();
      return;
    }
    if (state.searchOpen) {
      closeSearchModal();
      return;
    }
    if (state.mobileSidebarOpen) {
      closeMobileSidebar();
      return;
    }
  }

  if (state.searchOpen && state.searchHits.length > 0) {
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      state.searchSelectedIdx = Math.min(state.searchHits.length - 1, state.searchSelectedIdx + 1);
      paintSearchResults();
      searchResultsEl?.querySelector(".search-hit.selected")?.scrollIntoView({ block: "nearest" });
      return;
    }
    if (ev.key === "ArrowUp") {
      ev.preventDefault();
      state.searchSelectedIdx = Math.max(0, state.searchSelectedIdx - 1);
      paintSearchResults();
      searchResultsEl?.querySelector(".search-hit.selected")?.scrollIntoView({ block: "nearest" });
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
  if (
    !GUEST_SHARE &&
    ev.key === "/" &&
    !state.searchOpen &&
    !state.shareModalOpen &&
    tag !== "input" &&
    tag !== "textarea" &&
    tag !== "select"
  ) {
    ev.preventDefault();
    openSearchModal();
    return;
  }

  // Left/Right arrows navigate images in image viewer
  if (!state.searchOpen && !state.shareModalOpen && state.view === "file" && getCategory(state.currentPath) === "image") {
    if (ev.key === "ArrowLeft") document.getElementById("btn-img-prev")?.click();
    if (ev.key === "ArrowRight") document.getElementById("btn-img-next")?.click();
  }
});

window.addEventListener("popstate", readRouteFromUrl);

// --- Bootstrap ---
async function boot(): Promise<void> {
  if (GUEST_SHARE) {
    applySidebarState();
    const pill = document.getElementById("share-guest-pill");
    if (pill) {
      pill.textContent = GUEST_SHARE.expiresAt
        ? formatExpiryLabel(GUEST_SHARE.expiresAt)
        : `Shared ${GUEST_SHARE.type}`;
    }
    readRouteFromUrl();
    return;
  }

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  }

  applySidebarState();

  try {
    state.config = await apiFetch<ConfigData>("/api/config");
    document.title = state.config.siteTitle;
  } catch {
    state.config = {
      siteTitle: "Kista",
      trashPrefix: "_trash",
      maxZipBytes: 536870912,
      maxZipFiles: 2000,
      enableShares: true,
      userEmail: null,
      stats: null,
      indexGeneratedAt: null,
    };
  }

  // Preload root folders in background for instant persistent sidebar navigation
  fetchDirectoryEntries("").catch(() => {});

  readRouteFromUrl();
}

boot();
