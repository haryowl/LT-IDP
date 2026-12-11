# IoT SCADA Client (LT IDP)

A cross-platform **desktop (Electron)** or **web** application for industrial IoT: collect data from Modbus and MQTT, map to parameters, store history, monitor in real time, and publish to MQTT/HTTP or the SPARING API.

**Branding:** LT IDP — Integrated Data Parser.

## Tech stack

- **Frontend:** React 18, TypeScript, Vite, MUI 5, Zustand, React Router 6, Recharts
- **Desktop (optional):** Electron 29 (context isolation, no Node in renderer)
- **Web:** Express server (Node), same business logic as Electron main process
- **Backend:** Node, SQLite (`better-sqlite3`), `modbus-serial`, `mqtt`, `serialport`
- **Auth:** Local JWT + bcrypt, users in SQLite

## Prerequisites

- **Node.js 18, 20, or 22 (LTS).** Avoid **Node 24+** for now: native addons such as `better-sqlite3` often have no prebuilt binary for very new Node versions, and compiling from source against Node 24’s V8 fails with the current stack.
- npm or yarn

If you use [nvm](https://github.com/nvm-sh/nvm), run `nvm install` in the repo root (see `.nvmrc`, e.g. Node 22).

## Setup

```bash
npm install
```

For native modules (e.g. `better-sqlite3`, `serialport`) on Windows you may need [windows-build-tools](https://github.com/felixrieseberg/windows-build-tools) or Visual Studio Build Tools. **Web mode** (`start:web`) uses Node-native addons; **`npm run build:app`** runs `rebuild:electron` for the installer. If `start:web` reports a NODE_MODULE_VERSION mismatch, run **`npm run rebuild:native`**.

**Install / update guides:**
- **[docs/CLEAR-INSTALL-UPDATE-GUIDE.md](docs/CLEAR-INSTALL-UPDATE-GUIDE.md)** — **Start here:** new Windows/Linux install + update existing PCs (step by step)
- **[docs/INSTALL-WINDOWS.md](docs/INSTALL-WINDOWS.md)** — Windows detail (desktop installer or web; auto-start)
- **[docs/INSTALL-LINUX.md](docs/INSTALL-LINUX.md)** — Ubuntu / Linux detail
- **[docs/INSTALLATION.md](docs/INSTALLATION.md)** — Combined zero-to-running guide (Linux + Windows)

**Windows deploy + auto-start (web):** Administrator PowerShell — `.\scripts\deploy-windows.ps1 -EnableAutostart -NodeExe "C:\nvm4w\nodejs\node.exe"`. Or build first, then `.\scripts\install-windows-autostart.ps1 -Trigger Startup -StartNow`.

### Linux (Ubuntu): `better-sqlite3` / `node-gyp` errors

1. Install compilers: `sudo apt install -y build-essential python3`
2. Switch to **Node 20 or 22 LTS** (not 24), e.g. `nvm install 22 && nvm use 22`
3. Clean and reinstall: `rm -rf node_modules && npm install`

### Linux (Ubuntu 24.04+ / Python 3.12): `ModuleNotFoundError: No module named 'distutils'` (e.g. `lzma-native`)

Python 3.12 removed `distutils`; `node-gyp` (used when building native addons such as `lzma-native` from `electron-builder`) needs a compatibility layer.

1. Install: `sudo apt install -y python3-setuptools liblzma-dev`
2. Clean and reinstall: `rm -rf node_modules && npm install`

On **ARM64** (e.g. Raspberry Pi), the same packages apply; ensure you use Node 20 or 22 LTS.

`package.json` includes an `engines.node` range; npm may warn if Node is outside that range.

## Run (development)

**Electron (desktop):**

```bash
npm run dev
```

- Frontend: http://localhost:3000 (hot-reload)
- Electron loads the dev URL and opens DevTools

**Web (browser, no Electron):**

```bash
npm run dev:web
```

- Frontend: http://localhost:3000 (Vite, hot-reload)
- API server: http://localhost:3001 (Express). Vite proxies `/api` and `/api/ws` to the server.
- Open http://localhost:3000 in your browser. Works on headless servers (Linux) and anywhere you can run Node.

## Build

1. Build the React app and the Electron main process:

```bash
npm run build
```

This runs `vite build` (output in `dist/`) and `tsc -p electron/tsconfig.json` (output in `dist-electron/`).

2. Package the application (e.g. Windows installer):

```bash
npm run build:app
```

- Uses **electron-builder** (NSIS on Windows).
- Output: `release/` (installer and unpacked app).

Preload script is built to `dist-electron/preload.js` and loaded at runtime via `path.join(__dirname, 'preload.js')`, so the packaged app uses the correct path automatically.

## Release / distribution

- **Windows:** `npm run build` then `npm run build:app`. Installer and portable files are in `release/`.
- **Config & data:** Stored under the OS user data directory (e.g. `%APPDATA%\<app name>` on Windows). Database: `scada.db`; logs: `logs/` subfolder.
- Default user (create one from Settings or DB if needed): typically **admin** / set at first run.

## Architecture (high level)

```
┌─────────────────────────────────────────────────────────────────┐
│  Renderer (React + Vite)                                        │
│  - Pages: Dashboard, Modbus, MQTT, Mappings, Publishers,         │
│    Monitoring, Historical, SPARING, Log Terminal, Settings     │
│  - Auth: Zustand + persisted session (Electron safeStorage)     │
│  - UI errors: ErrorSnackbarContext (global snackbar)            │
└───────────────────────────┬─────────────────────────────────────┘
                            │ IPC (preload: contextBridge)
┌───────────────────────────▼─────────────────────────────────────┐
│  Main process (Electron)                                        │
│  - Services: Database (SQLite), Auth, Modbus, MQTT Subscriber,   │
│    MQTT Publisher, MQTT Broker, HttpClient, DataMapper,         │
│    SparingService, Logger, SessionStore                          │
│  - Data flow: Modbus/MQTT → DataMapper → DB + realtime →        │
│    Monitoring UI; stored data → Publishers (MQTT/HTTP)          │
│  - SPARING: scheduled send (hourly / 2-min) to external API     │
└─────────────────────────────────────────────────────────────────┘
```

- **Roles:** `admin`, `viewer`, and `guest`. SPARING menu/route are available for `admin` + `guest`; `guest` is restricted to SPARING only.
- **Modbus RTU:** Multiple slave IDs on one RS-485 line share a single serial port: add one Modbus **device** per slave with the **same COM/port and line settings** (baud, parity, data/stop bits); only **slave ID** differs. Requests are serialized on the bus.
- **Types:** See `docs/TYPES.md` for where API and entity types are defined.

## Tests

```bash
npm test        # run once
npm run test:watch  # watch mode
```

Uses Vitest and Testing Library. Tests live under `src/**/*.test.{ts,tsx}`. Main-process logic (e.g. DataMapper, SparingService) can be covered by Node tests with mocks for DB/Electron.

## Scripts

| Script           | Description                        |
|------------------|------------------------------------|
| `npm run dev`    | Vite + Electron (desktop dev)      |
| `npm run dev:web`| Vite + Express (web dev, no Electron) |
| `npm run build`  | Vite build + Electron TS build     |
| `npm run build:web` | Vite build + server TS build (for web deploy) |
| `npm run build:server` | Compile server to `dist-server/` |
| `npm run build:app` | electron-builder (installer)   |
| `npm start`      | Run packaged Electron app          |
| `npm run start:web` | Run web server (after `npm run build:web`) |
| `npm run preview`| Vite preview (web only)            |

| `npm test`       | Run unit tests                     |
| `scripts/update-lt-idp.sh` | Linux: pull `main`, build, restart PM2 |
| `scripts/update-lt-idp.ps1` | Windows: pull `main`, build, restart scheduled task |

**Production (Linux, PM2):** After `npm run build:web`, from the project root run `pm2 start` (uses `ecosystem.config.js`) or `pm2 start ecosystem.config.cjs`. Set `DATA_DIR` and `PORT` in the env or edit `ecosystem.config.cjs`. Example: `DATA_DIR=$HOME/lt-idp-data pm2 start`.

**Updates:** admin UI **System updates**, or the update scripts above.

## License

Proprietary / as per your project.
