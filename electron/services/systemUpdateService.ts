import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

export type SystemUpdateStatus = {
  installDir: string;
  branch: string;
  headSha: string | null;
  headShort: string | null;
  remoteBranch: string;
  remoteSha: string | null;
  remoteShort: string | null;
  /** Commits on origin/remote not in HEAD (need pull). */
  behindBy: number | null;
  /** Local commits not on origin (blocks fast-forward). */
  aheadBy: number | null;
  dirty: boolean;
  dirtyFiles: string[];
  updateAvailable: boolean;
  updateInProgress: boolean;
  lastCheckAt: number;
  lastLogFile: string | null;
  message: string;
  platform: NodeJS.Platform;
};

function repoRoot(): string {
  // Prefer cwd (PM2 / scripts set cwd to install dir). Fall back to package root.
  const cwd = process.cwd();
  if (fs.existsSync(path.join(cwd, '.git'))) return cwd;
  const fromHere = path.resolve(__dirname, '../..');
  if (fs.existsSync(path.join(fromHere, '.git'))) return fromHere;
  return cwd;
}

function dataDir(root: string): string {
  return process.env.DATA_DIR || path.join(root, 'data');
}

function lockPath(root: string): string {
  return path.join(dataDir(root), 'update.lock');
}

async function git(root: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd: root,
    timeout: 120_000,
    maxBuffer: 2 * 1024 * 1024,
  });
  return String(stdout || '').trim();
}

async function gitOk(root: string, args: string[]): Promise<string | null> {
  try {
    return await git(root, args);
  } catch {
    return null;
  }
}

export function isUpdateLockActive(root: string = repoRoot()): boolean {
  const lock = lockPath(root);
  if (!fs.existsSync(lock)) return false;
  try {
    const pid = Number(String(fs.readFileSync(lock, 'utf8')).trim().split(/\r?\n/)[0]);
    if (!Number.isFinite(pid) || pid <= 0) return true;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err: any) {
      // On Windows, EPERM means the process exists but we can't signal it.
      if (err && (err.code === 'EPERM' || err.errno === -4048)) return true;
      return false; // ESRCH / missing → stale
    }
  } catch {
    return true;
  }
}

function stampNow(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-` +
    `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  );
}

function appendUpdateBootstrapLog(logsDir: string, lines: string[]): string {
  fs.mkdirSync(logsDir, { recursive: true });
  const file = path.join(logsDir, `update-${stampNow()}.log`);
  const body = lines.map((l) => `[${new Date().toISOString()}] ${l}`).join('\n') + '\n';
  fs.writeFileSync(file, body, 'utf8');
  return file;
}

function windowsPowershellExe(): string {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  return path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/** Ensure git/npm are findable when the service runs as SYSTEM / Task Scheduler. */
function enrichWindowsPath(env: NodeJS.ProcessEnv): string {
  const extras = [
    path.dirname(process.execPath),
    path.join(process.env['ProgramFiles'] || 'C:\\Program Files', 'Git', 'cmd'),
    path.join(process.env['ProgramFiles'] || 'C:\\Program Files', 'nodejs'),
    'C:\\nvm4w\\nodejs',
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'nodejs'),
    path.join(process.env.SystemRoot || 'C:\\Windows', 'System32'),
  ].filter(Boolean);
  const current = env.Path || env.PATH || '';
  return [...extras, current].join(';');
}

function psSingleQuote(value: string): string {
  return `'${String(value).replace(/'/g, "''")}'`;
}

export function findLatestUpdateLog(root: string = repoRoot()): string | null {
  const dir = path.join(dataDir(root), 'logs');
  if (!fs.existsSync(dir)) return null;
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.startsWith('update-') && f.endsWith('.log'))
    .map((f) => ({ f, m: fs.statSync(path.join(dir, f)).mtimeMs }))
    .sort((a, b) => b.m - a.m);
  return files[0] ? path.join(dir, files[0].f) : null;
}

export async function getSystemUpdateStatus(options?: {
  remoteBranch?: string;
  fetch?: boolean;
}): Promise<SystemUpdateStatus> {
  const root = repoRoot();
  const remoteBranch = options?.remoteBranch || 'main';
  const now = Date.now();

  const branch = (await gitOk(root, ['rev-parse', '--abbrev-ref', 'HEAD'])) || 'unknown';
  const headSha = await gitOk(root, ['rev-parse', 'HEAD']);
  const porcelain = (await gitOk(root, ['status', '--porcelain'])) || '';
  const dirtyFiles = porcelain
    ? porcelain
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
    : [];

  let fetchError: string | null = null;
  if (options?.fetch) {
    try {
      await git(root, ['fetch', 'origin', remoteBranch]);
    } catch (e: any) {
      fetchError = e?.message || String(e);
    }
  }

  const remoteRef = `origin/${remoteBranch}`;
  const remoteSha = await gitOk(root, ['rev-parse', remoteRef]);

  let behindBy: number | null = null;
  let aheadBy: number | null = null;
  if (headSha && remoteSha) {
    const leftRight = await gitOk(root, ['rev-list', '--left-right', '--count', `HEAD...${remoteRef}`]);
    if (leftRight) {
      const [aheadStr, behindStr] = leftRight.split(/\s+/);
      aheadBy = Number(aheadStr);
      behindBy = Number(behindStr);
      if (!Number.isFinite(aheadBy)) aheadBy = null;
      if (!Number.isFinite(behindBy)) behindBy = null;
    }
  }

  const updateInProgress = isUpdateLockActive(root);
  const updateAvailable = !!(behindBy && behindBy > 0);

  let message: string;
  if (fetchError) {
    message = `Could not reach origin: ${fetchError}`;
  } else if (updateInProgress) {
    message = 'An update is currently running.';
  } else if (updateAvailable) {
    message = `${behindBy} update(s) available on origin/${remoteBranch}.`;
  } else if (aheadBy && aheadBy > 0) {
    message = `Local branch is ${aheadBy} commit(s) ahead of origin/${remoteBranch} (fast-forward pull may fail).`;
  } else if (!remoteSha) {
    message = `Remote origin/${remoteBranch} not found yet. Click Check for updates.`;
  } else {
    message = `Up to date with origin/${remoteBranch}.`;
  }

  return {
    installDir: root,
    branch,
    headSha,
    headShort: headSha ? headSha.slice(0, 7) : null,
    remoteBranch,
    remoteSha,
    remoteShort: remoteSha ? remoteSha.slice(0, 7) : null,
    behindBy,
    aheadBy,
    dirty: dirtyFiles.length > 0,
    dirtyFiles: dirtyFiles.slice(0, 20),
    updateAvailable,
    updateInProgress,
    lastCheckAt: now,
    lastLogFile: findLatestUpdateLog(root),
    message,
    platform: process.platform,
  };
}

/**
 * Start the platform update script in a detached process so the HTTP response
 * can return before git/npm/restart take over.
 */
export function startSystemUpdate(options?: {
  branch?: string;
  restartDelaySec?: number;
  skipNative?: boolean;
}): { started: boolean; pid?: number; logHint: string; error?: string } {
  const root = repoRoot();
  const branch = options?.branch || 'main';
  const restartDelaySec = options?.restartDelaySec ?? 3;
  const skipNative = options?.skipNative ?? false;

  if (isUpdateLockActive(root)) {
    return {
      started: false,
      logHint: findLatestUpdateLog(root) || path.join(dataDir(root), 'logs'),
      error: 'An update is already in progress',
    };
  }

  // Drop stale lock files so a previous failed spawn cannot block the next attempt.
  try {
    const lock = lockPath(root);
    if (fs.existsSync(lock)) fs.unlinkSync(lock);
  } catch {
    /* ignore */
  }

  const scriptsDir = path.join(root, 'scripts');
  const isWin = process.platform === 'win32';
  const logHint = path.join(dataDir(root), 'logs');

  try {
    fs.mkdirSync(logHint, { recursive: true });
  } catch {
    /* ignore */
  }

  if (isWin) {
    const ps1 = path.join(scriptsDir, 'update-lt-idp.ps1');
    if (!fs.existsSync(ps1)) {
      return { started: false, logHint, error: `Missing script: ${ps1}` };
    }

    const data = dataDir(root);
    const powershell = windowsPowershellExe();
    if (!fs.existsSync(powershell)) {
      return { started: false, logHint, error: `powershell.exe not found: ${powershell}` };
    }

    // Bootstrap log so the UI shows progress even if the updater fails to start.
    const bootLog = appendUpdateBootstrapLog(logHint, [
      'UI requested Windows update',
      `Install dir: ${root}`,
      `Data dir:    ${data}`,
      `Script:      ${ps1}`,
      `PowerShell:  ${powershell}`,
      'Launching updater via Start-Process (detached from scheduled task)...',
    ]);

    // Launch a short-lived PowerShell that Start-Process'es the real updater, then exits.
    // This breaks out of the Scheduled Task job object so Stop/kill of node does not
    // kill the update mid-flight, and avoids silent spawn failures from a tiny PATH.
    const skipNativeLit = skipNative ? ", '-SkipNative'" : '';
    const launchCmd =
      `$argList = @(` +
      `'-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ${psSingleQuote(ps1)}, ` +
      `'-InstallDir', ${psSingleQuote(root)}, ` +
      `'-Branch', ${psSingleQuote(branch)}, ` +
      `'-DataDir', ${psSingleQuote(data)}, ` +
      `'-RestartDelay', '${restartDelaySec}'${skipNativeLit}` +
      `); ` +
      `Start-Process -FilePath ${psSingleQuote(powershell)} ` +
      `-ArgumentList $argList ` +
      `-WorkingDirectory ${psSingleQuote(root)} ` +
      `-WindowStyle Hidden`;

    const winEnv: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_ENV: 'development',
      DATA_DIR: data,
      Path: enrichWindowsPath(process.env),
    };

    try {
      const child = spawn(
        powershell,
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', launchCmd],
        {
          cwd: root,
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
          env: winEnv,
        }
      );
      child.on('error', (err) => {
        try {
          fs.appendFileSync(bootLog, `[${new Date().toISOString()}] ERROR launching updater: ${err.message}\n`);
        } catch {
          /* ignore */
        }
      });
      child.unref();
      try {
        fs.appendFileSync(
          bootLog,
          `[${new Date().toISOString()}] Launcher pid ${child.pid || 'unknown'}; updater should write further lines shortly.\n`
        );
      } catch {
        /* ignore */
      }
      return { started: true, pid: child.pid, logHint };
    } catch (e: any) {
      try {
        fs.appendFileSync(bootLog, `[${new Date().toISOString()}] ERROR: ${e?.message || e}\n`);
      } catch {
        /* ignore */
      }
      return { started: false, logHint, error: e?.message || String(e) };
    }
  }

  const sh = path.join(scriptsDir, 'update-lt-idp.sh');
  if (!fs.existsSync(sh)) {
    return { started: false, logHint, error: `Missing script: ${sh}` };
  }
  try {
    fs.chmodSync(sh, 0o755);
  } catch {
    /* ignore */
  }

  // Do not inherit NODE_ENV=production into the updater — npm would skip vite.
  const child = spawn('bash', [sh], {
    cwd: root,
    detached: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      NODE_ENV: 'development',
      INSTALL_DIR: root,
      BRANCH: branch,
      RESTART_DELAY: String(restartDelaySec),
      SKIP_NATIVE: skipNative ? '1' : '0',
      DATA_DIR: dataDir(root),
    },
  });
  child.unref();
  return { started: true, pid: child.pid, logHint };
}

export async function readUpdateLogTail(
  logFile: string | null | undefined,
  maxBytes = 12_000
): Promise<{ path: string | null; content: string }> {
  const root = repoRoot();
  const file = logFile || findLatestUpdateLog(root);
  if (!file || !fs.existsSync(file)) {
    return { path: null, content: '' };
  }
  const buf = fs.readFileSync(file);
  const slice = buf.length > maxBytes ? buf.subarray(buf.length - maxBytes) : buf;
  return { path: file, content: slice.toString('utf8') };
}
