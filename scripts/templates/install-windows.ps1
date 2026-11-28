<#
.SYNOPSIS
  Boring Harness v4.0.0 - Windows One-Click Migration Installer
.DESCRIPTION
  Restores exported skills, plugins, memory instincts/vault, and safe host preferences,
  then installs Boring Harness v4.0.0 hooks and rules onto Windows (%USERPROFILE%).
#>
param(
  [string]$Targets = "all",
  [switch]$SkipSkills,
  [switch]$SkipMemory,
  [switch]$OverwriteCodexConfig,
  [switch]$SkipTests,
  [switch]$AllowTemp
)

$ErrorActionPreference = "Stop"

$BundleRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$HarnessDir = Join-Path $BundleRoot "harness"

if (-not (Test-Path (Join-Path $HarnessDir "bin\harness.js"))) {
  throw "Cannot find harness\bin\harness.js under $BundleRoot"
}

$ResolvedRoot = (Resolve-Path $BundleRoot).Path
$TempRoot = [System.IO.Path]::GetTempPath().TrimEnd('\')
if (-not $AllowTemp -and $ResolvedRoot.StartsWith($TempRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
  throw "Please extract the bundle to a permanent folder (e.g. C:\Users\$env:USERNAME\boring-harness-kit) instead of Temp ($ResolvedRoot), because Agent hooks will point to this folder."
}

$NodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $NodeCmd) {
  throw "Node.js >= 20 is required. Install via: winget install OpenJS.NodeJS.LTS"
}
$NodeMajor = [int](& node -p "process.versions.node.split('.')[0]")
if ($NodeMajor -lt 20) {
  throw "Node.js >= 20 is required (found major v$NodeMajor). Upgrade via: winget install OpenJS.NodeJS.LTS"
}

$GitCmd = Get-Command git -ErrorAction SilentlyContinue
if (-not $GitCmd) {
  Write-Warning "Git not found on PATH. Recommended: winget install Git.Git"
}

$UserHome = $env:USERPROFILE
$DataDir = Join-Path $UserHome ".local\share\boring-harness"
$BackupStamp = Get-Date -Format "yyyyMMdd-HHmmss"
$MigrationBackup = Join-Path $DataDir "win-migration-backup-$BackupStamp"

function Copy-WithBackup {
  param(
    [string]$Source,
    [string]$Dest,
    [string[]]$PreserveChildDirs = @()
  )
  if (-not (Test-Path $Source)) { return }
  if (Test-Path $Dest) {
    $RelName = $Dest.Substring($UserHome.Length).TrimStart('\', '/') -replace '[:\\\/]', '_'
    $BkDest = Join-Path $MigrationBackup $RelName
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $BkDest) | Out-Null
    Copy-Item -Path $Dest -Destination $BkDest -Recurse -Force
  }
  New-Item -ItemType Directory -Force -Path $Dest | Out-Null
  Get-ChildItem -Path $Source -Force | ForEach-Object {
    $TargetChild = Join-Path $Dest $_.Name
    if ($PreserveChildDirs -contains $_.Name -and (Test-Path $TargetChild)) {
      return
    }
    if (Test-Path $TargetChild) {
      Remove-Item -Path $TargetChild -Recurse -Force
    }
    Copy-Item -Path $_.FullName -Destination $TargetChild -Recurse -Force
  }
}

Write-Host "==> [1/5] Environment OK (Node v$NodeMajor, UserProfile: $UserHome)" -ForegroundColor Cyan

if (-not $SkipSkills) {
  Write-Host "==> [2/5] Restoring Skills & Plugins..." -ForegroundColor Cyan
  Copy-WithBackup -Source (Join-Path $BundleRoot "skills\claude") -Dest (Join-Path $UserHome ".claude\skills")
  Copy-WithBackup -Source (Join-Path $BundleRoot "skills\agents") -Dest (Join-Path $UserHome ".agents\skills")
  Copy-WithBackup -Source (Join-Path $BundleRoot "skills\codex") -Dest (Join-Path $UserHome ".codex\skills") -PreserveChildDirs @(".system")
  Copy-WithBackup -Source (Join-Path $BundleRoot "skills\skill-vault") -Dest (Join-Path $UserHome ".agents\skill-vault")

  $MigratedSrc = Join-Path $BundleRoot "plugins\migrated-settings"
  $MigratedDest = Join-Path $UserHome ".gemini\config\plugins\migrated-settings"
  if (Test-Path $MigratedSrc) {
    Copy-WithBackup -Source $MigratedSrc -Dest $MigratedDest
    $RetiredRule = Join-Path $MigratedDest "rules\global.md"
    if (Test-Path $RetiredRule) {
      Remove-Item -Path $RetiredRule -Force
    }
  }

  Copy-WithBackup -Source (Join-Path $BundleRoot "plugins\skill-curator") -Dest (Join-Path $UserHome ".gemini\config\plugins\skill-curator")
} else {
  Write-Host "==> [2/5] Skipping Skills & Plugins (-SkipSkills)" -ForegroundColor Yellow
}

if (-not $SkipMemory) {
  Write-Host "==> [3/5] Restoring Memory (instincts & vault)..." -ForegroundColor Cyan
  Copy-WithBackup -Source (Join-Path $BundleRoot "memory\instincts") -Dest (Join-Path $DataDir "instincts")
  Copy-WithBackup -Source (Join-Path $BundleRoot "memory\vault") -Dest (Join-Path $DataDir "vault")
} else {
  Write-Host "==> [3/5] Skipping Memory (-SkipMemory)" -ForegroundColor Yellow
}

Write-Host "==> [4/5] Applying Safe Preferences & Harness Hooks..." -ForegroundColor Cyan
$ClaudePrefsSrc = Join-Path $BundleRoot "preferences\claude-prefs.json"
$ClaudeSettingsPath = Join-Path $UserHome ".claude\settings.json"
if (Test-Path $ClaudePrefsSrc) {
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $ClaudeSettingsPath) | Out-Null
  & node -e '
    const fs = require("fs");
    const prefs = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const target = process.argv[2];
    let cur = {};
    if (fs.existsSync(target)) cur = JSON.parse(fs.readFileSync(target, "utf8"));
    if (prefs.theme && !cur.theme) cur.theme = prefs.theme;
    fs.writeFileSync(target, JSON.stringify(cur, null, 2) + "\n", "utf8");
  ' $ClaudePrefsSrc $ClaudeSettingsPath
}

$CodexConfigSrc = Join-Path $BundleRoot "preferences\codex-config.toml"
$CodexConfigDest = Join-Path $UserHome ".codex\config.toml"
if (Test-Path $CodexConfigSrc) {
  if ($OverwriteCodexConfig -or -not (Test-Path $CodexConfigDest)) {
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $CodexConfigDest) | Out-Null
    Copy-Item -Path $CodexConfigSrc -Destination $CodexConfigDest -Force
  }
}

$TargetArg = @()
if ($Targets -eq "auto") {
  $Detected = @()
  if ((Test-Path (Join-Path $UserHome ".claude")) -or (Get-Command claude -ErrorAction SilentlyContinue)) { $Detected += "claude" }
  if ((Test-Path (Join-Path $UserHome ".gemini")) -or (Get-Command antigravity -ErrorAction SilentlyContinue)) { $Detected += "antigravity" }
  if ((Test-Path (Join-Path $UserHome ".codex")) -or (Get-Command codex -ErrorAction SilentlyContinue)) { $Detected += "codex" }
  if ((Test-Path (Join-Path $UserHome ".pi")) -or (Get-Command pi -ErrorAction SilentlyContinue)) { $Detected += "pi" }
  if ($Detected.Count -eq 0) {
    throw "No installed host (~/.claude, ~/.gemini, ~/.codex, ~/.pi) detected in -Targets auto mode. Re-run with -Targets all or e.g. -Targets claude,codex"
  }
  $TargetArg = @("--targets", ($Detected -join ","))
} elseif ($Targets) {
  $TargetArg = @("--targets", $Targets)
}

Push-Location $HarnessDir
try {
  & node bin\harness.js skills dedupe --apply
  if ($LASTEXITCODE -ne 0) { throw "harness skills dedupe failed with exit $LASTEXITCODE" }

  & node bin\harness.js install --apply @TargetArg
  if ($LASTEXITCODE -ne 0) { throw "harness install --apply failed with exit $LASTEXITCODE" }

  Write-Host "==> [5/5] Verifying Installation (doctor, hud, tests)..." -ForegroundColor Cyan
  & node bin\harness.js doctor @TargetArg
  if ($LASTEXITCODE -ne 0) { throw "harness doctor failed with exit $LASTEXITCODE" }

  & node bin\harness.js hud @TargetArg
  if ($LASTEXITCODE -ne 0) { throw "harness hud failed with exit $LASTEXITCODE" }

  if (-not $SkipTests) {
    & npm test
    if ($LASTEXITCODE -ne 0) { throw "npm test failed with exit $LASTEXITCODE" }
  }
} finally {
  Pop-Location
}

Write-Host ""
Write-Host "Migration complete!" -ForegroundColor Green
Write-Host "Next steps:"
Write-Host "  1. Run 'claude' and complete /login (if using Claude Code)"
Write-Host "  2. Run 'codex login' (if using Codex CLI)"
Write-Host "  3. Re-open Antigravity and verify Boring Harness plugin is enabled"
Write-Host "  4. Verify anytime with: node harness\bin\harness.js doctor && node harness\bin\harness.js hud"
