# LT-IDP — Clear install & update guide

**Repository:** https://github.com/haryowl/LT-IDP  
**Branch to use:** `main`  
**Default login:** `admin` / `admin` (change this immediately after first login)

This guide covers only the **production web** setup (browser on port **3001**), which is what we use on field PCs.

| Scenario | Go to |
|----------|--------|
| New Windows PC | [1. New installation — Windows](#1-new-installation--windows) |
| New Linux PC | [2. New installation — Linux](#2-new-installation--linux) |
| Existing Windows PC (get last ~2 weeks of updates) | [3. Update existing — Windows](#3-update-existing--windows) |
| Existing Linux PC (get last ~2 weeks of updates) | [4. Update existing — Linux](#4-update-existing--linux) |

More detail: [INSTALL-WINDOWS.md](INSTALL-WINDOWS.md) · [INSTALL-LINUX.md](INSTALL-LINUX.md)

---

## Before you start (all PCs)

1. You need network access to **GitHub** (`github.com`).
2. Use **Node.js 18, 20, or 22 (LTS)** — **not** Node 24+.
3. After any update, hard-refresh the browser: **Ctrl+Shift+R**.
4. Open the app at: `http://THIS-PC-IP:3001` (or `http://localhost:3001` on the same machine).

---

## 1. New installation — Windows

### Step 1 — Install Git

1. Download: https://git-scm.com/download/win  
2. Install with defaults.  
3. Open a **new** PowerShell and check:

```powershell
git --version
```

### Step 2 — Install Node.js 22 LTS

1. Download **Node 22 LTS** (.msi): https://nodejs.org/  
2. Install. If offered, enable tools for native modules.  
3. Open a **new** PowerShell and check:

```powershell
node -v   # must be v18 / v20 / v22 — not v24+
npm -v
```

If PowerShell blocks `npm`:

```powershell
Set-ExecutionPolicy -Scope Process Bypass
```

Or always use `npm.cmd` instead of `npm`.

### Step 3 — (Recommended) Visual Studio Build Tools

Needed if `npm install` fails on `better-sqlite3` / `node-gyp`.

1. Download: https://visualstudio.microsoft.com/visual-cpp-build-tools/  
2. Install workload **Desktop development with C++**.  
3. Open a **new** PowerShell afterward.

### Step 4 — Clone the project

```powershell
cd $HOME
git clone https://github.com/haryowl/LT-IDP.git
cd LT-IDP
git checkout main
git pull origin main
```

### Step 5 — Deploy (build + auto-start)

**Administrator PowerShell** (recommended — starts at boot even before login):

```powershell
cd $HOME\LT-IDP
Set-ExecutionPolicy -Scope Process Bypass

# If you use nvm4w, pass your real node.exe path:
.\scripts\deploy-windows.ps1 -EnableAutostart -NodeExe "C:\nvm4w\nodejs\node.exe"

# If Node came from the official .msi installer, this is usually enough:
# .\scripts\deploy-windows.ps1 -EnableAutostart
```

Defaults:

| Item | Path / value |
|------|----------------|
| Install folder | `C:\Users\<you>\LT-IDP` |
| Data folder | `C:\ProgramData\LT-IDP\data` |
| Port | `3001` |
| Task name | `LT-IDP Web` |

### Step 6 — Open and secure

1. Browser: `http://localhost:3001`  
2. Login: **admin** / **admin**  
3. Go to **Settings** and change the admin password.

### Step 7 — Confirm auto-start (optional)

```powershell
cd $HOME\LT-IDP
Set-ExecutionPolicy -Scope Process Bypass
.\scripts\install-windows-autostart.ps1 -Diagnose
```

---

## 2. New installation — Linux

Tested path: **Ubuntu** (or similar Debian-based). Install as a user that can use `sudo`.

### Step 1 — Install system packages

(The one-command deploy script also installs these; run this first if you install Node manually.)

```bash
sudo apt update
sudo apt install -y git curl build-essential python3 python3-setuptools make g++ pkg-config liblzma-dev
```

### Step 2 — Install Node.js 20 or 22 LTS

Example (Node 20):

```bash
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt install -y nodejs
node -v   # v18 / v20 / v22 — not v24+
npm -v
```

### Step 3 — One-command deploy (recommended)

```bash
curl -sSL https://raw.githubusercontent.com/haryowl/LT-IDP/main/scripts/deploy-linux.sh | bash
```

Or clone first, then run the script:

```bash
git clone https://github.com/haryowl/LT-IDP.git
cd LT-IDP
git checkout main
chmod +x scripts/deploy-linux.sh
./scripts/deploy-linux.sh
```

Defaults:

| Item | Path / value |
|------|----------------|
| Install folder | `/opt/lt-idp` |
| Data folder | `$HOME/lt-idp-data` |
| Port | `3001` |
| Process manager | PM2 app name `lt-idp` |

Custom example:

```bash
INSTALL_DIR=/opt/lt-idp DATA_DIR=/var/lib/lt-idp PORT=3001 ./scripts/deploy-linux.sh
```

### Step 4 — Open and secure

1. Browser: `http://SERVER-IP:3001`  
2. Login: **admin** / **admin**  
3. Change the password in **Settings**.

### Step 5 — Confirm PM2

```bash
pm2 status
pm2 logs lt-idp --lines 50
```

---

## 3. Update existing — Windows

Use this on a PC that **already** has LT-IDP and needs everything from the last ~2 weeks on `main` (publishers, WhatsApp alerts, System updates, sidebar groups, updater fixes, etc.).

### Option A — Command line (most reliable)

Open **PowerShell** (use **Run as Administrator** if `Start-ScheduledTask` fails with Access denied):

```powershell
cd $HOME\LT-IDP
# If your clone is elsewhere, cd to that folder instead.

Set-ExecutionPolicy -Scope Process Bypass

# Clear a stuck update lock (safe if no update is running)
Remove-Item -Force "$env:ProgramData\LT-IDP\data\update.lock" -ErrorAction SilentlyContinue
Remove-Item -Force ".\data\update.lock" -ErrorAction SilentlyContinue

# Drop common local edits that block git pull
git checkout -- ecosystem.config.cjs package-lock.json 2>$null

# Pull + install + build + restart
.\scripts\update-lt-idp.ps1 -DataDir "$env:ProgramData\LT-IDP\data"
```

If the script is missing or fails, do the same steps manually:

```powershell
cd $HOME\LT-IDP
git fetch origin
git checkout main
git pull --ff-only origin main
npm.cmd install --include=dev --no-audit --no-fund
npm.cmd run build:web

# Restart only the LT-IDP node process (prefer this over killing every node.exe)
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
  Where-Object { $_.CommandLine -like '*dist-server*server*index.js*' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-ScheduledTask -TaskName "LT-IDP Web"
```

### Option B — From the UI (after you are on a recent build)

1. Login as **admin**.  
2. Open **System** → **System updates**.  
3. Click **Check for updates**.  
4. If updates are listed, click **Update now**.  
5. Wait 1–3 minutes.  
6. Hard-refresh: **Ctrl+Shift+R**.

If the log stays empty, use **Option A** once. Logs live under:

`C:\ProgramData\LT-IDP\data\logs\update-*.log`

### Step — Verify

```powershell
cd $HOME\LT-IDP
git rev-parse --short HEAD
git status
```

In the browser you should see the **grouped / collapsible** sidebar and **System updates** under **System**.

---

## 4. Update existing — Linux

Use this on a PC/server that **already** has LT-IDP (usually `/opt/lt-idp`).

### Option A — Command line (most reliable)

```bash
cd /opt/lt-idp   # or your real INSTALL_DIR

# Use the same DATA_DIR as deploy (default: $HOME/lt-idp-data).
# Without this, the script falls back to /opt/lt-idp/data for locks/logs.
export DATA_DIR="${DATA_DIR:-$HOME/lt-idp-data}"

# Clear a stuck lock (safe if no update is running)
rm -f "$DATA_DIR/update.lock"
rm -f data/update.lock 2>/dev/null || true

chmod +x scripts/update-lt-idp.sh
DATA_DIR="$DATA_DIR" ./scripts/update-lt-idp.sh
```

If the script is missing or fails (for example old `vite: not found`), run:

```bash
cd /opt/lt-idp
export DATA_DIR="${DATA_DIR:-$HOME/lt-idp-data}"
git fetch origin
git checkout main
git pull --ff-only origin main
unset NODE_ENV
npm install --include=dev --no-audit --no-fund
npm run build:web
pm2 restart lt-idp
pm2 save
```

### Option B — From the UI

1. Login as **admin**.  
2. Open **System** → **System updates**.  
3. **Check for updates** → **Update now**.  
4. Wait 1–3 minutes.  
5. Hard-refresh: **Ctrl+Shift+R**.

Logs: `$DATA_DIR/logs/update-*.log` (default `$HOME/lt-idp-data/logs/`; UI updates always use the running app’s `DATA_DIR`).

### Step — Verify

```bash
cd /opt/lt-idp
git rev-parse --short HEAD
pm2 status
curl -m 5 -I http://127.0.0.1:3001
```

Browser: grouped sidebar + **System updates** menu should be present.

---

## Quick reference

| Goal | Windows | Linux |
|------|---------|--------|
| New install | `deploy-windows.ps1 -EnableAutostart` | `./scripts/deploy-linux.sh` |
| Update | `.\scripts\update-lt-idp.ps1 -DataDir "$env:ProgramData\LT-IDP\data"` | `DATA_DIR=$HOME/lt-idp-data ./scripts/update-lt-idp.sh` |
| Install folder (default) | `%USERPROFILE%\LT-IDP` | `/opt/lt-idp` |
| Data folder (default) | `%ProgramData%\LT-IDP\data` | `$HOME/lt-idp-data` |
| Restart | `Start-ScheduledTask -TaskName "LT-IDP Web"` | `pm2 restart lt-idp` |
| URL | `http://PC-IP:3001` | `http://SERVER-IP:3001` |

---

## Common problems

| Symptom | Fix |
|---------|-----|
| `vite: not found` during update | `npm install --include=dev` then `npm run build:web` (fixed on latest `main`) |
| Build fails with `Unexpected character` / garbage in `lodash` under `node_modules` | Corrupted `node_modules`. Clean reinstall (Linux example below) |
| `Fatal server startup error: database is locked` / curl hangs on :3001 | Two Node processes share `scada.db` (PM2 + leftover foreground `node`). Kill extras, then start only PM2 (see below) |
| Windows update UI: empty log | Run `.\scripts\update-lt-idp.ps1` once from PowerShell (see §3 Option A) |
| `Access denied` on Scheduled Task | Open **Administrator** PowerShell, then Stop/Start the task |
| `git pull` blocked (dirty files) | `git checkout -- ecosystem.config.cjs package-lock.json` then pull again |
| Site down after build | Restart the service (table above), then Ctrl+Shift+R |
| Wrong Node version | Switch to Node 18/20/22; avoid 24+ |

### `database is locked` (Linux)

```bash
cd /opt/lt-idp
pm2 stop lt-idp
# kill leftover foreground / duplicate servers
pkill -f 'dist-server/server/index.js' || true
sleep 2
# who still holds the DB?
sudo fuser -v /home/*/lt-idp-data/scada.db 2>/dev/null || true
lsof /home/mig/lt-idp-data/scada.db 2>/dev/null || true

pm2 flush lt-idp
pm2 start lt-idp --update-env
sleep 3
ss -lntp | grep 3001
curl -m 5 -I http://127.0.0.1:3001
```

Only **one** LT-IDP server may use the data dir at a time. Do not leave a foreground `node dist-server/server/index.js` running while PM2 is also started.

### Corrupted `node_modules` (Linux)

```bash
cd /opt/lt-idp
git pull --ff-only origin main
rm -rf node_modules
npm install --include=dev --no-audit --no-fund
npm run build:web
pm2 restart lt-idp
```

### `npm install` network timeout (`ETIMEDOUT` to registry.npmjs.org)

Do **not** run `build:web` / `pm2 restart` until install finishes successfully. Prefer `tmux` or `nohup` so SSH drops do not kill a long install.

**Important:** start **only one** `npm install` at a time. Two parallel installs corrupt `node_modules` (`TAR_ENTRY_ERROR ENOENT`).

```bash
cd /opt/lt-idp
# stop any leftover install jobs first
pkill -f 'npm install' 2>/dev/null || true
sleep 2

# optional: confirm registry reachability
curl -I https://registry.npmjs.org/

# longer retries (also set in project .npmrc on latest main)
npm config set fetch-retries 5
npm config set fetch-retry-mintimeout 20000
npm config set fetch-retry-maxtimeout 120000
npm config set fetch-timeout 300000

unset NODE_ENV
rm -rf node_modules
nohup bash -lc 'npm install --include=dev --no-audit --no-fund && npm run build:web && pm2 restart lt-idp' > /tmp/lt-idp-update.out 2>&1 &
tail -f /tmp/lt-idp-update.out
```

If install keeps timing out, fix DNS/proxy/firewall for `registry.npmjs.org`, then retry. The old UI stays running until a **successful** build + restart.

### Corrupted `node_modules` (Windows)

```powershell
cd $HOME\LT-IDP
git pull --ff-only origin main
Remove-Item -Recurse -Force node_modules
npm.cmd install --include=dev --no-audit --no-fund
npm.cmd run build:web
Get-Process node -ErrorAction SilentlyContinue | Stop-Process -Force
Start-ScheduledTask -TaskName "LT-IDP Web"
```

---

## What current `main` includes (install / update related)

Pulling current `main` brings (among others):

- **System updates** page + `update-lt-idp` scripts (Linux/Windows)  
- Updater hardening: `vite` / `--include=dev`, `.npmrc` retries, clean reinstall on corrupt `node_modules`  
- Grouped collapsible sidebar  
- Startup fixes: HTTP listen before long work; SQLite `busy_timeout`; batched data retention  
- SPARING: queue deliveries write Send Logs; **Data period** column; WhatsApp on non‑HTTP‑200 / anomalous KLHK responses  
- WhatsApp connectivity recovery + SPARING/KLHK alert improvements
