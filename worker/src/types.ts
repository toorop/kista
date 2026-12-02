export interface Env {
  BUCKET: R2Bucket;
  SITE_TITLE?: string;
  TRASH_PREFIX?: string;
  META_PREFIX?: string;
  MAX_ZIP_BYTES?: string;
  MAX_ZIP_FILES?: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  ENABLE_SHARES?: string;
}

export interface KistaConfig {
  siteTitle: string;
  trashPrefix: string;
  metaPrefix: string;
  maxZipBytes: number;
  maxZipFiles: number;
  accessTeamDomain: string;
  accessAud: string;
  enableShares: boolean;
}

export function getConfig(env: Env): KistaConfig {
  const cleanPrefix = (v: string | undefined, fallback: string) =>
    (v ?? fallback).trim().replace(/^\/+|\/+$/g, "");
  const sharesRaw = (env.ENABLE_SHARES ?? "true").trim().toLowerCase();
  const enableShares = sharesRaw !== "false" && sharesRaw !== "0" && sharesRaw !== "no";
  return {
    siteTitle: (env.SITE_TITLE || "Kista").trim(),
    trashPrefix: cleanPrefix(env.TRASH_PREFIX, "_trash"),
    metaPrefix: cleanPrefix(env.META_PREFIX, "_kista"),
    maxZipBytes: Math.max(1024 * 1024, Number(env.MAX_ZIP_BYTES || 536870912)),
    maxZipFiles: Math.max(1, Number(env.MAX_ZIP_FILES || 2000)),
    accessTeamDomain: (env.ACCESS_TEAM_DOMAIN || "").trim().replace(/\/+$/g, ""),
    accessAud: (env.ACCESS_AUD || "").trim(),
    enableShares,
  };
}

export type ShareTargetType = "file" | "folder";
export type ShareMode = "view" | "download";
export type ShareStatus = "active" | "expired" | "exhausted";

export interface ShareRecord {
  token: string;
  path: string;
  type: ShareTargetType;
  mode: ShareMode;
  label?: string;
  createdAt: string;
  createdBy?: string | null;
  expiresAt: string | null;
  maxAccesses: number | null;
  accessCount: number;
  lastAccessedAt: string | null;
  lastVisitorHash?: string | null;
  grantSecret: string;
}

export interface ShareSummary {
  token: string;
  path: string;
  name: string;
  type: ShareTargetType;
  mode: ShareMode;
  label?: string;
  createdAt: string;
  createdBy?: string | null;
  expiresAt: string | null;
  maxAccesses: number | null;
  accessCount: number;
  lastAccessedAt: string | null;
  status: ShareStatus;
}

export interface ShareGuestContext {
  token: string;
  grant: string;
  name: string;
  type: ShareTargetType;
  mode: ShareMode;
  label?: string;
  expiresAt: string | null;
  maxAccesses: number | null;
  accessCount: number;
  fileSize?: number;
  fileUploaded?: string;
  fileContentType?: string;
}

export interface IndexStats {
  totalFiles: number;
  totalDirs: number;
  totalBytes: number;
  indexedDocs: number;
}

// Tuple: [relPath, sizeBytes, mtimeUnixSec]
export type MetaFileTuple = [string, number, number];

export interface MetaIndex {
  version: number;
  generatedAt: string;
  stats: IndexStats;
  files: MetaFileTuple[];
  wikilinks: Record<string, string | string[]>;
}

export interface IndexedDoc {
  p: string;
  t?: string;
  tags?: string[];
  aliases?: string[];
  h?: string[];
  c?: string;
}

export interface FulltextIndex {
  version: number;
  generatedAt: string;
  docs: IndexedDoc[];
}

export interface DirectoryEntry {
  name: string;
  path: string;
  type: "folder" | "file";
  size?: number;
  uploaded?: string;
  ext?: string;
  category?: FileCategory;
}

export type FileCategory =
  | "md"
  | "doc"
  | "image"
  | "code"
  | "media"
  | "archive"
  | "other";

export interface SnippetPart {
  text: string;
  highlight: boolean;
}

export interface SearchHit {
  path: string;
  name: string;
  dir: string;
  size: number;
  mtime: number;
  ext: string;
  category: FileCategory;
  score: number;
  title?: string;
  tags?: string[];
  matchedIn: string[];
  snippet?: SnippetPart[];
  inTrash?: boolean;
}

export interface SearchResponse {
  query: string;
  total: number;
  returned: number;
  tookMs: number;
  indexed: boolean;
  indexGeneratedAt?: string;
  hits: SearchHit[];
}
