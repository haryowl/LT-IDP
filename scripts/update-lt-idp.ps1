# One-command LT-IDP update for Windows web installs (Task Scheduler / NSSM).
#
# Usage (from install dir):
#   .\scripts\update-lt-idp.ps1
#   .\scripts\update-lt-idp.ps1 -Branch main -InstallDir "C:\Users\...\LT-IDP"
#
# Optional:
#   -SkipNative     skip npm run rebuild:native
#   -RestartDelay 3 wait N seconds before starting (UI trigger)
#   -TaskName "LT-IDP Web"
#   -DataDir "C:\ProgramData\LT-IDP\data"

[CmdletBinding()]
param(
  [string]$InstallDir = "",
  [string]$Branch = "main",
  [string]$TaskName = "LT-IDP Web",
  [int]$RestartDelay = 0,
  [switch]$SkipNative,
  [string]$DataDir = ""
)

$ErrorActionPreference = "Stop"

if (-not $InstallDir) {
  $InstallDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
}

if (-not $DataDir) {
  if ($env:DATA_DIR) { $DataDir = $env:DATA_DIR }
  else { $DataDir = Join-Path $InstallDir "data" }
}

$LogDir = Join-Path $DataDir "logs"
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$LogFile = Join-Path $LogDir "update-$stamp.log"
$LockFile = Join-Path $DataDir "update.lock"

function Write-Log([string]$Message) {
  $line = "[{0}] {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $Message
  Write-Host $line
  Add-Content -Path $LogFile -Value $line -Encoding UTF8
}

function Add-ToolPath([string]$Dir) {
  if (-not $Dir) { return }
  if (-not (Test-Path -LiteralPath $Dir)) { return }
  $parts = @()
  if ($env:Path) { $parts = $env:Path -split ';' }
  if ($parts -contains $Dir) { return }
  $env:Path = "$Dir;$env:Path"
}

function Resolve-GitExe {
  $cmd = Get-Command git.exe -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  $candidates = @(
    (Join-Path ${env:ProgramFiles} "Git\cmd\git.exe"),
    (Join-Path ${env:ProgramFiles(x86)} "Git\cmd\git.exe"),
    "C:\Program Files\Git\cmd\git.exe"
  ) | Where-Object { $_ }
  foreach ($c in $candidates) {
    if (Test-Path -LiteralPath $c) {
      Add-ToolPath (Split-Path -Parent $c)
      return $c
    }
  }
  return $null
}

function Resolve-NpmCmd {
  $cmd = Get-Command npm.cmd -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  $cmd = Get-Command npm -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  $candidates = @(
    "C:\nvm4w\nodejs\npm.cmd",
    (Join-Path ${env:ProgramFiles} "nodejs\npm.cmd"),
    (Join-Path ${env:ProgramFiles(x86)} "nodejs\npm.cmd"),
    (Join-Path $env:LOCALAPPDATA "Programs\nodejs\npm.cmd")
  ) | Where-Object { $_ }
  foreach ($c in $candidates) {
    if (Test-Path -LiteralPath $c) {
      Add-ToolPath (Split-Path -Parent $c)
      return $c
    }
  }
  return $null
}

# Prepend common tool locations (Scheduled Task / SYSTEM often has a tiny PATH)
Add-ToolPath (Join-Path ${env:ProgramFiles} "Git\cmd")
Add-ToolPath (Join-Path ${env:ProgramFiles} "nodejs")
Add-ToolPath "C:\nvm4w\nodejs"
Add-ToolPath (Join-Path $env:LOCALAPPDATA "Programs\nodejs")

if (Test-Path -LiteralPath $LockFile) {
  $old = Get-Content $LockFile -ErrorAction SilentlyContinue | Select-Object -First 1
  $stale = $true
  if ($old -match '^\d+$') {
    try {
      $proc = Get-Process -Id ([int]$old) -ErrorAction Stop
      if ($proc) { $stale = $false }
    } catch {
      $stale = $true
    }
  }
  if (-not $stale) {
    Write-Log "ERROR: update already running (pid $old). Lock: $LockFile"
    exit 1
  }
  Write-Log "Removing stale update lock (pid $old)"
  Remove-Item -Force $LockFile -ErrorAction SilentlyContinue
}

$PID | Set-Content -Path $LockFile -Encoding ascii

try {
  Set-Location -LiteralPath $InstallDir
  Write-Log "=== LT-IDP update ==="
  Write-Log "Install dir: $InstallDir"
  Write-Log "Data dir:    $DataDir"
  Write-Log "Branch:      $Branch"
  Write-Log "Log file:    $LogFile"
  Write-Log "PATH head:   $(($env:Path -split ';')[0..4] -join ';')"

  if ($RestartDelay -gt 0) {
    Write-Log "Waiting ${RestartDelay}s before update..."
    Start-Sleep -Seconds $RestartDelay
  }

  if (-not (Test-Path -LiteralPath (Join-Path $InstallDir ".git"))) {
    throw "$InstallDir is not a git checkout"
  }

  $git = Resolve-GitExe
  if (-not $git) { throw "git.exe not found on PATH (install Git for Windows, or add it to PATH for this account)" }
  Write-Log "git: $git"

  $npm = Resolve-NpmCmd
  if (-not $npm) { throw "npm not found on PATH (install Node.js, or add it to PATH for this account)" }
  Write-Log "npm: $npm"

  # Drop local edits that commonly block fast-forward pulls
  foreach ($f in @('ecosystem.config.cjs', 'package-lock.json')) {
    & $git checkout -- $f 2>$null | Out-Null
  }

  Write-Log "[1/5] Fetching origin..."
  & $git fetch origin
  if ($LASTEXITCODE -ne 0) { throw "git fetch failed" }

  Write-Log "[2/5] Checking out $Branch..."
  & $git checkout $Branch
  if ($LASTEXITCODE -ne 0) { throw "git checkout $Branch failed" }

  $porcelain = @(& $git status --porcelain 2>$null | Where-Object { $_ -and $_.Trim() })
  if ($porcelain.Count -gt 0) {
    Write-Log "Working tree still dirty; stashing local changes so pull can proceed..."
    Write-Log ($porcelain -join "`n")
    & $git stash push -u -m "lt-idp-auto-update-$stamp" | Out-Null
    if ($LASTEXITCODE -ne 0) {
      throw "git stash failed; clean local changes manually, then re-run update"
    }
  }

  & $git pull --ff-only origin $Branch
  if ($LASTEXITCODE -ne 0) {
    throw "git pull --ff-only failed (local commits or conflicts?). Resolve manually, then re-run."
  }
  $sha = (& $git rev-parse --short HEAD).Trim()
  Write-Log "Now at: $sha ($Branch)"

  # Task Scheduler often sets NODE_ENV=production; that would skip vite/typescript.
  Write-Log "[3/5] npm install (including build tools)..."
  $prevNodeEnv = $env:NODE_ENV
  Remove-Item Env:NODE_ENV -ErrorAction SilentlyContinue
  & $npm install --no-audit --no-fund --include=dev
  $installExit = $LASTEXITCODE
  if ($null -ne $prevNodeEnv -and $prevNodeEnv -ne '') { $env:NODE_ENV = $prevNodeEnv }
  if ($installExit -ne 0) { throw "npm install failed" }

  Write-Log "[4/5] Building web app..."
  & $npm run build:web
  if ($LASTEXITCODE -ne 0) {
    Write-Log "ERROR: build:web failed (often corrupted node_modules). Retrying clean install..."
    if (Test-Path -LiteralPath (Join-Path $InstallDir "node_modules")) {
      Remove-Item -Recurse -Force (Join-Path $InstallDir "node_modules")
    }
    Remove-Item Env:NODE_ENV -ErrorAction SilentlyContinue
    & $npm install --no-audit --no-fund --include=dev
    if ($LASTEXITCODE -ne 0) { throw "npm install failed during clean retry" }
    & $npm run build:web
    if ($LASTEXITCODE -ne 0) { throw "npm run build:web failed after clean install — service was NOT restarted" }
  }

  if (-not $SkipNative) {
    Write-Log "[4b/5] Rebuilding native modules (best effort)..."
    & $npm run rebuild:native
    if ($LASTEXITCODE -ne 0) { Write-Log "WARNING: rebuild:native failed (continuing)" }
  }

  Write-Log "[5/5] Restarting service..."
  # Prefer stopping our node process so the Task Scheduler .cmd launcher loop
  # respawns it — this avoids Stop-ScheduledTask "Access denied" without admin.
  $serverJs = Join-Path $InstallDir "dist-server\server\index.js"
  $killed = 0
  Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue | ForEach-Object {
    $cl = $_.CommandLine
    if (-not $cl) { return }
    $match = ($cl -like "*dist-server*server*index.js*") -or ($cl -like "*$InstallDir*")
    if ($match) {
      Write-Log "Stopping LT-IDP node pid $($_.ProcessId)"
      Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
      $killed++
    }
  }
  if ($killed -gt 0) {
    Write-Log "Stopped $killed node process(es); launcher loop should restart the app."
  }

  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($task) {
    if ($task.State -ne 'Running') {
      try {
        Start-ScheduledTask -TaskName $TaskName
        Write-Log "Started scheduled task: $TaskName"
      } catch {
        Write-Log ("WARNING: Start-ScheduledTask failed: " + $_.Exception.Message)
        if ($killed -eq 0) {
          Write-Log "Start the app manually (Admin: Start-ScheduledTask -TaskName '$TaskName')."
        }
      }
    } else {
      Write-Log "Scheduled task '$TaskName' is Running (expects launcher to respawn node)."
    }
  } elseif ($killed -eq 0) {
    Write-Log "WARNING: scheduled task '$TaskName' not found and no node process stopped — start the app manually"
  }

  Write-Log "=== Update complete ==="
  Write-Log "Commit: $sha"
  Write-Log "Open the UI and hard-refresh the browser (Ctrl+Shift+R)."
}
catch {
  Write-Log ("ERROR: " + $_.Exception.Message)
  exit 1
}
finally {
  Remove-Item -Force $LockFile -ErrorAction SilentlyContinue
}
