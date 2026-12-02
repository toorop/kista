import { describe, expect, it } from "vitest";
import worker from "../src/index.js";
import { guessContentType, parseRangeHeader, sanitizeKey } from "../src/r2.js";
import { executeSearchOnIndexes, foldText, parseSearchQuery } from "../src/search.js";
import type { Env, FulltextIndex, MetaIndex } from "../src/types.js";
import { crc32Update, createZipStream } from "../src/zip.js";

async function gzipAsync(text: string): Promise<Uint8Array> {
  const cs = new CompressionStream("gzip");
  const writer = cs.writable.getWriter();
  writer.write(new TextEncoder().encode(text));
  writer.close();
  const ab = await new Response(cs.readable).arrayBuffer();
  return new Uint8Array(ab);
}

function createMockBucket(files: Record<string, { data: Uint8Array; contentType?: string }>): R2Bucket {
  const map = new Map<string, { data: Uint8Array; contentType?: string; uploaded: Date; etag: string }>();
  for (const [k, v] of Object.entries(files)) {
    map.set(k, {
      data: v.data,
      contentType: v.contentType,
      uploaded: new Date("2026-12-01T12:00:00Z"),
      etag: `"etag-${k.length}-${v.data.length}"`,
    });
  }

  return {
    async head(key: string) {
      const item = map.get(key);
      if (!item) return null;
      return {
        key,
        size: item.data.length,
        etag: item.etag,
        httpEtag: item.etag,
        uploaded: item.uploaded,
        httpMetadata: item.contentType ? { contentType: item.contentType } : {},
      } as unknown as R2Object;
    },
    async get(key: string, opts?: { range?: { offset?: number; length?: number } }) {
      const item = map.get(key);
      if (!item) return null;
      const slice = opts?.range
        ? item.data.slice(opts.range.offset ?? 0, (opts.range.offset ?? 0) + (opts.range.length ?? item.data.length))
        : item.data;
      return {
        key,
        size: item.data.length,
        etag: item.etag,
        httpEtag: item.etag,
        uploaded: item.uploaded,
        httpMetadata: item.contentType ? { contentType: item.contentType } : {},
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(slice);
            controller.close();
          },
        }),
        async json() {
          return JSON.parse(new TextDecoder().decode(slice));
        },
        async text() {
          return new TextDecoder().decode(slice);
        },
      } as unknown as R2ObjectBody;
    },
    async put(key: string, value: string | ArrayBuffer | Uint8Array, opts?: { httpMetadata?: { contentType?: string } }) {
      const data =
        typeof value === "string"
          ? new TextEncoder().encode(value)
          : value instanceof Uint8Array
            ? value
            : new Uint8Array(value);
      map.set(key, {
        data,
        contentType: opts?.httpMetadata?.contentType,
        uploaded: new Date("2026-12-02T07:00:00Z"),
        etag: `"etag-${key.length}-${data.length}"`,
      });
      return null as unknown as R2Object;
    },
    async delete(keys: string | string[]) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) map.delete(k);
    },
    async list(opts?: R2ListOptions) {
      const prefix = opts?.prefix ?? "";
      const delimiter = opts?.delimiter;
      const objects: R2Object[] = [];
      const delimitedSet = new Set<string>();

      for (const [k, item] of map.entries()) {
        if (!k.startsWith(prefix)) continue;
        const rest = k.slice(prefix.length);
        if (delimiter && rest.includes(delimiter)) {
          const folder = prefix + rest.slice(0, rest.indexOf(delimiter) + 1);
          delimitedSet.add(folder);
        } else {
          objects.push({
            key: k,
            size: item.data.length,
            etag: item.etag,
            httpEtag: item.etag,
            uploaded: item.uploaded,
          } as unknown as R2Object);
        }
      }
      return {
        objects,
        delimitedPrefixes: Array.from(delimitedSet),
        truncated: false,
      } as unknown as R2Objects;
    },
  } as unknown as R2Bucket;
}

describe("r2 helpers", () => {
  it("sanitizes keys and blocks path traversal", () => {
    expect(sanitizeKey("/Notes/note.md")).toBe("Notes/note.md");
    expect(sanitizeKey("a/b/c.pdf")).toBe("a/b/c.pdf");
    expect(sanitizeKey("../secret")).toBeNull();
    expect(sanitizeKey("foo/../bar")).toBeNull();
    expect(sanitizeKey("bad\0key")).toBeNull();
  });

  it("guesses accurate content types", () => {
    expect(guessContentType("notes/test.md")).toContain("text/markdown");
    expect(guessContentType("doc.pdf")).toBe("application/pdf");
    expect(guessContentType("photo.webp")).toBe("image/webp");
    expect(guessContentType("archive.unknown")).toBe("application/octet-stream");
  });

  it("parses valid and invalid HTTP Range headers", () => {
    expect(parseRangeHeader("bytes=0-9", 100)).toEqual({ offset: 0, length: 10, end: 9 });
    expect(parseRangeHeader("bytes=50-", 100)).toEqual({ offset: 50, length: 50, end: 99 });
    expect(parseRangeHeader("bytes=-20", 100)).toEqual({ offset: 80, length: 20, end: 99 });
    expect(parseRangeHeader("bytes=200-300", 100)).toBeNull();
    expect(parseRangeHeader("invalid", 100)).toBeNull();
  });
});

describe("deep search engine", () => {
  const meta: MetaIndex = {
    version: 1,
    generatedAt: "2026-12-01T12:00:00Z",
    stats: { totalFiles: 3, totalDirs: 2, totalBytes: 5000, indexedDocs: 2 },
    files: [
      ["Notes/Kista — overview.md", 2000, 1733054400],
      ["Notes/Recette Crème Brûlée.md", 1200, 1733050000],
      ["Documents/report.pdf", 1800, 1733040000],
    ],
    wikilinks: {
      "kista — overview": "Notes/Kista — overview.md",
      kista: "Notes/Kista — overview.md",
    },
  };

  const fulltext: FulltextIndex = {
    version: 1,
    generatedAt: "2026-12-01T12:00:00Z",
    docs: [
      {
        p: "Notes/Kista — overview.md",
        t: "Kista — overview",
        tags: ["kista", "cloudflare", "r2"],
        aliases: ["Kista Overview"],
        h: ["Target architecture"],
        c: "Off-site near real-time backup on Cloudflare R2 with 30-day trash retention.",
      },
      {
        p: "Notes/Recette Crème Brûlée.md",
        t: "Recette Crème Brûlée",
        tags: ["cuisine", "dessert"],
        c: "Caraméliser la crème brûlée au chalumeau avant de servir.",
      },
    ],
  };

  it("folds accents and parses complex queries", () => {
    expect(foldText("Crème Brûlée")).toBe("creme brulee");
    const q = parseSearchQuery('"temps réel" #cloudflare ext:md -brouillon', false);
    expect(q.terms).toEqual(["temps reel"]);
    expect(q.tags).toEqual(["cloudflare"]);
    expect(q.exts).toEqual(["md"]);
    expect(q.excludes).toEqual(["brouillon"]);
  });

  it("matches accent-insensitive full-text and returns highlighted snippets", () => {
    const hits = executeSearchOnIndexes(meta, fulltext, { query: "creme brulee" });
    expect(hits.length).toBe(1);
    expect(hits[0]!.path).toBe("Notes/Recette Crème Brûlée.md");
    expect(hits[0]!.snippet?.some((p) => p.highlight)).toBe(true);
  });

  it("filters by #tag, ext:, -exclude, and folder scope", () => {
    expect(executeSearchOnIndexes(meta, fulltext, { query: "#r2" }).map((h) => h.path)).toEqual([
      "Notes/Kista — overview.md",
    ]);
    expect(executeSearchOnIndexes(meta, fulltext, { query: "ext:pdf" }).map((h) => h.path)).toEqual([
      "Documents/report.pdf",
    ]);
    expect(
      executeSearchOnIndexes(meta, fulltext, { query: "kista -trash" }).length
    ).toBe(0);
    expect(
      executeSearchOnIndexes(meta, fulltext, { query: "report", scope: "Notes" }).length
    ).toBe(0);
  });
});

describe("streaming ZIP writer", () => {
  it("computes standard IEEE CRC-32", () => {
    const bytes = new TextEncoder().encode("123456789");
    expect(crc32Update(0, bytes)).toBe(0xcbf43926);
  });

  it("creates a valid ZIP archive stream with UTF-8 filenames", async () => {
    const data1 = new TextEncoder().encode("Hello Kista!");
    const data2 = new TextEncoder().encode("Crème brûlée 123");

    const stream = createZipStream([
      {
        name: "folder/hello.txt",
        lastModified: new Date("2026-12-01T12:00:00Z"),
        openStream: async () =>
          new ReadableStream({
            start(c) {
              c.enqueue(data1);
              c.close();
            },
          }),
      },
      {
        name: "folder/café.md",
        lastModified: new Date("2026-12-01T12:00:00Z"),
        openStream: async () =>
          new ReadableStream({
            start(c) {
              c.enqueue(data2);
              c.close();
            },
          }),
      },
    ]);

    const ab = await new Response(stream).arrayBuffer();
    const bytes = new Uint8Array(ab);
    const view = new DataView(ab);

    // Local file header signature at start
    expect(view.getUint32(0, true)).toBe(0x04034b50);
    // EOCD signature at end - 22
    expect(view.getUint32(bytes.length - 22, true)).toBe(0x06054b50);
    // Total entries = 2
    expect(view.getUint16(bytes.length - 12, true)).toBe(2);
  });
});

describe("worker HTTP router", () => {
  it("serves SPA, PWA assets, API list/search/resolve/zip, raw Range, and enforces read-only", async () => {
    const meta: MetaIndex = {
      version: 1,
      generatedAt: "2026-12-01T12:00:00Z",
      stats: { totalFiles: 2, totalDirs: 1, totalBytes: 100, indexedDocs: 1 },
      files: [
        ["Notes/Welcome.md", 40, 1733054400],
        ["Notes/page.html", 60, 1733054400],
      ],
      wikilinks: { welcome: "Notes/Welcome.md" },
    };
    const fulltext: FulltextIndex = {
      version: 1,
      generatedAt: "2026-12-01T12:00:00Z",
      docs: [{ p: "Notes/Welcome.md", t: "Welcome", tags: ["demo"], c: "Hello from Kista vault!" }],
    };

    const env: Env = {
      BUCKET: createMockBucket({
        "Notes/Welcome.md": { data: new TextEncoder().encode("# Welcome\nHello from Kista vault!") },
        "Notes/page.html": { data: new TextEncoder().encode("<script>alert(1)</script>") },
        "_corbeille/2026-12-01/old.txt": { data: new TextEncoder().encode("old") },
        "_kista/meta.json.gz": { data: await gzipAsync(JSON.stringify(meta)) },
        "_kista/fulltext.json.gz": { data: await gzipAsync(JSON.stringify(fulltext)) },
      }),
      SITE_TITLE: "Kista Test",
      TRASH_PREFIX: "_corbeille",
      META_PREFIX: "_kista",
    };

    // Root HTML & PWA
    const home = await worker.fetch(new Request("https://kista.test/"), env);
    expect(home.status).toBe(200);
    const homeHtml = await home.text();
    expect(homeHtml).toContain("Kista Test");
    expect(homeHtml).toContain('crossorigin="use-credentials"');

    const manifest = await worker.fetch(new Request("https://kista.test/manifest.webmanifest"), env);
    expect(manifest.status).toBe(200);
    const manifestJson = (await manifest.json()) as { name: string; icons: Array<{ sizes: string; type: string }> };
    expect(manifestJson.name).toBe("Kista Test");
    expect(manifestJson.icons.some((i) => i.sizes === "192x192" && i.type === "image/png")).toBe(true);
    expect(manifestJson.icons.some((i) => i.sizes === "512x512" && i.type === "image/png")).toBe(true);

    const icon192 = await worker.fetch(new Request("https://kista.test/icon-192.png"), env);
    expect(icon192.status).toBe(200);
    expect(icon192.headers.get("Content-Type")).toBe("image/png");
    const pngBytes = new Uint8Array(await icon192.arrayBuffer());
    expect(Array.from(pngBytes.slice(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);

    const epubAsset = await worker.fetch(new Request("https://kista.test/assets/epub.js"), env);
    expect(epubAsset.status).toBe(200);
    expect(epubAsset.headers.get("Content-Type")).toContain("text/javascript");
    expect((await epubAsset.text()).length).toBeGreaterThan(1000);

    const pdfAsset = await worker.fetch(new Request("https://kista.test/assets/pdf.js"), env);
    expect(pdfAsset.status).toBe(200);
    expect(pdfAsset.headers.get("Content-Type")).toContain("text/javascript");
    expect((await pdfAsset.text()).length).toBeGreaterThan(10000);

    const pdfWorkerAsset = await worker.fetch(new Request("https://kista.test/assets/pdf.worker.mjs"), env);
    expect(pdfWorkerAsset.status).toBe(200);
    expect(pdfWorkerAsset.headers.get("Content-Type")).toContain("text/javascript");
    expect((await pdfWorkerAsset.text()).length).toBeGreaterThan(100000);

    const csp = home.headers.get("Content-Security-Policy") || "";
    expect(csp).toContain("worker-src 'self' blob:");
    expect(csp).toContain("font-src 'self' data: blob:");

    // Read-only enforcement
    const del = await worker.fetch(new Request("https://kista.test/raw/Notes/Welcome.md", { method: "DELETE" }), env);
    expect(del.status).toBe(405);

    // List root hides _kista and _corbeille (and supports ?fresh=1 cache bypass)
    const listRoot = await worker.fetch(new Request("https://kista.test/api/list"), env);
    const listJson = (await listRoot.json()) as { entries: Array<{ name: string }> };
    expect(listJson.entries.map((e) => e.name)).toEqual(["Notes"]);

    const listFresh = await worker.fetch(new Request("https://kista.test/api/list?fresh=1"), env);
    expect(listFresh.status).toBe(200);
    expect(((await listFresh.json()) as { entries: Array<{ name: string }> }).entries.map((e) => e.name)).toEqual([
      "Notes",
    ]);

    // Search API
    const searchRes = await worker.fetch(new Request("https://kista.test/api/search?q=kista"), env);
    const searchJson = (await searchRes.json()) as { total: number; hits: Array<{ path: string }> };
    expect(searchJson.total).toBe(1);
    expect(searchJson.hits[0]!.path).toBe("Notes/Welcome.md");

    // Wikilink resolve API
    const resolveRes = await worker.fetch(
      new Request("https://kista.test/api/resolve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targets: ["Welcome"], from: "Notes/other.md" }),
      }),
      env
    );
    expect(await resolveRes.json()).toEqual({ resolved: { Welcome: "Notes/Welcome.md" } });

    // Raw HTML has CSP sandbox and X-Kista-Size
    const rawHtml = await worker.fetch(new Request("https://kista.test/raw/Notes/page.html"), env);
    expect(rawHtml.headers.get("Content-Security-Policy")).toBe("sandbox");
    expect(rawHtml.headers.get("X-Kista-Size")).toBe("25");

    // Raw Range streaming
    const rangeRes = await worker.fetch(
      new Request("https://kista.test/raw/Notes/Welcome.md", { headers: { Range: "bytes=0-8" } }),
      env
    );
    expect(rangeRes.status).toBe(206);
    expect(await rangeRes.text()).toBe("# Welcome");

    // Internal _kista is blocked on /raw
    const metaBlock = await worker.fetch(new Request("https://kista.test/raw/_kista/meta.json.gz"), env);
    expect(metaBlock.status).toBe(404);

    // Folder ZIP streaming
    const zipRes = await worker.fetch(new Request("https://kista.test/api/zip?prefix=Notes"), env);
    expect(zipRes.status).toBe(200);
    expect(zipRes.headers.get("Content-Type")).toBe("application/zip");
    const zipBytes = new Uint8Array(await zipRes.arrayBuffer());
    expect(zipBytes.length).toBeGreaterThan(100);
  });
});

describe("share links & scoped guest access", () => {
  function createShareEnv(extra?: Partial<Env>): Env {
    return {
      BUCKET: createMockBucket({
        "Photos/Vacances/img1.jpg": { data: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), contentType: "image/jpeg" },
        "Photos/Vacances/Jour2/img2.jpg": { data: new Uint8Array([0xff, 0xd8, 0xff, 0xe1]), contentType: "image/jpeg" },
        "Secret/keys.txt": { data: new TextEncoder().encode("TOP-SECRET-KEY") },
        "Docs/guide.md": { data: new TextEncoder().encode("# Guide\nHello guest") },
      }),
      SITE_TITLE: "Kista Share Test",
      TRASH_PREFIX: "_corbeille",
      META_PREFIX: "_kista",
      ...extra,
    };
  }

  it("creates scoped folder share, enforces max accesses while keeping active session working, ignores bot previews, blocks escape, and revokes instantly", async () => {
    const env = createShareEnv();

    // 1. Create folder share with max 2 accesses
    const createRes = await worker.fetch(
      new Request("https://kista.test/api/shares", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          path: "Photos/Vacances",
          type: "folder",
          mode: "view",
          maxAccesses: 2,
          label: "Vacances 2026",
        }),
      }),
      env
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      share: { token: string; accessCount: number; maxAccesses: number; grantSecret?: string };
      url: string;
    };
    expect(created.share.token.length).toBeGreaterThanOrEqual(16);
    expect(created.share.grantSecret).toBeUndefined();
    expect(created.url).toBe(`https://kista.test/s/${created.share.token}`);

    const token = created.share.token;

    // 2. Public static assets under /s/assets/* work cleanly
    const sApp = await worker.fetch(new Request("https://kista.test/s/assets/app.js"), env);
    expect(sApp.status).toBe(200);
    const sIcon = await worker.fetch(new Request("https://kista.test/s/icon.svg"), env);
    expect(sIcon.status).toBe(200);

    // 3. WhatsApp link-preview bot, OpenGraph QR PNG card, browser prefetch, and HEAD do NOT consume an access
    const botRes = await worker.fetch(
      new Request(`https://kista.test/s/${token}`, { headers: { "User-Agent": "WhatsApp/2.24.1 N" } }),
      env
    );
    expect(botRes.status).toBe(200);
    const botHtml = await botRes.text();
    expect(botHtml).toContain("Vacances 2026");
    expect(botHtml).toContain(`https://kista.test/s/${token}/qr.png`);
    expect(botHtml).toContain('name="twitter:card" content="summary_large_image"');

    const ogPngRes = await worker.fetch(new Request(`https://kista.test/s/${token}/qr.png`), env);
    expect(ogPngRes.status).toBe(200);
    expect(ogPngRes.headers.get("Content-Type")).toBe("image/png");
    const ogPngBytes = new Uint8Array(await ogPngRes.arrayBuffer());
    expect(Array.from(ogPngBytes.slice(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
    expect(ogPngBytes.length).toBeGreaterThan(500);

    const prefetchRes = await worker.fetch(
      new Request(`https://kista.test/s/${token}`, {
        headers: { "User-Agent": "Mozilla/5.0", "Sec-Purpose": "prefetch;prerender" },
      }),
      env
    );
    expect(prefetchRes.status).toBe(200);

    const headRes = await worker.fetch(new Request(`https://kista.test/s/${token}`, { method: "HEAD" }), env);
    expect(headRes.status).toBe(200);

    // 4. First real human visit consumes access 1/2 and returns Guest SPA + signed grant
    const visit1 = await worker.fetch(
      new Request(`https://kista.test/s/${token}`, { headers: { "User-Agent": "Mozilla/5.0" } }),
      env
    );
    expect(visit1.status).toBe(200);
    const html1 = await visit1.text();
    expect(html1).toContain("window.__KISTA_SHARE__");
    expect(html1).toContain('data-asset-base="/s/assets"');
    const grantMatch = /"grant":"([^"]+)"/.exec(html1);
    expect(grantMatch).not.toBeNull();
    const grant1 = grantMatch![1]!;

    // Reloading in the same browser with the session cookie does NOT burn another access!
    const reloadSameBrowser = await worker.fetch(
      new Request(`https://kista.test/s/${token}`, {
        headers: { "User-Agent": "Mozilla/5.0", Cookie: `kista_sg_${token}=${encodeURIComponent(grant1)}` },
      }),
      env
    );
    expect(reloadSameBrowser.status).toBe(200);

    // 5. Subrequests without grant are rejected (403)
    const noGrantList = await worker.fetch(new Request(`https://kista.test/s/${token}/api/list`), env);
    expect(noGrantList.status).toBe(403);

    // 6. Scoped listing strips parent prefix ("Photos/Vacances/") so vault layout never leaks
    const scopedList = await worker.fetch(
      new Request(`https://kista.test/s/${token}/api/list?g=${encodeURIComponent(grant1)}`),
      env
    );
    expect(scopedList.status).toBe(200);
    const listJson = (await scopedList.json()) as { entries: Array<{ path: string; name: string }> };
    expect(listJson.entries.map((e) => e.path)).toEqual(["Jour2", "img1.jpg"]);

    // 7. Scoped raw file inside folder succeeds; traversal outside folder is blocked
    const okRaw = await worker.fetch(
      new Request(`https://kista.test/s/${token}/raw/Jour2/img2.jpg?g=${encodeURIComponent(grant1)}`),
      env
    );
    expect(okRaw.status).toBe(200);

    const escapeRaw = await worker.fetch(
      new Request(`https://kista.test/s/${token}/raw/..%2F..%2FSecret%2Fkeys.txt?g=${encodeURIComponent(grant1)}`),
      env
    );
    expect(escapeRaw.status).toBe(404);

    // 8. Scoped folder ZIP download works
    const zipRes = await worker.fetch(
      new Request(`https://kista.test/s/${token}/api/zip?g=${encodeURIComponent(grant1)}`),
      env
    );
    expect(zipRes.status).toBe(200);
    expect(zipRes.headers.get("Content-Type")).toBe("application/zip");

    // 9. Second visit consumes access 2/2; third visit returns 410 Gone
    const visit2 = await worker.fetch(
      new Request(`https://kista.test/s/${token}`, { headers: { "User-Agent": "Mozilla/5.0" } }),
      env
    );
    expect(visit2.status).toBe(200);

    const visit3 = await worker.fetch(
      new Request(`https://kista.test/s/${token}`, { headers: { "User-Agent": "Mozilla/5.0" } }),
      env
    );
    expect(visit3.status).toBe(410);

    // 10. Existing open window (grant1) STILL works to finish browsing/downloading!
    const stillWorks = await worker.fetch(
      new Request(`https://kista.test/s/${token}/raw/img1.jpg?g=${encodeURIComponent(grant1)}`),
      env
    );
    expect(stillWorks.status).toBe(200);

    // 11. Instant revocation cuts off EVEN active open sessions immediately
    const delRes = await worker.fetch(new Request(`https://kista.test/api/shares/${token}`, { method: "DELETE" }), env);
    expect(delRes.status).toBe(200);

    const afterRevoke = await worker.fetch(
      new Request(`https://kista.test/s/${token}/raw/img1.jpg?g=${encodeURIComponent(grant1)}`),
      env
    );
    expect(afterRevoke.status).toBe(404);
  });

  it("supports direct download mode, file scoping, purge inactive, and ENABLE_SHARES=false", async () => {
    const env = createShareEnv();

    // Direct download file share with max 1 access
    const createFile = await worker.fetch(
      new Request("https://kista.test/api/shares", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: "Docs/guide.md", type: "file", mode: "download", maxAccesses: 1 }),
      }),
      env
    );
    expect(createFile.status).toBe(201);
    const { share } = (await createFile.json()) as { share: { token: string } };

    const dl1 = await worker.fetch(
      new Request(`https://kista.test/s/${share.token}`, { headers: { "User-Agent": "Mozilla/5.0" } }),
      env
    );
    expect(dl1.status).toBe(200);
    expect(dl1.headers.get("Content-Disposition")).toContain("attachment");
    expect(await dl1.text()).toContain("Hello guest");

    // Exhausted on 2nd attempt
    const dl2 = await worker.fetch(
      new Request(`https://kista.test/s/${share.token}`, { headers: { "User-Agent": "Mozilla/5.0" } }),
      env
    );
    expect(dl2.status).toBe(410);

    // Purge inactive shares removes exhausted share
    const purgeRes = await worker.fetch(
      new Request("https://kista.test/api/shares?expired=1", { method: "DELETE" }),
      env
    );
    expect(await purgeRes.json()).toEqual({ ok: true, purged: 1 });

    // Disabled shares flag hides /api/shares and /s/*
    const disabledEnv = createShareEnv({ ENABLE_SHARES: "false" });
    const disabledApi = await worker.fetch(new Request("https://kista.test/api/shares"), disabledEnv);
    expect(disabledApi.status).toBe(404);
    const disabledPublic = await worker.fetch(new Request(`https://kista.test/s/${share.token}`), disabledEnv);
    expect(disabledPublic.status).toBe(404);
  });
});
