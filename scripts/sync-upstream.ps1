<#
.SYNOPSIS
Safely merge new commits from upstream (woolimi/robotics-roadmap) into this fork,
install updated npm dependencies if package-lock.json changed, run tests + build,
rebuild the robotics-quiz-add catalog if present, and optionally push origin/main.

.EXAMPLE
.\scripts\sync-upstream.ps1
.\scripts\sync-upstream.ps1 -Push
#>
[CmdletBinding()]
param(
  [switch]$Push,
  [switch]$SkipBuild
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$SiteDir = Join-Path $RepoRoot 'site'
$UpstreamUrl = 'https://github.com/woolimi/robotics-roadmap.git'

function Invoke-Checked {
  param([string]$File, [string[]]$Arguments, [string]$WorkingDirectory = $RepoRoot)
  Push-Location $WorkingDirectory
  try {
    & $File @Arguments
    if ($LASTEXITCODE -ne 0) {
      throw "Command failed ($LASTEXITCODE): $File $($Arguments -join ' ')"
    }
  } finally {
    Pop-Location
  }
}

Push-Location $RepoRoot
try {
  $branch = (& git rev-parse --abbrev-ref HEAD).Trim()
  if ($branch -ne 'main') {
    throw "Expected branch 'main', currently on '$branch'."
  }

  $dirty = & git status --porcelain
  if ($dirty) {
    throw "Working tree has uncommitted changes. Commit or stash them before syncing upstream."
  }

  $remotes = & git remote
  if ($remotes -notcontains 'upstream') {
    Write-Host "Adding upstream remote: $UpstreamUrl"
    Invoke-Checked git @('remote', 'add', 'upstream', $UpstreamUrl)
  }

  Write-Host "Fetching upstream/main..."
  Invoke-Checked git @('fetch', 'upstream', 'main')

  $behind = [int]((& git rev-list --count 'HEAD..upstream/main').Trim())
  if ($behind -eq 0) {
    Write-Host "Already up to date with upstream/main."
    exit 0
  }

  Write-Host "Incoming commits from upstream/main ($behind):"
  & git log --oneline 'HEAD..upstream/main'

  $lockPath = Join-Path $SiteDir 'package-lock.json'
  $lockBefore = if (Test-Path $lockPath) { (Get-FileHash $lockPath -Algorithm SHA256).Hash } else { '' }

  Write-Host "Merging upstream/main..."
  & git merge --no-edit upstream/main
  if ($LASTEXITCODE -ne 0) {
    Write-Host ""
    Write-Warning "Merge conflict detected. Conflicted files:"
    & git diff --name-only --diff-filter=U
    Write-Host "Resolve the conflicts, run 'git commit --no-edit', or abort with 'git merge --abort'."
    exit 1
  }

  $lockAfter = if (Test-Path $lockPath) { (Get-FileHash $lockPath -Algorithm SHA256).Hash } else { '' }
  if ($lockAfter -ne $lockBefore) {
    Write-Host "package-lock.json changed; running npm ci..."
    Invoke-Checked npm @('ci') $SiteDir
  }

  Write-Host "Running test suite..."
  Invoke-Checked npx @('vitest', 'run', '--testTimeout=15000') $SiteDir

  if (-not $SkipBuild) {
    Write-Host "Building production bundle..."
    Invoke-Checked npm @('run', 'build') $SiteDir
  }

  $catalogScript = 'C:\Users\k\.codex\skills\robotics-quiz-add\scripts\build_catalog.py'
  if (Test-Path $catalogScript) {
    $py = if (Test-Path 'C:\Users\k\AppData\Local\Programs\Python\Python312\python.exe') {
      'C:\Users\k\AppData\Local\Programs\Python\Python312\python.exe'
    } else {
      'python'
    }
    Write-Host "Rebuilding robotics-quiz-add catalog..."
    Invoke-Checked $py @($catalogScript)
  }

  if ($Push) {
    Write-Host "Pushing main to origin..."
    Invoke-Checked git @('push', 'origin', 'main')
    if (Get-Command gh -ErrorAction SilentlyContinue) {
      Write-Host "Triggering GitHub Pages workflow..."
      Invoke-Checked gh @('workflow', 'run', 'pages.yml', '-R', 'JunhyungLee25/robotics-roadmap', '--ref', 'main')
    }
    Write-Host "Done! GitHub Pages deployment triggered."
  } else {
    Write-Host "Local merge & verification succeeded. Run 'git push origin main' (or re-run with -Push) to deploy."
  }
} finally {
  Pop-Location
}
