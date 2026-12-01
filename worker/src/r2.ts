import type { DirectoryEntry, FileCategory, KistaConfig } from "./types.js";

const MIME_BY_EXT: Record<string, string> = {
  // Markdown & text
  md: "text/markdown; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  log: "text/plain; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  tsv: "text/tab-separated-values; charset=utf-8",
  json: "application/json; charset=utf-8",
  yaml: "text/yaml; charset=utf-8",
  yml: "text/yaml; charset=utf-8",
  toml: "text/plain; charset=utf-8",
  ini: "text/plain; charset=utf-8",
  cfg: "text/plain; charset=utf-8",
  conf: "text/plain; charset=utf-8",
  xml: "application/xml; charset=utf-8",
  opf: "application/xml; charset=utf-8",
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  scss: "text/plain; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  ts: "text/plain; charset=utf-8",
  jsx: "text/plain; charset=utf-8",
  tsx: "text/plain; charset=utf-8",
  py: "text/plain; charset=utf-8",
  sh: "text/plain; charset=utf-8",
  bash: "text/plain; charset=utf-8",
  zsh: "text/plain; charset=utf-8",
  sql: "text/plain; charset=utf-8",
  go: "text/plain; charset=utf-8",
  rs: "text/plain; charset=utf-8",
  c: "text/plain; charset=utf-8",
  cpp: "text/plain; charset=utf-8",
  h: "text/plain; charset=utf-8",
  java: "text/plain; charset=utf-8",
  rb: "text/plain; charset=utf-8",
  php: "text/plain; charset=utf-8",
  lua: "text/plain; charset=utf-8",
  asc: "text/plain; charset=utf-8",
  org: "text/plain; charset=utf-8",
  rst: "text/plain; charset=utf-8",
  tex: "text/plain; charset=utf-8",
  // Documents
  pdf: "application/pdf",
  epub: "application/epub+zip",
  mobi: "application/x-mobipocket-ebook",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  odt: "application/vnd.oasis.opendocument.text",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  // Images
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  svg: "image/svg+xml",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  tif: "image/tiff",
  tiff: "image/tiff",
  heic: "image/heic",
  // Audio / Video
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  m4a: "audio/mp4",
  flac: "audio/flac",
  aac: "audio/aac",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  mkv: "video/x-matroska",
  // Archives
  zip: "application/zip",
  tar: "application/x-tar",
  gz: "application/gzip",
  tgz: "application/gzip",
  bz2: "application/x-bzip2",
  xz: "application/x-xz",
  zst: "application/zstd",
  "7z": "application/x-7z-compressed",
  rar: "application/vnd.rar",
};

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif", "svg", "avif", "bmp", "ico", "tif", "tiff"]);
const DOC_EXTS = new Set(["pdf", "epub", "mobi", "azw3", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt", "ods", "rtf"]);
const CODE_EXTS = new Set([
  "txt", "json", "yaml", "yml", "toml", "ini", "cfg", "conf", "sh", "bash", "zsh",
  "py", "js", "mjs", "ts", "jsx", "tsx", "html", "htm", "css", "scss", "sql",
  "csv", "tsv", "xml", "opf", "org", "rst", "tex", "go", "rs", "c", "cpp", "h",
  "java", "rb", "php", "lua", "log", "asc", "env", "gitignore", "dockerfile",
]);
const MEDIA_EXTS = new Set(["mp3", "wav", "ogg", "m4a", "flac", "aac", "mp4", "webm", "mov", "mkv"]);
const ARCHIVE_EXTS = new Set(["zip", "tar", "gz", "tgz", "bz2", "xz", "zst", "7z", "rar", "dmg", "iso"]);

export function getExtension(path: string): string {
  const name = path.split("/").pop() ?? path;
  const idx = name.lastIndexOf(".");
  if (idx <= 0 || idx === name.length - 1) return "";
  return name.slice(idx + 1).toLowerCase();
}

export function getFileCategory(path: string): FileCategory {
  const ext = getExtension(path);
  if (ext === "md" || ext === "markdown") return "md";
  if (IMAGE_EXTS.has(ext)) return "image";
  if (DOC_EXTS.has(ext)) return "doc";
  if (CODE_EXTS.has(ext)) return "code";
  if (MEDIA_EXTS.has(ext)) return "media";
  if (ARCHIVE_EXTS.has(ext)) return "archive";
  return "other";
}

export function guessContentType(key: string, stored?: string): string {
  const ext = getExtension(key);
  if (ext && MIME_BY_EXT[ext]) {
    return MIME_BY_EXT[ext]!;
  }
  if (stored && stored !== "application/octet-stream") {
    return stored;
  }
  return "application/octet-stream";
}

export function sanitizeKey(raw: string): string | null {
  let key = raw.replace(/^\/+/, "");
  if (key.includes("\0")) return null;
  const segments = key.split("/");
  for (const seg of segments) {
    if (seg === "..") return null;
  }
  return key;
}

export function isMetaPath(key: string, config: KistaConfig): boolean {
  if (!config.metaPrefix) return false;
  return key === config.metaPrefix || key.startsWith(`${config.metaPrefix}/`);
}

export function isTrashPath(key: string, config: KistaConfig): boolean {
  if (!config.trashPrefix) return false;
  return key === config.trashPrefix || key.startsWith(`${config.trashPrefix}/`);
}

export function encodeContentDisposition(disposition: "inline" | "attachment", filename: string): string {
  const safeAscii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  const encoded = encodeURIComponent(filename).replace(/'/g, "%27");
  return `${disposition}; filename="${safeAscii}"; filename*=UTF-8''${encoded}`;
}

interface CachedDirListing {
  expiresAt: number;
  data: { prefix: string; entries: DirectoryEntry[] };
}

const DIR_CACHE_TTL_MS = 30_000;
const DIR_CACHE_MAX_ENTRIES = 200;
const dirListCache = new Map<string, CachedDirListing>();

export function clearDirectoryCache(): void {
  dirListCache.clear();
}

export async function listDirectory(
  bucket: R2Bucket,
  rawPrefix: string,
  config: KistaConfig,
  bypassCache = false
): Promise<{ prefix: string; entries: DirectoryEntry[] }> {
  const clean = sanitizeKey(rawPrefix);
  if (clean === null) {
    throw new Error("Invalid prefix");
  }
  const prefix = clean ? (clean.endsWith("/") ? clean : `${clean}/`) : "";
  if (isMetaPath(prefix, config)) {
    return { prefix, entries: [] };
  }

  const cacheKey = `${config.trashPrefix}|${prefix}`;
  const now = Date.now();
  if (!bypassCache) {
    const cached = dirListCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cached.data;
    }
  }

  const folders = new Set<string>();
  const files: DirectoryEntry[] = [];

  let cursor: string | undefined;
  let pages = 0;
  do {
    const listed = await bucket.list({
      prefix,
      delimiter: "/",
      limit: 1000,
      cursor,
    });

    for (const dp of listed.delimitedPrefixes) {
      const trimmed = dp.replace(/\/+$/, "");
      if (isMetaPath(trimmed, config)) continue;
      // Hide trash from root browse (accessible via dedicated Trash tab)
      if (!prefix && trimmed === config.trashPrefix) continue;
      folders.add(dp);
    }

    for (const obj of listed.objects) {
      if (obj.key === prefix) continue;
      if (isMetaPath(obj.key, config)) continue;
      const name = obj.key.slice(prefix.length);
      if (!name || name.includes("/")) continue;
      files.push({
        name,
        path: obj.key,
        type: "file",
        size: obj.size,
        uploaded: obj.uploaded.toISOString(),
        ext: getExtension(name),
        category: getFileCategory(name),
      });
    }

    cursor = listed.truncated ? listed.cursor : undefined;
    pages++;
  } while (cursor && pages < 50);

  const folderEntries: DirectoryEntry[] = Array.from(folders)
    .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base", numeric: true }))
    .map((dp) => {
      const cleanPath = dp.replace(/\/+$/, "");
      const name = cleanPath.slice(prefix.length);
      return {
        name,
        path: cleanPath,
        type: "folder",
      };
    });

  files.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true }));

  const result = {
    prefix,
    entries: [...folderEntries, ...files],
  };

  if (dirListCache.size >= DIR_CACHE_MAX_ENTRIES) {
    const oldest = dirListCache.keys().next().value;
    if (oldest !== undefined) dirListCache.delete(oldest);
  }
  dirListCache.set(cacheKey, { expiresAt: Date.now() + DIR_CACHE_TTL_MS, data: result });
  return result;
}

export function parseRangeHeader(
  rangeHeader: string,
  totalSize: number
): { offset: number; length: number; end: number } | null {
  const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!m) return null;
  const startStr = m[1] ?? "";
  const endStr = m[2] ?? "";

  if (startStr === "" && endStr === "") return null;

  let start: number;
  let end: number;

  if (startStr === "") {
    // Suffix range: bytes=-500
    const suffix = Number(endStr);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number(startStr);
    end = endStr === "" ? totalSize - 1 : Math.min(totalSize - 1, Number(endStr));
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= totalSize || end < start) {
    return null;
  }

  return { offset: start, length: end - start + 1, end };
}

export async function serveRawObject(
  request: Request,
  bucket: R2Bucket,
  rawKey: string,
  config: KistaConfig,
  forceDownload: boolean
): Promise<Response> {
  const key = sanitizeKey(rawKey);
  if (!key || isMetaPath(key, config)) {
    return new Response("Not found", { status: 404 });
  }

  const head = await bucket.head(key);
  if (!head) {
    return new Response("Not found", { status: 404 });
  }

  const etag = head.httpEtag;
  const ifNoneMatch = request.headers.get("If-None-Match");
  if (ifNoneMatch && ifNoneMatch === etag && !forceDownload) {
    return new Response(null, {
      status: 304,
      headers: { ETag: etag, "Cache-Control": "private, max-age=60" },
    });
  }

  const contentType = guessContentType(key, head.httpMetadata?.contentType);
  const filename = key.split("/").pop() ?? "file";
  const disposition = forceDownload ? "attachment" : "inline";

  const headers = new Headers();
  headers.set("Content-Type", contentType);
  headers.set("ETag", etag);
  headers.set("Accept-Ranges", "bytes");
  headers.set("Last-Modified", head.uploaded.toUTCString());
  headers.set("Content-Disposition", encodeContentDisposition(disposition, filename));
  headers.set("Cache-Control", "private, max-age=60");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Kista-Size", String(head.size));
  // Prevent stored XSS if someone opens an arbitrary .html or .svg file directly
  if (contentType.startsWith("text/html") || contentType.startsWith("image/svg+xml")) {
    headers.set("Content-Security-Policy", "sandbox");
  }

  if (request.method === "HEAD") {
    headers.set("Content-Length", String(head.size));
    return new Response(null, { status: 200, headers });
  }

  const rangeHeader = request.headers.get("Range");
  if (rangeHeader && head.size > 0) {
    const parsed = parseRangeHeader(rangeHeader, head.size);
    if (!parsed) {
      headers.set("Content-Range", `bytes */${head.size}`);
      return new Response("Range Not Satisfiable", { status: 416, headers });
    }
    const obj = await bucket.get(key, {
      range: { offset: parsed.offset, length: parsed.length },
    });
    if (!obj) {
      return new Response("Not found", { status: 404 });
    }
    headers.set("Content-Range", `bytes ${parsed.offset}-${parsed.end}/${head.size}`);
    headers.set("Content-Length", String(parsed.length));
    return new Response(obj.body, { status: 206, headers });
  }

  const obj = await bucket.get(key);
  if (!obj) {
    return new Response("Not found", { status: 404 });
  }
  headers.set("Content-Length", String(obj.size));
  return new Response(obj.body, { status: 200, headers });
}
