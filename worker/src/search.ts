import { getExtension, getFileCategory, isMetaPath } from "./r2.js";
import type {
  FileCategory,
  FulltextIndex,
  IndexedDoc,
  KistaConfig,
  MetaIndex,
  SearchHit,
  SearchResponse,
  SnippetPart,
} from "./types.js";

interface CachedAsset<T> {
  etag: string;
  checkedAt: number;
  data: T;
}

const META_TTL_MS = 60_000;

let metaCache: CachedAsset<MetaIndex> | null = null;
let fulltextCache: CachedAsset<FulltextIndex> | null = null;

async function readGzippedJson<T>(obj: R2ObjectBody): Promise<T> {
  const ds = new DecompressionStream("gzip");
  const decompressed = obj.body.pipeThrough(ds);
  const text = await new Response(decompressed).text();
  return JSON.parse(text) as T;
}

export async function loadMetaIndex(
  bucket: R2Bucket,
  config: KistaConfig
): Promise<MetaIndex | null> {
  const key = `${config.metaPrefix}/meta.json.gz`;
  const now = Date.now();
  if (metaCache && now - metaCache.checkedAt < META_TTL_MS) {
    return metaCache.data;
  }

  const head = await bucket.head(key);
  if (!head) {
    metaCache = null;
    return null;
  }

  if (metaCache && metaCache.etag === head.httpEtag) {
    metaCache.checkedAt = now;
    return metaCache.data;
  }

  const obj = await bucket.get(key);
  if (!obj) return null;
  const data = await readGzippedJson<MetaIndex>(obj);
  metaCache = { etag: obj.httpEtag, checkedAt: now, data };
  return data;
}

export async function loadFulltextIndex(
  bucket: R2Bucket,
  config: KistaConfig
): Promise<FulltextIndex | null> {
  const key = `${config.metaPrefix}/fulltext.json.gz`;
  const now = Date.now();
  if (fulltextCache && now - fulltextCache.checkedAt < META_TTL_MS) {
    return fulltextCache.data;
  }

  const head = await bucket.head(key);
  if (!head) {
    fulltextCache = null;
    return null;
  }

  if (fulltextCache && fulltextCache.etag === head.httpEtag) {
    fulltextCache.checkedAt = now;
    return fulltextCache.data;
  }

  const obj = await bucket.get(key);
  if (!obj) return null;
  const data = await readGzippedJson<FulltextIndex>(obj);
  fulltextCache = { etag: obj.httpEtag, checkedAt: now, data };
  return data;
}

/** Normalize string for accent-insensitive, case-insensitive matching. */
export function foldText(input: string): string {
  return input
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

export interface ParsedQuery {
  raw: string;
  terms: string[];       // Folded positive terms & phrases (AND)
  excludes: string[];    // Folded negative terms (-foo)
  tags: string[];        // Folded tag filters (#foo or tag:foo)
  exts: string[];        // Extension filters (ext:pdf)
  regex: RegExp | null;
}

export function parseSearchQuery(raw: string, useRegex: boolean): ParsedQuery {
  const trimmed = raw.trim();
  const parsed: ParsedQuery = {
    raw: trimmed,
    terms: [],
    excludes: [],
    tags: [],
    exts: [],
    regex: null,
  };

  if (!trimmed) return parsed;

  if (useRegex) {
    try {
      parsed.regex = new RegExp(trimmed, "iu");
    } catch {
      // Fallback to literal term if regex is invalid while typing
      parsed.terms.push(foldText(trimmed));
    }
    return parsed;
  }

  // Tokenize quoted phrases and words
  const tokenRe = /(-?"[^"]+"|\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(trimmed)) !== null) {
    const tok = m[1]!;
    if (tok.startsWith('-"') && tok.endsWith('"') && tok.length > 3) {
      const inner = foldText(tok.slice(2, -1).trim());
      if (inner) parsed.excludes.push(inner);
      continue;
    }
    if (tok.startsWith('"') && tok.endsWith('"') && tok.length > 2) {
      const inner = foldText(tok.slice(1, -1).trim());
      if (inner) parsed.terms.push(inner);
      continue;
    }
    if (tok.startsWith("-") && tok.length > 1) {
      const inner = foldText(tok.slice(1));
      if (inner) parsed.excludes.push(inner);
      continue;
    }
    if (tok.startsWith("#") && tok.length > 1) {
      parsed.tags.push(foldText(tok.slice(1)));
      continue;
    }
    if (tok.toLowerCase().startsWith("tag:") && tok.length > 4) {
      parsed.tags.push(foldText(tok.slice(4)));
      continue;
    }
    if (tok.toLowerCase().startsWith("ext:") && tok.length > 4) {
      parsed.exts.push(tok.slice(4).toLowerCase().replace(/^\./, ""));
      continue;
    }
    const folded = foldText(tok);
    if (folded) parsed.terms.push(folded);
  }

  return parsed;
}

function buildSnippet(content: string, terms: string[], regex: RegExp | null): SnippetPart[] | undefined {
  if (!content) return undefined;

  let matchIdx = -1;
  let matchLen = 0;

  if (regex) {
    const m = regex.exec(content);
    if (m && m[0].length > 0) {
      matchIdx = m.index;
      matchLen = m[0].length;
    }
  } else if (terms.length > 0) {
    // Map folded indices back carefully: build a 1-to-1 folded mirror by folding per code unit / grapheme
    const folded = foldText(content);
    for (const term of terms) {
      const idx = folded.indexOf(term);
      if (idx !== -1) {
        matchIdx = idx;
        matchLen = term.length;
        break;
      }
    }
  }

  if (matchIdx === -1) {
    const preview = content.slice(0, 160).replace(/\s+/g, " ").trim();
    return preview ? [{ text: preview + (content.length > 160 ? "…" : ""), highlight: false }] : undefined;
  }

  // Approximate char window in original text (works accurately for NFC Latin text)
  const start = Math.max(0, matchIdx - 70);
  const end = Math.min(content.length, matchIdx + matchLen + 110);
  const rawWindow = content.slice(start, end).replace(/\s+/g, " ");
  const prefix = start > 0 ? "…" : "";
  const suffix = end < content.length ? "…" : "";
  const text = `${prefix}${rawWindow}${suffix}`;

  if (regex) {
    const globalRe = new RegExp(regex.source, "giu");
    return highlightWithRegex(text, globalRe);
  }

  return highlightTerms(text, terms);
}

function highlightWithRegex(text: string, re: RegExp): SnippetPart[] {
  const parts: SnippetPart[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  let safety = 0;
  while ((m = re.exec(text)) !== null && safety++ < 25) {
    if (m[0].length === 0) {
      re.lastIndex++;
      continue;
    }
    if (m.index > last) {
      parts.push({ text: text.slice(last, m.index), highlight: false });
    }
    parts.push({ text: m[0], highlight: true });
    last = m.index + m[0].length;
  }
  if (last < text.length) {
    parts.push({ text: text.slice(last), highlight: false });
  }
  return parts.length > 0 ? parts : [{ text, highlight: false }];
}

function highlightTerms(text: string, terms: string[]): SnippetPart[] {
  if (terms.length === 0) return [{ text, highlight: false }];
  // Build folded text preserving 1:1 char positions for Latin/accented chars
  const chars = Array.from(text);
  const foldedChars = chars.map((ch) => foldText(ch));
  const folded = foldedChars.join("");

  // Find intervals in folded string, map back approximately to char indices
  const mask = new Uint8Array(chars.length);
  const charOffsets: number[] = [];
  let off = 0;
  for (let i = 0; i < foldedChars.length; i++) {
    charOffsets.push(off);
    off += foldedChars[i]!.length;
  }

  for (const term of terms) {
    if (!term) continue;
    let pos = 0;
    while ((pos = folded.indexOf(term, pos)) !== -1) {
      const endPos = pos + term.length;
      for (let i = 0; i < chars.length; i++) {
        const cStart = charOffsets[i]!;
        const cEnd = cStart + foldedChars[i]!.length;
        if (cEnd > pos && cStart < endPos) {
          mask[i] = 1;
        }
      }
      pos += term.length;
    }
  }

  const parts: SnippetPart[] = [];
  let curText = "";
  let curHi = mask[0] === 1;
  for (let i = 0; i < chars.length; i++) {
    const hi = mask[i] === 1;
    if (hi !== curHi && curText) {
      parts.push({ text: curText, highlight: curHi });
      curText = "";
    }
    curHi = hi;
    curText += chars[i]!;
  }
  if (curText) {
    parts.push({ text: curText, highlight: curHi });
  }
  return parts;
}

export interface SearchOptions {
  query: string;
  mode?: "all" | "files" | "text" | "tags";
  scope?: string;
  type?: "all" | FileCategory;
  includeTrash?: boolean;
  regex?: boolean;
  limit?: number;
}

export function executeSearchOnIndexes(
  meta: MetaIndex | null,
  fulltext: FulltextIndex | null,
  opts: SearchOptions
): SearchHit[] {
  const mode = opts.mode || "all";
  const scope = (opts.scope || "").replace(/^\/+|\/+$/g, "");
  const scopePrefix = scope ? `${scope}/` : "";
  const typeFilter = opts.type && opts.type !== "all" ? opts.type : null;
  const parsed = parseSearchQuery(opts.query, Boolean(opts.regex));

  const hasCriteria =
    parsed.terms.length > 0 ||
    parsed.tags.length > 0 ||
    parsed.exts.length > 0 ||
    parsed.regex !== null ||
    typeFilter !== null;

  if (!hasCriteria) return [];

  const fileMap = new Map<string, [number, number]>();
  if (meta) {
    for (const [p, size, mtime] of meta.files) {
      fileMap.set(p, [size, mtime]);
    }
  }

  const docMap = new Map<string, IndexedDoc>();
  if (fulltext && mode !== "files") {
    for (const d of fulltext.docs) {
      docMap.set(d.p, d);
    }
  }

  const hits: SearchHit[] = [];

  const candidatePaths: Array<[string, number, number]> = meta
    ? meta.files
    : fulltext
      ? fulltext.docs.map((d) => [d.p, 0, 0])
      : [];

  for (const [path, size, mtime] of candidatePaths) {
    if (scopePrefix && !path.startsWith(scopePrefix)) continue;

    const ext = getExtension(path);
    const category = getFileCategory(path);
    if (typeFilter && category !== typeFilter) continue;
    if (parsed.exts.length > 0 && !parsed.exts.includes(ext)) continue;

    const doc = docMap.get(path);
    if ((mode === "text" || mode === "tags") && !doc) continue;

    const slashIdx = path.lastIndexOf("/");
    const name = slashIdx === -1 ? path : path.slice(slashIdx + 1);
    const dir = slashIdx === -1 ? "" : path.slice(0, slashIdx);

    const foldedPath = foldText(path);
    const foldedName = foldText(name);
    const foldedTitle = doc?.t ? foldText(doc.t) : "";
    const foldedTags = (doc?.tags ?? []).map(foldText);
    const foldedAliases = (doc?.aliases ?? []).map(foldText);
    const foldedHeadings = (doc?.h ?? []).map(foldText);
    const foldedContent = doc?.c ? foldText(doc.c) : "";

    // Tag filter check (all requested tags must match)
    if (parsed.tags.length > 0) {
      const tagOk = parsed.tags.every((reqTag) =>
        foldedTags.some((t) => t === reqTag || t.startsWith(`${reqTag}/`) || t.includes(reqTag))
      );
      if (!tagOk) continue;
    }

    // Build combined searchable haystack depending on mode
    const inFilesMode = mode === "files";
    const inTextMode = mode === "text";
    const inTagsMode = mode === "tags";

    // Exclusions check
    if (parsed.excludes.length > 0) {
      const excluded = parsed.excludes.some((ex) => {
        if (foldedPath.includes(ex)) return true;
        if (!inFilesMode && (foldedTitle.includes(ex) || foldedContent.includes(ex))) return true;
        return false;
      });
      if (excluded) continue;
    }

    let score = 0;
    const matchedIn = new Set<string>();

    if (parsed.tags.length > 0) {
      score += 40 * parsed.tags.length;
      matchedIn.add("tag");
    }

    if (parsed.regex) {
      let matched = false;
      if (!inTextMode && !inTagsMode && parsed.regex.test(name)) {
        score += 80;
        matchedIn.add("filename");
        matched = true;
      } else if (!inTextMode && !inTagsMode && parsed.regex.test(path)) {
        score += 45;
        matchedIn.add("path");
        matched = true;
      }
      if (!inFilesMode && doc) {
        if (doc.t && parsed.regex.test(doc.t)) {
          score += 65;
          matchedIn.add("title");
          matched = true;
        }
        if (doc.tags?.some((t) => parsed.regex!.test(t))) {
          score += 50;
          matchedIn.add("tag");
          matched = true;
        }
        if (doc.h?.some((h) => parsed.regex!.test(h))) {
          score += 35;
          matchedIn.add("heading");
          matched = true;
        }
        if (doc.c && parsed.regex.test(doc.c)) {
          score += 25;
          matchedIn.add("content");
          matched = true;
        }
      }
      if (!matched) continue;
    } else if (parsed.terms.length > 0) {
      let allMatched = true;
      for (const term of parsed.terms) {
        let termScore = 0;

        if (!inTextMode && !inTagsMode) {
          const stem = ext ? foldedName.slice(0, -(ext.length + 1)) : foldedName;
          if (foldedName === term || stem === term) {
            termScore += 120;
            matchedIn.add("filename");
          } else if (foldedName.startsWith(term)) {
            termScore += 90;
            matchedIn.add("filename");
          } else if (foldedName.includes(term)) {
            termScore += 65;
            matchedIn.add("filename");
          } else if (foldedPath.includes(term)) {
            termScore += 35;
            matchedIn.add("path");
          }
        }

        if (!inFilesMode && doc) {
          if (foldedTitle && foldedTitle.includes(term)) {
            termScore += foldedTitle === term ? 100 : 60;
            matchedIn.add("title");
          }
          if (foldedAliases.some((a) => a.includes(term))) {
            termScore += 55;
            matchedIn.add("alias");
          }
          if (foldedTags.some((t) => t.includes(term))) {
            termScore += 50;
            matchedIn.add("tag");
          }
          if (inTagsMode) {
            if (termScore === 0) {
              allMatched = false;
              break;
            }
            score += termScore;
            continue;
          }
          if (foldedHeadings.some((h) => h.includes(term))) {
            termScore += 35;
            matchedIn.add("heading");
          }
          if (foldedContent.includes(term)) {
            // Count up to 10 occurrences for mild frequency boost
            let count = 0;
            let pos = 0;
            while (count < 10 && (pos = foldedContent.indexOf(term, pos)) !== -1) {
              count++;
              pos += term.length;
            }
            termScore += 20 + Math.min(count * 3, 25);
            matchedIn.add("content");
          }
        }

        if (termScore === 0) {
          allMatched = false;
          break;
        }
        score += termScore;
      }
      if (!allMatched) continue;
    } else {
      // Pure type/ext/tag filter query: sort by recency slightly
      score += 10;
    }

    // Mild preference for markdown notes and recently modified files on ties
    if (category === "md") score += 4;

    const snippet =
      doc?.c && (matchedIn.has("content") || matchedIn.has("heading") || matchedIn.has("title") || parsed.tags.length > 0)
        ? buildSnippet(doc.c, parsed.terms, parsed.regex)
        : undefined;

    hits.push({
      path,
      name,
      dir,
      size,
      mtime,
      ext,
      category,
      score,
      title: doc?.t,
      tags: doc?.tags,
      matchedIn: Array.from(matchedIn),
      snippet,
    });
  }

  hits.sort((a, b) => b.score - a.score || b.mtime - a.mtime || a.path.localeCompare(b.path));
  return hits;
}

async function searchLiveR2Prefix(
  bucket: R2Bucket,
  prefix: string,
  opts: SearchOptions,
  config: KistaConfig,
  markTrash: boolean
): Promise<SearchHit[]> {
  const parsed = parseSearchQuery(opts.query, Boolean(opts.regex));
  const typeFilter = opts.type && opts.type !== "all" ? opts.type : null;
  const hits: SearchHit[] = [];

  let cursor: string | undefined;
  let pages = 0;
  do {
    const listed = await bucket.list({ prefix, limit: 1000, cursor });
    for (const obj of listed.objects) {
      if (obj.key.endsWith("/") || isMetaPath(obj.key, config)) continue;
      if (!markTrash && config.trashPrefix && obj.key.startsWith(`${config.trashPrefix}/`)) continue;

      const ext = getExtension(obj.key);
      const category = getFileCategory(obj.key);
      if (typeFilter && category !== typeFilter) continue;
      if (parsed.exts.length > 0 && !parsed.exts.includes(ext)) continue;

      const slashIdx = obj.key.lastIndexOf("/");
      const name = slashIdx === -1 ? obj.key : obj.key.slice(slashIdx + 1);
      const dir = slashIdx === -1 ? "" : obj.key.slice(0, slashIdx);
      const foldedPath = foldText(obj.key);
      const foldedName = foldText(name);

      if (parsed.excludes.some((ex) => foldedPath.includes(ex))) continue;

      let matched = false;
      let score = 0;
      if (parsed.regex) {
        if (parsed.regex.test(name)) {
          score = 70;
          matched = true;
        } else if (parsed.regex.test(obj.key)) {
          score = 40;
          matched = true;
        }
      } else if (parsed.terms.length > 0) {
        matched = parsed.terms.every((t) => foldedPath.includes(t));
        if (matched) {
          score = parsed.terms.every((t) => foldedName.includes(t)) ? 70 : 40;
        }
      } else {
        matched = true;
        score = 5;
      }

      if (matched) {
        hits.push({
          path: obj.key,
          name,
          dir,
          size: obj.size,
          mtime: Math.floor(obj.uploaded.getTime() / 1000),
          ext,
          category,
          score: markTrash ? score * 0.6 : score,
          matchedIn: ["filename"],
          inTrash: markTrash,
        });
      }
    }
    cursor = listed.truncated ? listed.cursor : undefined;
    pages++;
  } while (cursor && pages < 20);

  return hits;
}

export async function runSearch(
  bucket: R2Bucket,
  config: KistaConfig,
  opts: SearchOptions
): Promise<SearchResponse> {
  const started = Date.now();
  const limit = Math.max(1, Math.min(200, opts.limit || 80));

  const meta = await loadMetaIndex(bucket, config);
  const needsFulltext = opts.mode !== "files";
  const fulltext = needsFulltext ? await loadFulltextIndex(bucket, config) : null;

  let hits: SearchHit[];
  const indexed = meta !== null;

  if (indexed) {
    hits = executeSearchOnIndexes(meta, fulltext, opts);
  } else {
    const scopePrefix = opts.scope ? `${opts.scope.replace(/^\/+|\/+$/g, "")}/` : "";
    hits = await searchLiveR2Prefix(bucket, scopePrefix, opts, config, false);
  }

  if (opts.includeTrash && config.trashPrefix) {
    const trashHits = await searchLiveR2Prefix(
      bucket,
      `${config.trashPrefix}/`,
      opts,
      config,
      true
    );
    hits = [...hits, ...trashHits];
    hits.sort((a, b) => b.score - a.score || b.mtime - a.mtime);
  }

  return {
    query: opts.query,
    total: hits.length,
    returned: Math.min(limit, hits.length),
    tookMs: Date.now() - started,
    indexed,
    indexGeneratedAt: meta?.generatedAt,
    hits: hits.slice(0, limit),
  };
}

export async function listTags(
  bucket: R2Bucket,
  config: KistaConfig
): Promise<Array<{ tag: string; count: number }>> {
  const fulltext = await loadFulltextIndex(bucket, config);
  if (!fulltext) return [];
  const counts = new Map<string, { display: string; count: number }>();
  for (const doc of fulltext.docs) {
    for (const tag of doc.tags ?? []) {
      const key = tag.toLowerCase();
      const cur = counts.get(key);
      if (cur) {
        cur.count++;
      } else {
        counts.set(key, { display: tag, count: 1 });
      }
    }
  }
  return Array.from(counts.values())
    .map((v) => ({ tag: v.display, count: v.count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}

function commonDirScore(a: string, b: string): number {
  const pa = a.split("/");
  const pb = b.split("/");
  pa.pop();
  pb.pop();
  let score = 0;
  const len = Math.min(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    if (pa[i] === pb[i]) score++;
    else break;
  }
  return score;
}

export async function resolveWikilinks(
  bucket: R2Bucket,
  config: KistaConfig,
  targets: string[],
  fromPath: string
): Promise<Record<string, string | null>> {
  const meta = await loadMetaIndex(bucket, config);
  const out: Record<string, string | null> = {};
  if (!meta) {
    for (const t of targets) out[t] = null;
    return out;
  }

  const fileSet = new Set(meta.files.map((f) => f[0]));
  const fromDir = fromPath.includes("/") ? fromPath.slice(0, fromPath.lastIndexOf("/")) : "";

  for (const rawTarget of targets) {
    // Strip optional #heading or ^block suffix
    const cleanTarget = rawTarget.split("#")[0]?.trim() ?? "";
    if (!cleanTarget) {
      out[rawTarget] = null;
      continue;
    }

    // 1. Direct exact path match (or with .md)
    const directCandidates = [
      cleanTarget,
      `${cleanTarget}.md`,
      fromDir ? `${fromDir}/${cleanTarget}` : "",
      fromDir ? `${fromDir}/${cleanTarget}.md` : "",
    ].filter(Boolean);

    let resolved: string | null = null;
    for (const c of directCandidates) {
      if (fileSet.has(c)) {
        resolved = c;
        break;
      }
    }

    // 2. Lookup in wikilinks map (basename / alias), picking closest to fromPath
    if (!resolved) {
      const key = cleanTarget.normalize("NFC").toLowerCase();
      const baseKey = cleanTarget.split("/").pop()?.normalize("NFC").toLowerCase() ?? key;
      const match = meta.wikilinks[key] ?? meta.wikilinks[baseKey];
      if (typeof match === "string") {
        resolved = match;
      } else if (Array.isArray(match) && match.length > 0) {
        const sorted = [...match].sort(
          (a, b) => commonDirScore(b, fromPath) - commonDirScore(a, fromPath) || a.length - b.length
        );
        resolved = sorted[0] ?? null;
      }
    }

    out[rawTarget] = resolved;
  }

  return out;
}
