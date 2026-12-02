import { buildShareOgCardPng } from "./og-card.js";
import { isMetaPath, listDirectory, sanitizeKey, serveRawObject } from "./r2.js";
import type {
  DirectoryEntry,
  KistaConfig,
  ShareGuestContext,
  ShareMode,
  ShareRecord,
  ShareStatus,
  ShareSummary,
  ShareTargetType,
} from "./types.js";
import { renderHtml } from "./ui/html.js";
import { serveFolderZip } from "./zip.js";

const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;
const GRANT_TTL_SEC = 4 * 3600; // 4h active browsing window per visit
const DEDUP_WINDOW_MS = 5_000; // Avoid double-counting QR scanner -> browser handoff
const PREVIEW_BOT_RE =
  /WhatsApp|TelegramBot|facebookexternalhit|Facebot|Slackbot|Twitterbot|Discordbot|LinkedInBot|Applebot|Signal|iMessage|Googlebot|bingbot|GSA\/|GoogleApp|Lens|Dalvik|CFNetwork|OkHttp|crawler|spider|preview|unfurl/i;

const textEncoder = new TextEncoder();

function base64UrlEncode(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]!);
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function randomBase64Url(numBytes: number): string {
  const buf = new Uint8Array(numBytes);
  crypto.getRandomValues(buf);
  return base64UrlEncode(buf);
}

function shareKey(config: KistaConfig, token: string): string {
  return `${config.metaPrefix}/shares/${token}.json`;
}

function sharesPrefix(config: KistaConfig): string {
  return `${config.metaPrefix}/shares/`;
}

export function isValidShareToken(token: string): boolean {
  return TOKEN_RE.test(token);
}

export function getShareStatus(share: ShareRecord, nowMs = Date.now()): ShareStatus {
  if (share.expiresAt) {
    const exp = Date.parse(share.expiresAt);
    if (Number.isFinite(exp) && exp <= nowMs) return "expired";
  }
  if (share.maxAccesses !== null && share.accessCount >= share.maxAccesses) {
    return "exhausted";
  }
  return "active";
}

export function toShareSummary(share: ShareRecord, nowMs = Date.now()): ShareSummary {
  const name = share.path.split("/").pop() || share.path;
  return {
    token: share.token,
    path: share.path,
    name,
    type: share.type,
    mode: share.mode,
    label: share.label,
    createdAt: share.createdAt,
    createdBy: share.createdBy ?? null,
    expiresAt: share.expiresAt,
    maxAccesses: share.maxAccesses,
    accessCount: share.accessCount,
    lastAccessedAt: share.lastAccessedAt,
    status: getShareStatus(share, nowMs),
  };
}

async function hmacSign(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, textEncoder.encode(message));
  return base64UrlEncode(new Uint8Array(sig));
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function createSessionGrant(share: ShareRecord, nowMs = Date.now()): Promise<string> {
  const nowSec = Math.floor(nowMs / 1000);
  let expSec = nowSec + GRANT_TTL_SEC;
  if (share.expiresAt) {
    const shareExpSec = Math.floor(Date.parse(share.expiresAt) / 1000);
    if (Number.isFinite(shareExpSec)) {
      expSec = Math.min(expSec, shareExpSec);
    }
  }
  const sig = await hmacSign(share.grantSecret, `${share.token}:${expSec}`);
  return `${expSec}.${sig}`;
}

export async function verifySessionGrant(
  share: ShareRecord,
  grant: string | null | undefined,
  nowMs = Date.now()
): Promise<boolean> {
  if (!grant) return false;
  const dot = grant.indexOf(".");
  if (dot <= 0) return false;
  const expSec = Number(grant.slice(0, dot));
  const sig = grant.slice(dot + 1);
  if (!Number.isFinite(expSec) || !sig) return false;
  if (expSec * 1000 <= nowMs) return false;
  const expected = await hmacSign(share.grantSecret, `${share.token}:${expSec}`);
  return timingSafeEqual(sig, expected);
}

function extractGrantFromRequest(request: Request, token: string): string | null {
  const url = new URL(request.url);
  const fromQuery = url.searchParams.get("g");
  if (fromQuery) return fromQuery;

  const cookieHeader = request.headers.get("Cookie");
  if (!cookieHeader) return null;
  const cookieName = `kista_sg_${token}`;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === cookieName) {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return null;
}

export async function loadShare(
  bucket: R2Bucket,
  config: KistaConfig,
  token: string
): Promise<ShareRecord | null> {
  if (!isValidShareToken(token)) return null;
  const obj = await bucket.get(shareKey(config, token));
  if (!obj) return null;
  try {
    const parsed = (await obj.json()) as ShareRecord;
    if (!parsed || parsed.token !== token || !parsed.path || !parsed.grantSecret) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function saveShare(bucket: R2Bucket, config: KistaConfig, share: ShareRecord): Promise<void> {
  await bucket.put(shareKey(config, share.token), JSON.stringify(share), {
    httpMetadata: { contentType: "application/json; charset=utf-8" },
  });
}

export async function listShares(bucket: R2Bucket, config: KistaConfig): Promise<ShareSummary[]> {
  const prefix = sharesPrefix(config);
  const keys: string[] = [];
  let cursor: string | undefined;
  let pages = 0;

  do {
    const listed = await bucket.list({ prefix, limit: 500, cursor });
    for (const obj of listed.objects) {
      if (obj.key.endsWith(".json")) keys.push(obj.key);
    }
    cursor = listed.truncated ? listed.cursor : undefined;
    pages++;
  } while (cursor && pages < 10);

  const records = await Promise.all(
    keys.map(async (k) => {
      const obj = await bucket.get(k);
      if (!obj) return null;
      try {
        return (await obj.json()) as ShareRecord;
      } catch {
        return null;
      }
    })
  );

  const now = Date.now();
  return records
    .filter((r): r is ShareRecord => Boolean(r && r.token && r.path))
    .sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""))
    .map((r) => toShareSummary(r, now));
}

export interface CreateShareInput {
  path: string;
  type: ShareTargetType;
  mode?: ShareMode;
  expiresInSeconds?: number | null;
  expiresAt?: string | null;
  maxAccesses?: number | null;
  label?: string;
}

export async function createShare(
  bucket: R2Bucket,
  config: KistaConfig,
  input: CreateShareInput,
  createdBy?: string | null
): Promise<{ ok: true; share: ShareSummary } | { ok: false; status: number; error: string }> {
  const cleanPath = sanitizeKey(String(input.path || "").replace(/\/+$/, ""));
  if (!cleanPath || isMetaPath(cleanPath, config)) {
    return { ok: false, status: 400, error: "Invalid share path" };
  }

  const type: ShareTargetType = input.type === "folder" ? "folder" : "file";
  const mode: ShareMode = input.mode === "download" ? "download" : "view";

  // Confirm target actually exists in R2
  if (type === "file") {
    const head = await bucket.head(cleanPath);
    if (!head) return { ok: false, status: 404, error: "File not found" };
  } else {
    const probe = await bucket.list({ prefix: `${cleanPath}/`, limit: 1 });
    if (probe.objects.length === 0 && probe.delimitedPrefixes.length === 0) {
      return { ok: false, status: 404, error: "Folder not found or empty" };
    }
  }

  let expiresAt: string | null = null;
  if (input.expiresAt) {
    const parsed = Date.parse(input.expiresAt);
    if (!Number.isFinite(parsed) || parsed <= Date.now()) {
      return { ok: false, status: 400, error: "Expiration date must be in the future" };
    }
    expiresAt = new Date(parsed).toISOString();
  } else if (typeof input.expiresInSeconds === "number" && input.expiresInSeconds > 0) {
    const clampedSec = Math.min(input.expiresInSeconds, 3650 * 86400);
    expiresAt = new Date(Date.now() + clampedSec * 1000).toISOString();
  }

  let maxAccesses: number | null = null;
  if (input.maxAccesses !== null && input.maxAccesses !== undefined && String(input.maxAccesses) !== "") {
    const n = Math.floor(Number(input.maxAccesses));
    if (!Number.isFinite(n) || n < 1 || n > 1_000_000) {
      return { ok: false, status: 400, error: "Max accesses must be a positive integer" };
    }
    maxAccesses = n;
  }

  const label = typeof input.label === "string" ? input.label.trim().slice(0, 120) : "";

  const record: ShareRecord = {
    token: randomBase64Url(16), // 128-bit URL-safe token
    path: cleanPath,
    type,
    mode,
    ...(label ? { label } : {}),
    createdAt: new Date().toISOString(),
    createdBy: createdBy ?? null,
    expiresAt,
    maxAccesses,
    accessCount: 0,
    lastAccessedAt: null,
    grantSecret: randomBase64Url(32), // 256-bit HMAC key
  };

  await saveShare(bucket, config, record);
  return { ok: true, share: toShareSummary(record) };
}

export async function deleteShare(
  bucket: R2Bucket,
  config: KistaConfig,
  token: string
): Promise<boolean> {
  if (!isValidShareToken(token)) return false;
  const existing = await bucket.head(shareKey(config, token));
  if (!existing) return false;
  await bucket.delete(shareKey(config, token));
  return true;
}

export async function purgeInactiveShares(
  bucket: R2Bucket,
  config: KistaConfig
): Promise<number> {
  const all = await listShares(bucket, config);
  const inactive = all.filter((s) => s.status !== "active");
  await Promise.all(inactive.map((s) => bucket.delete(shareKey(config, s.token))));
  return inactive.length;
}

export function resolveScopedSharePath(
  share: ShareRecord,
  rawRelPath: string,
  config: KistaConfig
): string | null {
  if (share.type === "file") {
    const rel = rawRelPath.replace(/^\/+/, "");
    const fileName = share.path.split("/").pop() || share.path;
    if (!rel || rel === fileName) return share.path;
    return null;
  }

  const cleanedRel = sanitizeKey(rawRelPath.replace(/\/+$/, ""));
  if (cleanedRel === null) return null;
  const full = cleanedRel ? `${share.path}/${cleanedRel}` : share.path;
  if (full !== share.path && !full.startsWith(`${share.path}/`)) return null;
  if (isMetaPath(full, config)) return null;
  return full;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderGuestStatusPage(
  config: KistaConfig,
  status: number,
  heading: string,
  detail: string
): Response {
  const html = `<!doctype html>
<html lang="en" data-theme="dark">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex, nofollow" />
  <title>${escapeHtml(heading)} — ${escapeHtml(config.siteTitle)}</title>
  <link rel="icon" type="image/svg+xml" href="/s/icon.svg" />
  <style>
    :root { color-scheme: dark; }
    body {
      margin: 0; min-height: 100dvh; display: grid; place-items: center;
      background: #0f1115; color: #e8eaef;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif;
      padding: 24px;
    }
    .card {
      max-width: 420px; width: 100%; padding: 28px 24px; text-align: center;
      background: #161920; border: 1px solid #262b36; border-radius: 12px;
    }
    .badge {
      display: inline-block; padding: 3px 9px; border-radius: 99px;
      background: rgba(212,151,90,.14); color: #d4975a;
      font-family: ui-monospace, SFMono-Regular, monospace; font-size: 12px; margin-bottom: 12px;
    }
    h1 { margin: 0 0 8px; font-size: 18px; font-weight: 600; }
    p { margin: 0; font-size: 14px; color: #9aa2b1; line-height: 1.5; }
  </style>
</head>
<body>
  <main class="card">
    <div class="badge">${status} · ${escapeHtml(config.siteTitle)}</div>
    <h1>${escapeHtml(heading)}</h1>
    <p>${escapeHtml(detail)}</p>
  </main>
</body>
</html>`;
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex, nofollow",
    },
  });
}

function isPreviewCrawler(request: Request, isViewMode = true): boolean {
  if (request.method === "HEAD") return true;
  const purpose = (
    request.headers.get("Sec-Purpose") ||
    request.headers.get("Purpose") ||
    request.headers.get("X-Purpose") ||
    request.headers.get("X-Moz") ||
    ""
  ).toLowerCase();
  if (purpose.includes("prefetch") || purpose.includes("prerender") || purpose.includes("preview")) {
    return true;
  }
  const dest = (request.headers.get("Sec-Fetch-Dest") || "").toLowerCase();
  if (isViewMode && dest && dest !== "document" && dest !== "iframe" && dest !== "empty") {
    return true;
  }
  const ua = request.headers.get("User-Agent") || "";
  return PREVIEW_BOT_RE.test(ua);
}

async function computeVisitorHash(request: Request, token: string): Promise<string | null> {
  const ip =
    request.headers.get("CF-Connecting-IP") ||
    request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() ||
    "";
  if (!ip) return null;
  const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(`${token}:${ip}`));
  return base64UrlEncode(new Uint8Array(digest)).slice(0, 16);
}

function renderBotPreviewPage(config: KistaConfig, share: ShareRecord, origin: string): Response {
  const name = share.path.split("/").pop() || share.path;
  const title = share.label || name;
  const modeNote = share.mode === "download" ? "Direct download" : "View & download";
  const expiryNote = share.expiresAt
    ? ` · Expires ${new Date(share.expiresAt).toLocaleDateString("en-US", {
        day: "2-digit",
        month: "short",
        year: "numeric",
      })}`
    : "";
  const description = `Shared ${share.type} via ${config.siteTitle} · ${modeNote}${expiryNote}`;
  const shareUrl = `${origin}/s/${share.token}`;
  const ogImageUrl = `${origin}/s/${share.token}/qr.png`;

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="robots" content="noindex, nofollow" />
  <meta property="og:type" content="website" />
  <meta property="og:site_name" content="${escapeHtml(config.siteTitle)}" />
  <meta property="og:title" content="${escapeHtml(title)}" />
  <meta property="og:description" content="${escapeHtml(description)}" />
  <meta property="og:url" content="${escapeHtml(shareUrl)}" />
  <meta property="og:image" content="${escapeHtml(ogImageUrl)}" />
  <meta property="og:image:type" content="image/png" />
  <meta property="og:image:width" content="960" />
  <meta property="og:image:height" content="504" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${escapeHtml(title)}" />
  <meta name="twitter:description" content="${escapeHtml(description)}" />
  <meta name="twitter:image" content="${escapeHtml(ogImageUrl)}" />
  <title>${escapeHtml(title)} — ${escapeHtml(config.siteTitle)}</title>
</head>
<body><p>${escapeHtml(title)} — ${escapeHtml(description)}</p></body>
</html>`;
  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex, nofollow",
    },
  });
}

async function authorizeSubrequest(
  request: Request,
  bucket: R2Bucket,
  config: KistaConfig,
  token: string
): Promise<{ ok: true; share: ShareRecord } | { ok: false; response: Response }> {
  const share = await loadShare(bucket, config, token);
  if (!share) {
    return { ok: false, response: Response.json({ error: "Share not found" }, { status: 404 }) };
  }

  // Always enforce expiration immediately
  if (share.expiresAt) {
    const exp = Date.parse(share.expiresAt);
    if (Number.isFinite(exp) && exp <= Date.now()) {
      return { ok: false, response: Response.json({ error: "Share has expired" }, { status: 410 }) };
    }
  }

  // Verify signed session grant (required whenever share exists; also prevents scraping sub-endpoints directly)
  const grant = extractGrantFromRequest(request, token);
  const validGrant = await verifySessionGrant(share, grant);
  if (!validGrant) {
    return {
      ok: false,
      response: Response.json({ error: "Session expired — please reopen the share link" }, { status: 403 }),
    };
  }

  return { ok: true, share };
}

export async function handlePublicShareRequest(
  request: Request,
  bucket: R2Bucket,
  config: KistaConfig,
  pathname: string
): Promise<Response> {
  // Expected forms:
  //   /s/<token>
  //   /s/<token>/
  //   /s/<token>/api/list?prefix=...&g=...
  //   /s/<token>/api/zip?prefix=...&g=...
  //   /s/<token>/raw
  //   /s/<token>/raw/<relPath>?g=...
  const rest = pathname.slice("/s/".length);
  const slashIdx = rest.indexOf("/");
  const token = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
  const subPath = slashIdx === -1 ? "" : rest.slice(slashIdx); // starts with "/" or ""

  if (!isValidShareToken(token)) {
    return renderGuestStatusPage(config, 404, "Link not found", "This share link is invalid or has been revoked.");
  }

  // Public OpenGraph QR card PNG (/s/<token>/qr.png) — never consumes an access
  if (subPath === "/qr.png") {
    const share = await loadShare(bucket, config, token);
    if (!share) return new Response("Not Found", { status: 404 });
    const status = getShareStatus(share);
    if (status !== "active") return new Response("Gone", { status: 410 });
    const origin = new URL(request.url).origin;
    const pngBytes = buildShareOgCardPng(`${origin}/s/${share.token}`);
    return new Response(pngBytes as BodyInit, {
      status: 200,
      headers: {
        "Content-Type": "image/png",
        "Cache-Control": "no-store",
        "X-Robots-Tag": "noindex, nofollow",
      },
    });
  }

  // Sub-routes: /api/list, /api/zip, /raw, /raw/...
  if (subPath && subPath !== "/") {
    const auth = await authorizeSubrequest(request, bucket, config, token);
    if (!auth.ok) return auth.response;
    const share = auth.share;
    const url = new URL(request.url);

    if (subPath === "/api/list") {
      if (share.type !== "folder") {
        return Response.json({ error: "Not a folder share" }, { status: 400 });
      }
      const relPrefix = (url.searchParams.get("prefix") ?? "").replace(/^\/+|\/+$/g, "");
      const fullPrefix = resolveScopedSharePath(share, relPrefix, config);
      if (!fullPrefix) {
        return Response.json({ error: "Invalid prefix" }, { status: 400 });
      }
      const fresh = url.searchParams.get("fresh") === "1";
      const listed = await listDirectory(bucket, fullPrefix, config, fresh);

      const basePrefix = `${share.path}/`;
      const strippedEntries: DirectoryEntry[] = listed.entries
        .filter((e) => e.path.startsWith(basePrefix))
        .map((e) => ({
          ...e,
          path: e.path.slice(basePrefix.length),
        }));

      return Response.json(
        {
          prefix: relPrefix ? `${relPrefix}/` : "",
          entries: strippedEntries,
        },
        { headers: { "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow" } }
      );
    }

    if (subPath === "/api/zip") {
      if (share.type !== "folder") {
        return Response.json({ error: "Not a folder share" }, { status: 400 });
      }
      const relPrefix = (url.searchParams.get("prefix") ?? "").replace(/^\/+|\/+$/g, "");
      const fullPrefix = resolveScopedSharePath(share, relPrefix, config);
      if (!fullPrefix) {
        return Response.json({ error: "Invalid prefix" }, { status: 400 });
      }
      const res = await serveFolderZip(bucket, fullPrefix, config);
      const headers = new Headers(res.headers);
      headers.set("X-Robots-Tag", "noindex, nofollow");
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
    }

    if (subPath === "/raw" || subPath.startsWith("/raw/")) {
      let rel = "";
      if (subPath.startsWith("/raw/")) {
        try {
          rel = decodeURIComponent(subPath.slice("/raw/".length));
        } catch {
          return new Response("Bad Request", { status: 400 });
        }
      }
      const fullKey = resolveScopedSharePath(share, rel, config);
      if (!fullKey) {
        return new Response("Not Found", { status: 404 });
      }
      const forceDownload = url.searchParams.get("download") === "1";
      const res = await serveRawObject(request, bucket, fullKey, config, forceDownload);
      const headers = new Headers(res.headers);
      headers.set("X-Robots-Tag", "noindex, nofollow");
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
    }

    return new Response("Not Found", { status: 404 });
  }

  // Entry route: GET/HEAD /s/<token>
  const share = await loadShare(bucket, config, token);
  if (!share) {
    return renderGuestStatusPage(
      config,
      404,
      "Link not found",
      "This share link does not exist or has been revoked by its owner."
    );
  }

  const status = getShareStatus(share);
  if (status === "expired") {
    return renderGuestStatusPage(
      config,
      410,
      "Link expired",
      "This share link has passed its expiration date and is no longer available."
    );
  }

  // Messaging link previews, browser prefetches & HEAD checks never burn a visit
  if (isPreviewCrawler(request, share.mode === "view")) {
    if (status === "exhausted") {
      return renderGuestStatusPage(
        config,
        410,
        "Access limit reached",
        "This share link has reached its maximum number of allowed visits."
      );
    }
    return renderBotPreviewPage(config, share, new URL(request.url).origin);
  }

  // In view mode, if this browser ALREADY holds a valid session grant cookie for this share
  // (e.g. page refresh, tab switch, or PWA/browser handoff), reuse it without burning another access.
  const existingGrant = share.mode === "view" ? extractGrantFromRequest(request, token) : null;
  const hasValidExistingSession =
    existingGrant !== null && (await verifySessionGrant(share, existingGrant));

  if (!hasValidExistingSession) {
    const visitorHash = share.mode === "view" ? await computeVisitorHash(request, token) : null;
    const lastTs = share.lastAccessedAt ? Date.parse(share.lastAccessedAt) : 0;
    const isImmediateDuplicate =
      Boolean(visitorHash) &&
      share.lastVisitorHash === visitorHash &&
      Number.isFinite(lastTs) &&
      Date.now() - lastTs < DEDUP_WINDOW_MS;

    if (!isImmediateDuplicate) {
      if (status === "exhausted") {
        return renderGuestStatusPage(
          config,
          410,
          "Access limit reached",
          "This share link has reached its maximum number of allowed visits."
        );
      }
      // Consume 1 access
      share.accessCount += 1;
      share.lastAccessedAt = new Date().toISOString();
      if (visitorHash) share.lastVisitorHash = visitorHash;
      await saveShare(bucket, config, share);
    }
  }

  // Direct download mode
  if (share.mode === "download") {
    if (share.type === "folder") {
      const res = await serveFolderZip(bucket, share.path, config);
      const headers = new Headers(res.headers);
      headers.set("Cache-Control", "no-store");
      headers.set("X-Robots-Tag", "noindex, nofollow");
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
    }
    const res = await serveRawObject(request, bucket, share.path, config, true);
    const headers = new Headers(res.headers);
    headers.set("Cache-Control", "no-store");
    headers.set("X-Robots-Tag", "noindex, nofollow");
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }

  // View mode: issue (or reuse) signed session grant and render scoped Kista SPA
  const grant = hasValidExistingSession && existingGrant ? existingGrant : await createSessionGrant(share);
  const name = share.path.split("/").pop() || share.path;
  const guestCtx: ShareGuestContext = {
    token: share.token,
    grant,
    name,
    type: share.type,
    mode: share.mode,
    label: share.label,
    expiresAt: share.expiresAt,
    maxAccesses: share.maxAccesses,
    accessCount: share.accessCount,
  };

  if (share.type === "file") {
    const head = await bucket.head(share.path);
    if (!head) {
      return renderGuestStatusPage(
        config,
        404,
        "File unavailable",
        "The shared file is no longer present in storage."
      );
    }
    guestCtx.fileSize = head.size;
    guestCtx.fileUploaded = head.uploaded.toISOString();
    guestCtx.fileContentType = head.httpMetadata?.contentType;
  }

  const html = renderHtml(config, guestCtx);
  const isHttps = new URL(request.url).protocol === "https:";
  const cookieAttrs = [
    `kista_sg_${token}=${encodeURIComponent(grant)}`,
    `Path=/s/${token}`,
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${GRANT_TTL_SEC}`,
    ...(isHttps ? ["Secure"] : []),
  ].join("; ");

  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex, nofollow",
      "Set-Cookie": cookieAttrs,
    },
  });
}
