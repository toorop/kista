#!/usr/bin/env python3
"""
Kista Search & Wikilinks Indexer.

Scans a local directory and builds two compact gzipped JSON indexes for
the Kista Cloudflare Worker:
  1. meta.json.gz     - Stats, full file listing [path, size, mtime], and Obsidian wikilinks map.
  2. fulltext.json.gz - Full-text documents (title, frontmatter tags/aliases, headings, body).

Uses Python 3 standard library only (zero external dependencies).
"""

from __future__ import annotations

import argparse
import datetime as dt
import fnmatch
import gzip
import json
import os
import re
import sys
import unicodedata
from pathlib import Path
from typing import Any

DEFAULT_EXTENSIONS = {
    "md", "txt", "json", "yaml", "yml", "toml", "ini", "cfg", "conf",
    "sh", "bash", "zsh", "py", "js", "ts", "jsx", "tsx", "html", "css",
    "scss", "sql", "csv", "xml", "org", "rst", "tex", "go", "rs", "c",
    "cpp", "h", "java", "rb", "php", "lua",
}

FRONTMATTER_RE = re.compile(r"\A---\s*\r?\n(.*?)\r?\n---\s*(?:\r?\n|\Z)", re.DOTALL)
HEADING_RE = re.compile(r"^#{1,6}\s+(.+?)\s*#*\s*$", re.MULTILINE)
INLINE_TAG_RE = re.compile(r"(?:^|[\s(])#([A-Za-zÀ-ÿ0-9][A-Za-zÀ-ÿ0-9_/-]{1,60})")
CODE_FENCE_RE = re.compile(r"```.*?```", re.DOTALL)
WS_RE = re.compile(r"[ \t]+")
MULTI_NL_RE = re.compile(r"\n{3,}")


def load_excludes(excludes_path: str | None, trash_prefix: str, meta_prefix: str) -> tuple[set[str], list[str]]:
    """Parse rclone-style exclude patterns into directory names and glob patterns."""
    dir_names: set[str] = {".stfolder", ".stversions", ".git"}
    patterns: list[str] = []

    if trash_prefix:
        dir_names.add(trash_prefix.strip("/"))
    if meta_prefix:
        dir_names.add(meta_prefix.strip("/"))

    if not excludes_path or not os.path.isfile(excludes_path):
        return dir_names, patterns

    with open(excludes_path, "r", encoding="utf-8", errors="ignore") as f:
        for raw in f:
            line = raw.strip()
            if not line or line.startswith("#"):
                continue
            if line.endswith("/**"):
                base = line[:-3].lstrip("/")
                if "/" not in base:
                    dir_names.add(base)
                patterns.append(line.lstrip("/"))
            else:
                patterns.append(line.lstrip("/"))

    return dir_names, patterns


def is_excluded(rel_path: str, name: str, patterns: list[str]) -> bool:
    for pat in patterns:
        if fnmatch.fnmatch(name, pat) or fnmatch.fnmatch(rel_path, pat):
            return True
    return False


def parse_simple_yaml_frontmatter(fm_text: str) -> dict[str, Any]:
    """Minimal, dependency-free YAML frontmatter parser for title, tags, aliases."""
    result: dict[str, Any] = {"title": "", "tags": [], "aliases": []}
    lines = fm_text.splitlines()
    current_list_key: str | None = None

    for raw in lines:
        line = raw.rstrip()
        if not line or line.lstrip().startswith("#"):
            continue

        # List item under active key
        if current_list_key and re.match(r"^\s+-\s+", line):
            val = re.sub(r"^\s+-\s+", "", line).strip().strip("'\"")
            if val:
                result[current_list_key].append(val)
            continue

        # Top-level key: value
        m = re.match(r"^([A-Za-z0-9_-]+)\s*:\s*(.*)$", line)
        if not m:
            current_list_key = None
            continue

        key = m.group(1).lower()
        val = m.group(2).strip()
        current_list_key = None

        if key == "title":
            result["title"] = val.strip("'\"")
        elif key in ("tags", "tag", "aliases", "alias"):
            target_key = "tags" if key in ("tags", "tag") else "aliases"
            if not val:
                current_list_key = target_key
            elif val.startswith("[") and val.endswith("]"):
                inner = val[1:-1]
                items = [x.strip().strip("'\"") for x in inner.split(",") if x.strip()]
                result[target_key].extend(items)
            else:
                # Space or comma separated tags
                parts = re.split(r"[,\s]+", val)
                result[target_key].extend([p.strip("'\"#") for p in parts if p.strip()])

    # Normalize tags (strip leading #, deduplicate preserving order)
    seen: set[str] = set()
    clean_tags: list[str] = []
    for t in result["tags"]:
        t_clean = t.lstrip("#").strip()
        low = t_clean.lower()
        if t_clean and low not in seen:
            seen.add(low)
            clean_tags.append(t_clean)
    result["tags"] = clean_tags
    return result


def add_wikilink(wikilinks: dict[str, str | list[str]], key: str, rel_path: str) -> None:
    norm_key = unicodedata.normalize("NFC", key).strip().lower()
    if not norm_key:
        return
    existing = wikilinks.get(norm_key)
    if existing is None:
        wikilinks[norm_key] = rel_path
    elif isinstance(existing, str):
        if existing != rel_path:
            wikilinks[norm_key] = [existing, rel_path]
    else:
        if rel_path not in existing:
            existing.append(rel_path)


def extract_doc(full_path: str, rel_path: str, ext: str, max_bytes: int) -> tuple[dict[str, Any] | None, list[str]]:
    """Read and parse a text/markdown file into a compact search document."""
    try:
        with open(full_path, "rb") as f:
            raw = f.read(max_bytes + 1)
    except OSError:
        return None, []

    if not raw or b"\x00" in raw[:4096]:
        return None, []

    truncated = len(raw) > max_bytes
    if truncated:
        raw = raw[:max_bytes]

    text = raw.decode("utf-8", errors="replace")
    text = unicodedata.normalize("NFC", text).replace("\r\n", "\n")

    title = ""
    tags: list[str] = []
    aliases: list[str] = []
    headings: list[str] = []
    body = text

    if ext == "md":
        fm_match = FRONTMATTER_RE.match(text)
        if fm_match:
            fm = parse_simple_yaml_frontmatter(fm_match.group(1))
            title = fm["title"]
            tags = fm["tags"]
            aliases = fm["aliases"]
            body = text[fm_match.end():]

        headings = [h.strip() for h in HEADING_RE.findall(body)[:40]]
        if not title and headings:
            title = headings[0]

        # Extract inline #tags outside code fences
        body_no_code = CODE_FENCE_RE.sub("", body)
        tag_seen = {t.lower() for t in tags}
        for m in INLINE_TAG_RE.finditer(body_no_code):
            tag = m.group(1).rstrip(".,;:!?")
            if tag and not tag.isdigit() and tag.lower() not in tag_seen:
                tag_seen.add(tag.lower())
                tags.append(tag)

    # Compact whitespace slightly while preserving line structure for readable snippets
    compact = "\n".join(WS_RE.sub(" ", line).strip() for line in body.split("\n"))
    compact = MULTI_NL_RE.sub("\n\n", compact).strip()

    doc: dict[str, Any] = {"p": rel_path}
    if title:
        doc["t"] = title
    if tags:
        doc["tags"] = tags[:50]
    if aliases:
        doc["aliases"] = aliases[:30]
    if headings:
        doc["h"] = headings[:30]
    if compact:
        doc["c"] = compact
    return doc, aliases


def build_index(
    source_dir: str,
    out_dir: str,
    excludes_path: str | None,
    trash_prefix: str,
    meta_prefix: str,
    extensions: set[str],
    max_file_bytes: int,
) -> dict[str, Any]:
    root = os.path.abspath(source_dir)
    if not os.path.isdir(root):
        raise SystemExit(f"Source directory does not exist: {root}")

    dir_excludes, glob_excludes = load_excludes(excludes_path, trash_prefix, meta_prefix)

    files: list[list[Any]] = []
    docs: list[dict[str, Any]] = []
    wikilinks: dict[str, str | list[str]] = {}
    total_dirs = 0
    total_bytes = 0

    for dirpath, dirnames, filenames in os.walk(root, topdown=True, followlinks=False):
        rel_dir = os.path.relpath(dirpath, root)
        rel_dir_posix = "" if rel_dir == "." else rel_dir.replace(os.sep, "/")

        # Prune excluded directories in-place
        kept_dirs: list[str] = []
        for d in sorted(dirnames):
            d_rel = f"{rel_dir_posix}/{d}" if rel_dir_posix else d
            if d in dir_excludes or is_excluded(d_rel, d, glob_excludes):
                continue
            kept_dirs.append(d)
        dirnames[:] = kept_dirs
        total_dirs += len(kept_dirs)

        for fname in sorted(filenames):
            rel_path = f"{rel_dir_posix}/{fname}" if rel_dir_posix else fname
            rel_path = unicodedata.normalize("NFC", rel_path)
            if is_excluded(rel_path, fname, glob_excludes):
                continue

            full_path = os.path.join(dirpath, fname)
            try:
                st = os.lstat(full_path)
            except OSError:
                continue
            if not os.path.isfile(full_path):
                continue

            size = int(st.st_size)
            mtime = int(st.st_mtime)
            total_bytes += size
            files.append([rel_path, size, mtime])

            # Register wikilink targets: basename with ext, and without .md for markdown notes
            add_wikilink(wikilinks, fname, rel_path)
            ext = Path(fname).suffix.lower().lstrip(".")
            if ext == "md":
                stem = Path(fname).stem
                add_wikilink(wikilinks, stem, rel_path)

            if ext in extensions and size > 0:
                doc, aliases = extract_doc(full_path, rel_path, ext, max_file_bytes)
                if doc:
                    docs.append(doc)
                for alias in aliases:
                    add_wikilink(wikilinks, alias, rel_path)

    now_iso = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    stats = {
        "totalFiles": len(files),
        "totalDirs": total_dirs,
        "totalBytes": total_bytes,
        "indexedDocs": len(docs),
    }

    meta_payload = {
        "version": 1,
        "generatedAt": now_iso,
        "stats": stats,
        "files": files,
        "wikilinks": wikilinks,
    }
    fulltext_payload = {
        "version": 1,
        "generatedAt": now_iso,
        "docs": docs,
    }

    os.makedirs(out_dir, exist_ok=True)
    meta_file = os.path.join(out_dir, "meta.json.gz")
    fulltext_file = os.path.join(out_dir, "fulltext.json.gz")

    with gzip.open(meta_file, "wt", encoding="utf-8", compresslevel=6) as gz:
        json.dump(meta_payload, gz, ensure_ascii=False, separators=(",", ":"))

    with gzip.open(fulltext_file, "wt", encoding="utf-8", compresslevel=6) as gz:
        json.dump(fulltext_payload, gz, ensure_ascii=False, separators=(",", ":"))

    return {
        "stats": stats,
        "metaBytes": os.path.getsize(meta_file),
        "fulltextBytes": os.path.getsize(fulltext_file),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Build Kista search & wikilinks indexes.")
    parser.add_argument("--source", required=True, help="Local source directory to scan")
    parser.add_argument("--out", required=True, help="Output directory for meta.json.gz and fulltext.json.gz")
    parser.add_argument("--excludes", default="", help="Path to rclone-excludes.txt")
    parser.add_argument("--trash-prefix", default="_trash", help="Trash prefix to ignore")
    parser.add_argument("--meta-prefix", default="_kista", help="Metadata prefix to ignore")
    parser.add_argument("--max-file-bytes", type=int, default=262144, help="Max text bytes per indexed file")
    parser.add_argument("--extensions", default="", help="Comma-separated extensions to full-text index")
    args = parser.parse_args()

    exts = (
        {e.strip().lower().lstrip(".") for e in args.extensions.split(",") if e.strip()}
        if args.extensions
        else DEFAULT_EXTENSIONS
    )

    summary = build_index(
        source_dir=args.source,
        out_dir=args.out,
        excludes_path=args.excludes or None,
        trash_prefix=args.trash_prefix,
        meta_prefix=args.meta_prefix,
        extensions=exts,
        max_file_bytes=args.max_file_bytes,
    )
    print(json.dumps(summary, ensure_ascii=False))


if __name__ == "__main__":
    main()
