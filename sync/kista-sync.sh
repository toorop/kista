#!/usr/bin/env bash
# Kista sync runner: syncs a local directory to Cloudflare R2 with dated trash
# backups, flock overlap protection, and optional full-text/wikilink search indexing.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DRY_RUN=0
INDEX_ONLY=0
CONFIG_FILE="${KISTA_CONFIG:-}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --index-only)
      INDEX_ONLY=1
      shift
      ;;
    --config)
      CONFIG_FILE="$2"
      shift 2
      ;;
    -h|--help)
      echo "Usage: $0 [--config PATH] [--dry-run] [--index-only]"
      exit 0
      ;;
    *)
      echo "[kista-sync] Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

# Locate config file
if [[ -z "$CONFIG_FILE" ]]; then
  if [[ -f "$HOME/.config/kista/config.env" ]]; then
    CONFIG_FILE="$HOME/.config/kista/config.env"
  elif [[ -f "/etc/kista/config.env" ]]; then
    CONFIG_FILE="/etc/kista/config.env"
  elif [[ -f "$SCRIPT_DIR/config.env" ]]; then
    CONFIG_FILE="$SCRIPT_DIR/config.env"
  else
    echo "[kista-sync] Error: no config.env found (checked \$KISTA_CONFIG, ~/.config/kista/config.env, /etc/kista/config.env)" >&2
    exit 1
  fi
fi

# shellcheck disable=SC1090
source "$CONFIG_FILE"

: "${KISTA_SOURCE_DIR:?KISTA_SOURCE_DIR must be set in $CONFIG_FILE}"
: "${KISTA_R2_REMOTE:?KISTA_R2_REMOTE must be set in $CONFIG_FILE}"
: "${KISTA_R2_BUCKET:?KISTA_R2_BUCKET must be set in $CONFIG_FILE}"

KISTA_TRASH_PREFIX="${KISTA_TRASH_PREFIX:-_trash}"
KISTA_META_PREFIX="${KISTA_META_PREFIX:-_kista}"
KISTA_TRANSFERS="${KISTA_TRANSFERS:-8}"
KISTA_CHECKERS="${KISTA_CHECKERS:-16}"
KISTA_LOCK_FILE="${KISTA_LOCK_FILE:-/tmp/kista-sync.lock}"
KISTA_ENABLE_INDEX="${KISTA_ENABLE_INDEX:-1}"
KISTA_INDEX_MAX_FILE_BYTES="${KISTA_INDEX_MAX_FILE_BYTES:-262144}"
KISTA_INDEX_EXTENSIONS="${KISTA_INDEX_EXTENSIONS:-}"

if [[ ! -d "$KISTA_SOURCE_DIR" ]]; then
  echo "[kista-sync] Error: source directory does not exist: $KISTA_SOURCE_DIR" >&2
  exit 1
fi

log() {
  printf '[kista-sync] %s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"
}

# Prevent overlapping sync executions (uses flock on Linux, POSIX mkdir lock fallback on macOS)
LOCK_DIR=""
TMP_INDEX_DIR=""
cleanup() {
  [[ -n "$TMP_INDEX_DIR" ]] && rm -rf "$TMP_INDEX_DIR"
  [[ -n "$LOCK_DIR" ]] && rm -rf "$LOCK_DIR"
}
trap cleanup EXIT

if command -v flock >/dev/null 2>&1; then
  exec 9>"$KISTA_LOCK_FILE"
  if ! flock -n 9; then
    log "Another sync is already running (lock: $KISTA_LOCK_FILE). Skipping."
    exit 0
  fi
else
  LOCK_DIR="${KISTA_LOCK_FILE}.d"
  if ! mkdir "$LOCK_DIR" 2>/dev/null; then
    # Check if owning PID is still alive to avoid stale lock after a crash
    if [[ -f "$LOCK_DIR/pid" ]]; then
      OLD_PID="$(cat "$LOCK_DIR/pid" 2>/dev/null || true)"
      if [[ -n "$OLD_PID" ]] && kill -0 "$OLD_PID" 2>/dev/null; then
        log "Another sync is already running (pid: $OLD_PID). Skipping."
        exit 0
      fi
      rm -rf "$LOCK_DIR"
      mkdir "$LOCK_DIR" 2>/dev/null || exit 0
    else
      log "Another sync is already running (lock: $LOCK_DIR). Skipping."
      exit 0
    fi
  fi
  printf '%s\n' "$$" > "$LOCK_DIR/pid"
fi

RCLONE_COMMON_ARGS=()
if [[ -n "${KISTA_RCLONE_CONFIG:-}" ]]; then
  RCLONE_COMMON_ARGS+=(--config "$KISTA_RCLONE_CONFIG")
fi

REMOTE_ROOT="${KISTA_R2_REMOTE}:${KISTA_R2_BUCKET}"
TODAY="$(date -u +%Y-%m-%d)"
BACKUP_DIR="${REMOTE_ROOT}/${KISTA_TRASH_PREFIX}/${TODAY}"

if [[ "$INDEX_ONLY" -eq 0 ]]; then
  SYNC_ARGS=(
    sync
    "$KISTA_SOURCE_DIR"
    "$REMOTE_ROOT"
    --backup-dir "$BACKUP_DIR"
    --exclude "/${KISTA_TRASH_PREFIX}/**"
    --exclude "/${KISTA_META_PREFIX}/**"
    --fast-list
    --transfers "$KISTA_TRANSFERS"
    --checkers "$KISTA_CHECKERS"
    --delete-after
    --stats-one-line
    --stats 30s
    --log-level INFO
  )

  if [[ -n "${KISTA_EXCLUDES_FILE:-}" && -f "$KISTA_EXCLUDES_FILE" ]]; then
    SYNC_ARGS+=(--exclude-from "$KISTA_EXCLUDES_FILE")
  fi

  if [[ "$DRY_RUN" -eq 1 ]]; then
    SYNC_ARGS+=(--dry-run)
  fi

  log "Starting rclone sync: $KISTA_SOURCE_DIR -> $REMOTE_ROOT (trash: ${KISTA_TRASH_PREFIX}/${TODAY})"
  rclone "${RCLONE_COMMON_ARGS[@]}" "${SYNC_ARGS[@]}"
  log "rclone sync completed."
fi

if [[ "$KISTA_ENABLE_INDEX" == "1" ]]; then
  INDEX_SCRIPT="${KISTA_INDEX_SCRIPT:-$SCRIPT_DIR/kista-index.py}"
  if [[ ! -f "$INDEX_SCRIPT" ]]; then
    log "Warning: indexer script not found at $INDEX_SCRIPT, skipping index update."
    exit 0
  fi

  TMP_INDEX_DIR="$(mktemp -d /tmp/kista-index.XXXXXX)"

  log "Building search & wikilinks index..."
  INDEX_ARGS=(
    "$INDEX_SCRIPT"
    --source "$KISTA_SOURCE_DIR"
    --out "$TMP_INDEX_DIR"
    --trash-prefix "$KISTA_TRASH_PREFIX"
    --meta-prefix "$KISTA_META_PREFIX"
    --max-file-bytes "$KISTA_INDEX_MAX_FILE_BYTES"
  )
  if [[ -n "${KISTA_EXCLUDES_FILE:-}" && -f "$KISTA_EXCLUDES_FILE" ]]; then
    INDEX_ARGS+=(--excludes "$KISTA_EXCLUDES_FILE")
  fi
  if [[ -n "$KISTA_INDEX_EXTENSIONS" ]]; then
    INDEX_ARGS+=(--extensions "$KISTA_INDEX_EXTENSIONS")
  fi

  INDEX_SUMMARY="$(python3 "${INDEX_ARGS[@]}")"
  log "Index built: $INDEX_SUMMARY"

  if [[ "$DRY_RUN" -eq 1 ]]; then
    log "Dry-run enabled; skipping upload of index files."
  else
    log "Uploading index files to ${REMOTE_ROOT}/${KISTA_META_PREFIX}/..."
    rclone "${RCLONE_COMMON_ARGS[@]}" copyto \
      --header-upload "Content-Type: application/gzip" \
      "$TMP_INDEX_DIR/meta.json.gz" \
      "${REMOTE_ROOT}/${KISTA_META_PREFIX}/meta.json.gz"
    rclone "${RCLONE_COMMON_ARGS[@]}" copyto \
      --header-upload "Content-Type: application/gzip" \
      "$TMP_INDEX_DIR/fulltext.json.gz" \
      "${REMOTE_ROOT}/${KISTA_META_PREFIX}/fulltext.json.gz"
    log "Index upload completed."
  fi
fi
