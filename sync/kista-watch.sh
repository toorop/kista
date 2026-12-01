#!/usr/bin/env bash
# Kista real-time filesystem / Syncthing watcher with debounce and max-wait cap.
# Triggers kista-sync.sh after changes settle.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONFIG_FILE="${KISTA_CONFIG:-}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --config)
      CONFIG_FILE="$2"
      shift 2
      ;;
    -h|--help)
      echo "Usage: $0 [--config PATH]"
      exit 0
      ;;
    *)
      echo "[kista-watch] Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

if [[ -z "$CONFIG_FILE" ]]; then
  if [[ -f "$HOME/.config/kista/config.env" ]]; then
    CONFIG_FILE="$HOME/.config/kista/config.env"
  elif [[ -f "/etc/kista/config.env" ]]; then
    CONFIG_FILE="/etc/kista/config.env"
  elif [[ -f "$SCRIPT_DIR/config.env" ]]; then
    CONFIG_FILE="$SCRIPT_DIR/config.env"
  else
    echo "[kista-watch] Error: no config.env found" >&2
    exit 1
  fi
fi

# shellcheck disable=SC1090
source "$CONFIG_FILE"

: "${KISTA_SOURCE_DIR:?KISTA_SOURCE_DIR must be set in $CONFIG_FILE}"
KISTA_WATCH_MODE="${KISTA_WATCH_MODE:-auto}"
KISTA_DEBOUNCE_SECONDS="${KISTA_DEBOUNCE_SECONDS:-45}"
KISTA_MAX_WAIT_SECONDS="${KISTA_MAX_WAIT_SECONDS:-300}"
KISTA_SYNC_SCRIPT="${KISTA_SYNC_SCRIPT:-$SCRIPT_DIR/kista-sync.sh}"

log() {
  printf '[kista-watch] %s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"
}

run_sync() {
  log "Triggering sync..."
  if ! "$KISTA_SYNC_SCRIPT" --config "$CONFIG_FILE"; then
    log "Warning: kista-sync.sh exited with status $?"
  fi
}

watch_inotify() {
  if ! command -v inotifywait >/dev/null 2>&1; then
    echo "[kista-watch] Error: inotifywait not found. Install inotify-tools." >&2
    exit 1
  fi

  # Ignore Syncthing temp files, .stfolder, .git, swap files
  local exclude_regex='(/\.stfolder/|/\.stversions/|/\.git/|\.syncthing\.[^/]+\.tmp$|~syncthing~[^/]+\.tmp$|\.sw[px]$|~$|\.DS_Store$|Thumbs\.db$)'

  log "Watching $KISTA_SOURCE_DIR via inotifywait (debounce=${KISTA_DEBOUNCE_SECONDS}s, max_wait=${KISTA_MAX_WAIT_SECONDS}s)"

  local dirty=0
  local first_event_ts=0

  # Stream events via process substitution so we can debounce with read -t
  exec 3< <(
    inotifywait -m -r -q \
      --exclude "$exclude_regex" \
      -e close_write,moved_to,moved_from,delete,create \
      --format '%e %w%f' \
      "$KISTA_SOURCE_DIR"
  )

  trap 'exec 3<&-; log "Stopping watcher."; exit 0' INT TERM

  while true; do
    if [[ "$dirty" -eq 0 ]]; then
      if IFS= read -r event <&3; then
        dirty=1
        first_event_ts="$(date +%s)"
        log "Change detected: $event (debouncing ${KISTA_DEBOUNCE_SECONDS}s)"
      else
        log "inotifywait stream ended unexpectedly; exiting so systemd can restart."
        exit 1
      fi
    else
      local now elapsed remaining timeout
      now="$(date +%s)"
      elapsed=$(( now - first_event_ts ))
      remaining=$(( KISTA_MAX_WAIT_SECONDS - elapsed ))
      if (( remaining <= 0 )); then
        log "Max wait (${KISTA_MAX_WAIT_SECONDS}s) reached during continuous changes."
        dirty=0
        run_sync
        continue
      fi

      timeout="$KISTA_DEBOUNCE_SECONDS"
      if (( remaining < timeout )); then
        timeout="$remaining"
      fi

      if IFS= read -r -t "$timeout" event <&3; then
        # More events arrived; stay dirty and keep waiting until quiet or max_wait
        continue
      else
        local rc=$?
        if (( rc > 128 )); then
          # Timeout reached -> quiet period satisfied
          dirty=0
          run_sync
        else
          log "inotifywait stream closed (rc=$rc); exiting."
          exit 1
        fi
      fi
    fi
  done
}

watch_syncthing() {
  : "${KISTA_SYNCTHING_URL:=http://127.0.0.1:8384}"
  : "${KISTA_SYNCTHING_API_KEY:?KISTA_SYNCTHING_API_KEY must be set for syncthing mode}"

  log "Watching Syncthing events at $KISTA_SYNCTHING_URL (debounce=${KISTA_DEBOUNCE_SECONDS}s)"
  local since=0

  # Prime 'since' to latest event ID without replaying history
  since="$(curl -fsS -H "X-API-Key: $KISTA_SYNCTHING_API_KEY" \
    "${KISTA_SYNCTHING_URL}/rest/events?limit=1&timeout=1" 2>/dev/null \
    | jq -r '.[-1].id // 0')"

  while true; do
    local resp
    if ! resp="$(curl -fsS -H "X-API-Key: $KISTA_SYNCTHING_API_KEY" \
      "${KISTA_SYNCTHING_URL}/rest/events?since=${since}&events=LocalIndexUpdated,ItemFinished,FolderCompletion&timeout=60" 2>/dev/null)"; then
      log "Warning: failed to poll Syncthing API, retrying in 10s..."
      sleep 10
      continue
    fi

    local count
    count="$(printf '%s' "$resp" | jq 'length')"
    if [[ "$count" -gt 0 ]]; then
      since="$(printf '%s' "$resp" | jq -r '.[-1].id')"
      log "Received $count Syncthing event(s) (last id=$since). Waiting ${KISTA_DEBOUNCE_SECONDS}s..."
      sleep "$KISTA_DEBOUNCE_SECONDS"
      # Drain any events that arrived during debounce
      local drain
      if drain="$(curl -fsS -H "X-API-Key: $KISTA_SYNCTHING_API_KEY" \
        "${KISTA_SYNCTHING_URL}/rest/events?since=${since}&events=LocalIndexUpdated,ItemFinished,FolderCompletion&timeout=1" 2>/dev/null)"; then
        local dcount
        dcount="$(printf '%s' "$drain" | jq 'length')"
        if [[ "$dcount" -gt 0 ]]; then
          since="$(printf '%s' "$drain" | jq -r '.[-1].id')"
        fi
      fi
      run_sync
    fi
  done
}

watch_fswatch() {
  if ! command -v fswatch >/dev/null 2>&1; then
    echo "[kista-watch] Error: fswatch not found. Install it (e.g. brew install fswatch)." >&2
    exit 1
  fi

  local exclude_regex='(/\.stfolder/|/\.stversions/|/\.git/|\.syncthing\.[^/]+\.tmp$|~syncthing~[^/]+\.tmp$|\.sw[px]$|~$|\.DS_Store$|Thumbs\.db$)'

  log "Watching $KISTA_SOURCE_DIR via fswatch (debounce=${KISTA_DEBOUNCE_SECONDS}s, max_wait=${KISTA_MAX_WAIT_SECONDS}s)"

  local dirty=0
  local first_event_ts=0

  exec 3< <(
    fswatch -r --exclude "$exclude_regex" "$KISTA_SOURCE_DIR"
  )

  trap 'exec 3<&-; log "Stopping watcher."; exit 0' INT TERM

  while true; do
    if [[ "$dirty" -eq 0 ]]; then
      if IFS= read -r event <&3; then
        dirty=1
        first_event_ts="$(date +%s)"
        log "Change detected: $event (debouncing ${KISTA_DEBOUNCE_SECONDS}s)"
      else
        log "fswatch stream ended unexpectedly; exiting."
        exit 1
      fi
    else
      local now elapsed remaining timeout
      now="$(date +%s)"
      elapsed=$(( now - first_event_ts ))
      remaining=$(( KISTA_MAX_WAIT_SECONDS - elapsed ))
      if (( remaining <= 0 )); then
        log "Max wait (${KISTA_MAX_WAIT_SECONDS}s) reached during continuous changes."
        dirty=0
        run_sync
        continue
      fi

      timeout="$KISTA_DEBOUNCE_SECONDS"
      if (( remaining < timeout )); then
        timeout="$remaining"
      fi

      if IFS= read -r -t "$timeout" event <&3; then
        continue
      else
        local rc=$?
        if (( rc > 128 )); then
          dirty=0
          run_sync
        else
          log "fswatch stream closed (rc=$rc); exiting."
          exit 1
        fi
      fi
    fi
  done
}

case "$KISTA_WATCH_MODE" in
  auto)
    if command -v inotifywait >/dev/null 2>&1; then
      watch_inotify
    elif command -v fswatch >/dev/null 2>&1; then
      watch_fswatch
    else
      echo "[kista-watch] Error: neither inotifywait nor fswatch found." >&2
      exit 1
    fi
    ;;
  inotify)
    watch_inotify
    ;;
  fswatch)
    watch_fswatch
    ;;
  syncthing)
    watch_syncthing
    ;;
  *)
    echo "[kista-watch] Invalid KISTA_WATCH_MODE: $KISTA_WATCH_MODE (expected 'auto', 'inotify', 'fswatch', or 'syncthing')" >&2
    exit 2
    ;;
esac
