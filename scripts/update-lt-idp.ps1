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

[CmdletBinding()]
param(
  [string]$InstallDir = "",
  [string]$Branch = "main",
  [string]$TaskName = "LT-IDP Web",
  [int]$RestartDelay = 0,
  [switch]$SkipNative
)

$ErrorActionPreference = "Stop"

if (-not $InstallDir) {
  $InstallDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
}

$DataDir = if ($env:DATA_DIR) { $env:DATA_DIR } else { Join-Path $InstallDir "data" }
$LogDir = Join-Path $DataDir "logs"
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$LogFile = Join-Path $LogDir "update-$stamp.log"
$LockFile = Join-Path $DataDir "update.lock"

function Write-Log([string]$Message) {
  $line = "[{0}] {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $Message
  Write-Host $line
  Add-Content -Path $LogFile -Value $line
}

if (Test-Path $LockFile) {
  $old = Get-Content $LockFile -ErrorAction SilentlyContinue | Select-Object -First 1
  Write-Log "ERROR: update lock exists ($LockFile). Another update may be running (pid $old)."
  Write-Log "If no update is running, delete the lock file and retry."
  exit 1
}
$PID | Set-Content -Path $LockFile -Encoding ascii

try {
  Set-Location $InstallDir
  Write-Log "=== LT-IDP update ==="
  Write-Log "Install dir: $InstallDir"
  Write-Log "Branch:      $Branch"
  Write-Log "Log file:    $LogFile"

  if ($RestartDelay -gt 0) {
    Write-Log "Waiting ${RestartDelay}s before update..."
    Start-Sleep -Seconds $RestartDelay
  }

  if (-not (Test-Path (Join-Path $InstallDir ".git"))) {
    throw "$InstallDir is not a git checkout"
  }

  $npm = Get-Command npm.cmd -ErrorAction SilentlyContinue
  if (-not $npm) { $npm = Get-Command npm -ErrorAction SilentlyContinue }
  if (-not $npm) { throw "npm not found on PATH" }

  # Drop local edits to generated ecosystem file so pull is never blocked
  git checkout -- ecosystem.config.cjs 2>$null | Out-Null

  Write-Log "[1/5] Fetching origin..."
  git fetch origin
  if ($LASTEXITCODE -ne 0) { throw "git fetch failed" }

  Write-Log "[2/5] Checking out $Branch..."
  git checkout $Branch
  if ($LASTEXITCODE -ne 0) { throw "git checkout $Branch failed" }
  git pull --ff-only origin $Branch
  if ($LASTEXITCODE -ne 0) {
    throw "git pull --ff-only failed (local commits or conflicts?). Resolve manually, then re-run."
  }
  $sha = (git rev-parse --short HEAD).Trim()
  Write-Log "Now at: $sha ($Branch)"

  # Task Scheduler often sets NODE_ENV=production; that would skip vite/typescript.
  # Force full install (also reinforced by project .npmrc production=false).
  Write-Log "[3/5] npm install (including build tools)..."
  $prevNodeEnv = $env:NODE_ENV
  $env:NODE_ENV = $null
  & $npm.Source install --no-audit --no-fund --include=dev
  $installExit = $LASTEXITCODE
  if ($null -ne $prevNodeEnv) { $env:NODE_ENV = $prevNodeEnv } else { Remove-Item Env:NODE_ENV -ErrorAction SilentlyContinue }
  if ($installExit -ne 0) { throw "npm install failed" }

  Write-Log "[4/5] Building web app..."
  & $npm.Source run build:web
  if ($LASTEXITCODE -ne 0) { throw "npm run build:web failed" }

  if (-not $SkipNative) {
    Write-Log "[4b/5] Rebuilding native modules (best effort)..."
    & $npm.Source run rebuild:native
    if ($LASTEXITCODE -ne 0) { Write-Log "WARNING: rebuild:native failed (continuing)" }
  }

  Write-Log "[5/5] Restarting service..."
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($task) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
    Start-ScheduledTask -TaskName $TaskName
    Write-Log "Restarted scheduled task: $TaskName"
  } else {
    Write-Log "WARNING: scheduled task '$TaskName' not found — restart the app manually"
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
