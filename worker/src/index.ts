import { verifyCloudflareAccess } from "./auth.js";
import { buildManifest, buildServiceWorker, decodeBase64Bytes, KISTA_ICON_SVG } from "./pwa.js";
import { listDirectory, serveRawObject } from "./r2.js";
import { listTags, loadMetaIndex, resolveWikilinks, runSearch } from "./search.js";
import {
  createShare,
  deleteShare,
  handlePublicShareRequest,
  listShares,
  purgeInactiveShares,
  type CreateShareInput,
} from "./shares.js";
import { getConfig, type Env, type FileCategory } from "./types.js";
import {
  APP_CSS,
  APP_JS,
  ASSET_VERSION,
  EPUB_JS,
  ICON_192_B64,
  ICON_512_B64,
  ICON_MASKABLE_512_B64,
  PDF_JS,
  PDF_WORKER_JS,
} from "./ui/generated-assets.js";
import { renderHtml } from "./ui/html.js";
import { serveFolderZip } from "./zip.js";

const SECURITY_HEADERS: Record<string, string> = {
  "X-Frame-Options": "SAMEORIGIN",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};

function withSecurityHeaders(res: Response, isHtml = false): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    if (!headers.has(k)) headers.set(k, v);
  }
  if (isHtml) {
    headers.set(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self' 'unsafe-inline'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data: blob:; img-src 'self' data: blob:; media-src 'self' blob:; frame-src 'self'; connect-src 'self'; object-src 'self'; base-uri 'self'; form-action 'self'"
    );
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

function serveStaticAsset(assetName: string): Response | null {
  if (assetName === "app.js") {
    return withSecurityHeaders(
      new Response(APP_JS, {
        headers: {
          "Content-Type": "text/javascript; charset=utf-8",
          "Cache-Control": "public, max-age=31536000, immutable",
        },
      })
    );
  }
  if (assetName === "epub.js") {
    return withSecurityHeaders(
      new Response(EPUB_JS, {
        headers: {
          "Content-Type": "text/javascript; charset=utf-8",
          "Cache-Control": "public, max-age=31536000, immutable",
        },
      })
    );
  }
  if (assetName === "pdf.js") {
    return withSecurityHeaders(
      new Response(PDF_JS, {
        headers: {
          "Content-Type": "text/javascript; charset=utf-8",
          "Cache-Control": "public, max-age=31536000, immutable",
        },
      })
    );
  }
  if (assetName === "pdf.worker.mjs") {
    return withSecurityHeaders(
      new Response(PDF_WORKER_JS, {
        headers: {
          "Content-Type": "text/javascript; charset=utf-8",
          "Cache-Control": "public, max-age=31536000, immutable",
        },
      })
    );
  }
  if (assetName === "styles.css") {
    return withSecurityHeaders(
      new Response(APP_CSS, {
        headers: {
          "Content-Type": "text/css; charset=utf-8",
          "Cache-Control": "public, max-age=31536000, immutable",
        },
      })
    );
  }
  return null;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const config = getConfig(env);
    const url = new URL(request.url);
    const pathname = url.pathname;

    // --- Public Share Routes (/s/*) — strictly read-only, bypassed in Cloudflare Access ---
    if (pathname === "/s" || pathname.startsWith("/s/")) {
      if (!config.enableShares) {
        return withSecurityHeaders(new Response("Not Found", { status: 404 }));
      }
      if (request.method !== "GET" && request.method !== "HEAD") {
        return withSecurityHeaders(new Response("Method Not Allowed", { status: 405 }));
      }
      if (pathname === "/s/icon.svg") {
        return withSecurityHeaders(
          new Response(KISTA_ICON_SVG, {
            headers: {
              "Content-Type": "image/svg+xml; charset=utf-8",
              "Cache-Control": "public, max-age=86400",
            },
          })
        );
      }
      if (pathname.startsWith("/s/assets/")) {
        const assetRes = serveStaticAsset(pathname.slice("/s/assets/".length));
        if (assetRes) return assetRes;
        return withSecurityHeaders(new Response("Not Found", { status: 404 }));
      }
      const shareRes = await handlePublicShareRequest(request, env.BUCKET, config, pathname);
      const isHtml = (shareRes.headers.get("Content-Type") || "").includes("text/html");
      return withSecurityHeaders(shareRes, isHtml);
    }

    // --- Authenticated Owner Routes ---
    const isResolvePost = request.method === "POST" && pathname === "/api/resolve";
    const isSharePost = config.enableShares && request.method === "POST" && pathname === "/api/shares";
    const isShareDelete =
      config.enableShares &&
      request.method === "DELETE" &&
      (pathname === "/api/shares" || pathname.startsWith("/api/shares/"));

    if (
      request.method !== "GET" &&
      request.method !== "HEAD" &&
      !isResolvePost &&
      !isSharePost &&
      !isShareDelete
    ) {
      return withSecurityHeaders(new Response("Method Not Allowed", { status: 405 }));
    }

    // Defense-in-depth Cloudflare Access JWT verification
    const auth = await verifyCloudflareAccess(request, config);
    if (!auth.ok) {
      return withSecurityHeaders(
        Response.json({ error: auth.error || "Unauthorized" }, { status: 401 })
      );
    }

    // Static assets & PWA shell
    if (pathname === "/icon.svg") {
      return withSecurityHeaders(
        new Response(KISTA_ICON_SVG, {
          headers: {
            "Content-Type": "image/svg+xml; charset=utf-8",
            "Cache-Control": "public, max-age=86400",
          },
        })
      );
    }

    if (
      pathname === "/icon-192.png" ||
      pathname === "/icon-512.png" ||
      pathname === "/icon-maskable-512.png"
    ) {
      const b64 =
        pathname === "/icon-192.png"
          ? ICON_192_B64
          : pathname === "/icon-512.png"
            ? ICON_512_B64
            : ICON_MASKABLE_512_B64;
      return withSecurityHeaders(
        new Response(decodeBase64Bytes(b64), {
          headers: {
            "Content-Type": "image/png",
            "Cache-Control": "public, max-age=86400",
          },
        })
      );
    }

    if (pathname === "/manifest.webmanifest") {
      return withSecurityHeaders(
        new Response(buildManifest(config), {
          headers: {
            "Content-Type": "application/manifest+json; charset=utf-8",
            "Cache-Control": "public, max-age=3600",
          },
        })
      );
    }

    if (pathname === "/sw.js") {
      return withSecurityHeaders(
        new Response(buildServiceWorker(ASSET_VERSION), {
          headers: {
            "Content-Type": "text/javascript; charset=utf-8",
            "Cache-Control": "no-cache",
            "Service-Worker-Allowed": "/",
          },
        })
      );
    }

    if (pathname.startsWith("/assets/")) {
      const assetRes = serveStaticAsset(pathname.slice("/assets/".length));
      if (assetRes) return assetRes;
      return withSecurityHeaders(new Response("Not Found", { status: 404 }));
    }

    // API endpoints
    if (pathname === "/api/config") {
      const meta = await loadMetaIndex(env.BUCKET, config);
      return withSecurityHeaders(
        Response.json({
          siteTitle: config.siteTitle,
          trashPrefix: config.trashPrefix,
          maxZipBytes: config.maxZipBytes,
          maxZipFiles: config.maxZipFiles,
          enableShares: config.enableShares,
          userEmail: auth.email ?? null,
          stats: meta?.stats ?? null,
          indexGeneratedAt: meta?.generatedAt ?? null,
        })
      );
    }

    if (pathname === "/api/shares" || pathname.startsWith("/api/shares/")) {
      if (!config.enableShares) {
        return withSecurityHeaders(Response.json({ error: "Shares are disabled" }, { status: 404 }));
      }
      if (request.method === "GET" && pathname === "/api/shares") {
        const shares = await listShares(env.BUCKET, config);
        return withSecurityHeaders(Response.json({ shares }));
      }
      if (request.method === "POST" && pathname === "/api/shares") {
        let body: CreateShareInput;
        try {
          body = (await request.json()) as CreateShareInput;
        } catch {
          return withSecurityHeaders(Response.json({ error: "Invalid JSON" }, { status: 400 }));
        }
        const created = await createShare(env.BUCKET, config, body, auth.email);
        if (!created.ok) {
          return withSecurityHeaders(
            Response.json({ error: created.error }, { status: created.status })
          );
        }
        const shareUrl = `${url.origin}/s/${created.share.token}`;
        return withSecurityHeaders(
          Response.json({ share: created.share, url: shareUrl }, { status: 201 })
        );
      }
      if (request.method === "DELETE" && pathname === "/api/shares") {
        if (url.searchParams.get("expired") === "1") {
          const purged = await purgeInactiveShares(env.BUCKET, config);
          return withSecurityHeaders(Response.json({ ok: true, purged }));
        }
        return withSecurityHeaders(Response.json({ error: "Missing share token" }, { status: 400 }));
      }
      if (request.method === "DELETE" && pathname.startsWith("/api/shares/")) {
        const token = pathname.slice("/api/shares/".length).trim();
        const deleted = await deleteShare(env.BUCKET, config, token);
        if (!deleted) {
          return withSecurityHeaders(Response.json({ error: "Share not found" }, { status: 404 }));
        }
        return withSecurityHeaders(Response.json({ ok: true }));
      }
      return withSecurityHeaders(new Response("Not Found", { status: 404 }));
    }

    if (pathname === "/api/list") {
      const prefix = url.searchParams.get("prefix") ?? "";
      const fresh = url.searchParams.get("fresh") === "1";
      try {
        const result = await listDirectory(env.BUCKET, prefix, config, fresh);
        return withSecurityHeaders(Response.json(result));
      } catch (err) {
        return withSecurityHeaders(
          Response.json(
            { error: err instanceof Error ? err.message : "Failed to list directory" },
            { status: 400 }
          )
        );
      }
    }

    if (pathname === "/api/search") {
      const q = url.searchParams.get("q") ?? "";
      const modeParam = url.searchParams.get("mode") ?? "all";
      const mode =
        modeParam === "files" || modeParam === "text" || modeParam === "tags"
          ? modeParam
          : "all";
      const scope = url.searchParams.get("scope") ?? "";
      const type = (url.searchParams.get("type") ?? "all") as "all" | FileCategory;
      const includeTrash = url.searchParams.get("trash") === "1";
      const regex = url.searchParams.get("regex") === "1";
      const limit = Number(url.searchParams.get("limit") ?? "80");

      const res = await runSearch(env.BUCKET, config, {
        query: q,
        mode,
        scope,
        type,
        includeTrash,
        regex,
        limit,
      });
      return withSecurityHeaders(Response.json(res));
    }

    if (pathname === "/api/tags") {
      const tags = await listTags(env.BUCKET, config);
      return withSecurityHeaders(Response.json({ tags }));
    }

    if (pathname === "/api/resolve") {
      let targets: string[] = [];
      let fromPath = "";
      if (request.method === "POST") {
        try {
          const body = (await request.json()) as { targets?: string[]; from?: string };
          targets = Array.isArray(body.targets) ? body.targets.slice(0, 300) : [];
          fromPath = typeof body.from === "string" ? body.from : "";
        } catch {
          return withSecurityHeaders(Response.json({ error: "Invalid JSON" }, { status: 400 }));
        }
      } else {
        const t = url.searchParams.get("target") ?? "";
        targets = t ? [t] : [];
        fromPath = url.searchParams.get("from") ?? "";
      }
      const resolved = await resolveWikilinks(env.BUCKET, config, targets, fromPath);
      return withSecurityHeaders(Response.json({ resolved }));
    }

    if (pathname === "/api/zip") {
      const prefix = url.searchParams.get("prefix") ?? "";
      const res = await serveFolderZip(env.BUCKET, prefix, config);
      return withSecurityHeaders(res);
    }

    // Raw file streaming (with Range support, ETag, safe Content-Disposition)
    if (pathname.startsWith("/raw/")) {
      let key: string;
      try {
        key = decodeURIComponent(pathname.slice("/raw/".length));
      } catch {
        return withSecurityHeaders(new Response("Bad Request", { status: 400 }));
      }
      const forceDownload = url.searchParams.get("download") === "1";
      const res = await serveRawObject(request, env.BUCKET, key, config, forceDownload);
      return withSecurityHeaders(res);
    }

    // SPA shell
    if (pathname === "/" || pathname === "/index.html") {
      return withSecurityHeaders(
        new Response(renderHtml(config), {
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-cache",
          },
        }),
        true
      );
    }

    return withSecurityHeaders(new Response("Not Found", { status: 404 }));
  },
};
