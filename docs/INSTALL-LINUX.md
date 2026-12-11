# Install and run LT-IDP on Linux Ubuntu (from GitHub)

Use these steps to deploy the app on an **Ubuntu server** by cloning from GitHub.

You can run LT-IDP as a **web application** (recommended on headless servers) or as an **Electron desktop app** (requires a display or Xvfb).

**Short checklist (new install + update):** [CLEAR-INSTALL-UPDATE-GUIDE.md](CLEAR-INSTALL-UPDATE-GUIDE.md)

---

## Quick deploy (one script)

On a fresh Ubuntu server, run:

```bash
curl -sSL https://raw.githubusercontent.com/haryowl/LT-IDP/main/scripts/deploy-linux.sh | bash
```

Or clone first and run locally:

```bash
git clone https://github.com/haryowl/LT-IDP.git
cd LT-IDP
chmod +x scripts/deploy-linux.sh
./scripts/deploy-linux.sh
```

**Options (environment variables):**

- `INSTALL_DIR` – where to install (default: `/opt/lt-idp`)
- `DATA_DIR` – where to store data (default: `$HOME/lt-idp-data`)
- `PORT` – HTTP port (default: `3001`)
- `BRANCH` – branch to clone/switch to (default: stay on the branch already checked out; fresh installs use `main`)

Re-running the script on an existing install pulls the **current branch** (it no longer resets to `main`), rebuilds, and restarts PM2.

Example:

```bash
DATA_DIR=/var/lib/lt-idp PORT=80 sudo -E ./scripts/deploy-linux.sh
```

To deploy a specific branch (for example a fix that is not merged yet):

```bash
BRANCH=cursor/transform-expression-test-d410 ./scripts/deploy-linux.sh
```

After deployment, open `http://YOUR_SERVER_IP:3001` in a browser.

## Update an existing install

**One command (recommended):**

```bash
cd /opt/lt-idp   # or your INSTALL_DIR
chmod +x scripts/update-lt-idp.sh
./scripts/update-lt-idp.sh
```

This pulls `main`, runs `npm install` + `npm run build:web`, and restarts PM2 (`lt-idp`).

**Or from the UI (admin):** open **System updates** → **Check for updates** → **Update now**.

Logs are written under `data/logs/update-*.log`.

If the log shows `vite: not found` during `build:web`, the update inherited `NODE_ENV=production` and skipped build tools. Pull latest `main` (includes `.npmrc` + updater fix), then either re-run **Update now** or:

```bash
cd /opt/lt-idp
git pull --ff-only origin main
npm install --include=dev --no-audit --no-fund
npm run build:web
pm2 restart lt-idp
```

If the build fails with `Unexpected character` / binary garbage inside `node_modules/lodash` (or similar), the install is corrupted. Clean and rebuild:

```bash
cd /opt/lt-idp
rm -rf node_modules
npm install --include=dev --no-audit --no-fund
npm run build:web
pm2 restart lt-idp
```

---

## Manual install

## 1. Install prerequisites

```bash
sudo apt update
sudo apt install -y git build-essential python3 make g++ pkg-config
```

Install **Node.js 18+** (LTS). Example with NodeSource:

```bash
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt install -y nodejs
```

Verify:

```bash
node -v   # v18.x or v20.x
npm -v
```

## 2. Clone the repository

```bash
cd /opt
sudo git clone https://github.com/haryowl/LT-IDP.git
sudo chown -R $USER:$USER LT-IDP
cd LT-IDP
```

Or clone to your home directory:

```bash
cd ~
git clone https://github.com/haryowl/LT-IDP.git
cd LT-IDP
```

## 3. Install dependencies

```bash
npm install
```

If you get errors about native modules (`better-sqlite3`, `serialport`), ensure build tools are installed (step 1) and try again.

## 4. Build the app

```bash
npm run build
```

## 5. Run the app

### Option A: Web application (recommended on servers)

No display needed. The app runs as a web server; you open it in a browser (on the same machine or from another PC).

**Development:**

```bash
npm run dev:web
```

Then open http://localhost:3000 (or http://YOUR_SERVER_IP:3000) in a browser.

**Production:**

```bash
npm run build:web
npm run start:web
```

- Server listens on port **3001** by default. Set `PORT=80` to use port 80.
- Data directory: set `DATA_DIR=/var/lib/lt-idp` (or any path) if you want data outside the project folder.
- Open http://YOUR_SERVER_IP:3001 in a browser (the server serves the built React app and the API).

### Option B: Electron desktop app

**Development (with Vite dev server):**

```bash
npm run dev
```

**Production (run built app):**

```bash
npm start
```

**Production (packaged .deb or AppImage):**

```bash
npm run build:app
# Then install: sudo dpkg -i release/*.deb
# Or run: chmod +x release/*.AppImage && ./release/*.AppImage
```

If you see "Missing X server or $DISPLAY", use `xvfb-run npm start` (see section 6).

## 6. Run as a service (optional)

To run LT-IDP in the background and auto-start on reboot, create a systemd unit:

```bash
sudo nano /etc/systemd/system/lt-idp.service
```

Paste (adjust `User`, `WorkingDirectory`, and path to `electron`/`node` if needed):

```ini
[Unit]
Description=LT-IDP IoT SCADA Client
After=network.target

[Service]
Type=simple
User=YOUR_USERNAME
WorkingDirectory=/opt/LT-IDP
Environment=DISPLAY=:0
ExecStart=/usr/bin/npm start
Restart=on-failure
RestartSec=10

[Install]
WantedBy=multi-user.target
```

Then:

```bash
sudo systemctl daemon-reload
sudo systemctl enable lt-idp
sudo systemctl start lt-idp
sudo systemctl status lt-idp
```

For a **headless server without display**, Electron may need a virtual display (e.g. `xvfb`) or you may need to run the app in a different mode; the steps above assume a desktop or X session.

---

**Repository:** [https://github.com/haryowl/LT-IDP](https://github.com/haryowl/LT-IDP.git)

For Windows, see [INSTALL-WINDOWS.md](INSTALL-WINDOWS.md). For a combined guide, see [INSTALLATION.md](INSTALLATION.md).
