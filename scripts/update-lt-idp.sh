#!/usr/bin/env bash
# One-command LT-IDP update for Linux (PM2 / systemd web installs).
#
# Usage (from install dir or anywhere):
#   ./scripts/update-lt-idp.sh
#   BRANCH=main INSTALL_DIR=/opt/lt-idp ./scripts/update-lt-idp.sh
#
# Env:
#   INSTALL_DIR   – app root (default: parent of scripts/)
#   BRANCH        – git branch to update to (default: main)
#   SKIP_NATIVE   – set to 1 to skip npm run rebuild:native
#   RESTART_DELAY – seconds to wait before starting (default 0; UI uses ~3)
#   PM2_APP       – PM2 process name (default: lt-idp)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_DIR="${INSTALL_DIR:-$(cd "$SCRIPT_DIR/.." && pwd)}"
BRANCH="${BRANCH:-main}"
PM2_APP="${PM2_APP:-lt-idp}"
SKIP_NATIVE="${SKIP_NATIVE:-0}"
RESTART_DELAY="${RESTART_DELAY:-0}"

cd "$INSTALL_DIR"

DATA_DIR="${DATA_DIR:-$INSTALL_DIR/data}"
LOG_DIR="$DATA_DIR/logs"
mkdir -p "$LOG_DIR"
LOG_FILE="$LOG_DIR/update-$(date +%Y%m%d-%H%M%S).log"
LOCK_FILE="$DATA_DIR/update.lock"

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*"; }

exec > >(tee -a "$LOG_FILE") 2>&1

if [[ -f "$LOCK_FILE" ]]; then
  old_pid="$(head -1 "$LOCK_FILE" 2>/dev/null || true)"
  if [[ -n "${old_pid:-}" ]] && kill -0 "$old_pid" 2>/dev/null; then
    log "ERROR: update already running (pid $old_pid). Lock: $LOCK_FILE"
    exit 1
  fi
  log "Removing stale update lock"
  rm -f "$LOCK_FILE"
fi
echo $$ > "$LOCK_FILE"
trap 'rm -f "$LOCK_FILE"' EXIT

log "=== LT-IDP update ==="
log "Install dir: $INSTALL_DIR"
log "Branch:      $BRANCH"
log "Log file:    $LOG_FILE"

if [[ "$RESTART_DELAY" =~ ^[0-9]+$ ]] && [[ "$RESTART_DELAY" -gt 0 ]]; then
  log "Waiting ${RESTART_DELAY}s before update (so the UI can finish)..."
  sleep "$RESTART_DELAY"
fi

if [[ ! -d .git ]]; then
  log "ERROR: $INSTALL_DIR is not a git checkout"
  exit 1
fi

if ! command -v git >/dev/null; then
  log "ERROR: git not found"
  exit 1
fi
if ! command -v npm >/dev/null; then
  log "ERROR: npm not found"
  exit 1
fi

# Drop local edits to generated PM2 ecosystem so pull is never blocked
git checkout -- ecosystem.config.cjs 2>/dev/null || true

log "[1/5] Fetching origin..."
git fetch origin

log "[2/5] Checking out $BRANCH..."
git checkout "$BRANCH"
if ! git pull --ff-only origin "$BRANCH"; then
  log "ERROR: could not fast-forward to origin/$BRANCH (local commits or conflicts?)"
  log "        Resolve manually, then re-run this script."
  exit 1
fi
log "Now at: $(git rev-parse --short HEAD) ($(git rev-parse --abbrev-ref HEAD))"

npm_install() {
  # PM2 / systemd often set NODE_ENV=production; that would skip vite/typescript.
  # Force full install (also reinforced by project .npmrc).
  env -u NODE_ENV npm install --no-audit --no-fund --include=dev
}

build_web() {
  if [[ ! -x node_modules/.bin/vite ]] && [[ ! -f node_modules/vite/bin/vite.js ]]; then
    log "ERROR: vite is missing after npm install (incomplete install / network timeout?)."
    return 1
  fi
  env -u NODE_ENV npm run build:web
}

# PM2 / systemd often set NODE_ENV=production; that would skip vite/typescript.
log "[3/5] npm install (including build tools)..."
npm_install

log "[4/5] Building web app (frontend + server)..."
if ! build_web; then
  log "ERROR: build:web failed."
  log "        Often caused by a corrupted node_modules (e.g. lodash Unexpected character)."
  log "        Retrying with a clean install..."
  rm -rf node_modules
  npm_install
  if ! build_web; then
    log "ERROR: build:web still failed after clean install. NOT restarting the service."
    log "        Inspect the log above, then fix manually and re-run this script."
    exit 1
  fi
fi

if [[ "$SKIP_NATIVE" != "1" ]]; then
  log "[4b/5] Rebuilding native modules (best effort)..."
  npm run rebuild:native || log "WARNING: rebuild:native failed (continuing)"
fi

log "[5/5] Restarting service..."
if command -v pm2 >/dev/null 2>&1; then
  if pm2 describe "$PM2_APP" >/dev/null 2>&1; then
    pm2 restart "$PM2_APP"
  else
    log "PM2 app '$PM2_APP' not found; trying 'pm2 restart all'"
    pm2 restart all || true
  fi
  pm2 save >/dev/null 2>&1 || true
elif systemctl list-units --type=service --all 2>/dev/null | grep -q 'lt-idp'; then
  if systemctl is-active --quiet lt-idp 2>/dev/null || systemctl is-enabled --quiet lt-idp 2>/dev/null; then
    sudo systemctl restart lt-idp
  fi
else
  log "WARNING: no PM2 app or systemd unit found — restart the app manually"
fi

log "=== Update complete ==="
log "Commit: $(git rev-parse --short HEAD)"
log "Open the UI and hard-refresh the browser (Ctrl+Shift+R)."
