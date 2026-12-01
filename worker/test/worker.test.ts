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
      } as unknown as R2ObjectBody;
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
