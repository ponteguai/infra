<#
.SYNOPSIS
  Checks (and optionally clones) the sibling repositories the compose stack builds from.

.DESCRIPTION
  compose/docker-compose.yml expects this layout:
      <root>\ponteguai-infra  (this repository)
      <root>\ponteguai-api
      <root>\ponteguai-dashboard
      <root>\ponteguai-storefront
      <root>\ponteguai-mcp
  Missing repositories are cloned from -BaseUrl when it is given (for example https://github.com/your-org); otherwise
  they are only reported. Existing repositories are never modified unless -Pull is given (fast-forward only).

.PARAMETER BaseUrl
  Git base URL that hosts the four repositories, without a trailing slash.

.PARAMETER Pull
  Run `git pull --ff-only` in repositories that already exist and have a clean working tree.

.EXAMPLE
  .\scripts\bootstrap.ps1 -BaseUrl https://github.com/your-org
#>
[CmdletBinding()]
param(
    [string]$BaseUrl,
    [switch]$Pull
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$root = Split-Path -Parent $repoRoot
$repos = 'ponteguai-api', 'ponteguai-dashboard', 'ponteguai-storefront', 'ponteguai-mcp'
$problems = 0

function Test-Tool([string]$name) {
    $cmd = Get-Command $name -ErrorAction SilentlyContinue
    if (-not $cmd) { Write-Host ("  [missing] {0}" -f $name) -ForegroundColor Red; $script:problems++; return }
    Write-Host ("  [ok]      {0}" -f $name)
}

Write-Host 'Tools'
Test-Tool 'git'
Test-Tool 'docker'
Test-Tool 'node'
if (Get-Command docker -ErrorAction SilentlyContinue) {
    & docker compose version *> $null
    if ($LASTEXITCODE -eq 0) { Write-Host '  [ok]      docker compose' } else { Write-Host '  [missing] docker compose (plugin)' -ForegroundColor Red; $problems++ }
}

Write-Host "Layout under $root"
foreach ($name in $repos) {
    $path = Join-Path $root $name
    if (-not (Test-Path -LiteralPath $path)) {
        if ($BaseUrl) {
            Write-Host ("  [clone]   {0}" -f $name)
            & git clone "$($BaseUrl.TrimEnd('/'))/$name.git" $path
            if ($LASTEXITCODE -ne 0) { Write-Host "  clone failed for $name" -ForegroundColor Red; $problems++; continue }
        } else {
            Write-Host ("  [missing] {0} (use -BaseUrl to clone it)" -f $name) -ForegroundColor Red
            $problems++
            continue
        }
    } elseif ($Pull -and (Test-Path -LiteralPath (Join-Path $path '.git'))) {
        $dirty = & git -C $path status --porcelain
        if ($dirty) { Write-Host ("  [dirty]   {0}: not pulling" -f $name) -ForegroundColor Yellow }
        else { & git -C $path pull --ff-only | Out-Null }
    }

    $branch = if (Test-Path -LiteralPath (Join-Path $path '.git')) { (& git -C $path rev-parse --abbrev-ref HEAD 2>$null) } else { 'not a git repository' }
    $dockerfile = Test-Path -LiteralPath (Join-Path $path 'Dockerfile')
    $envExample = Test-Path -LiteralPath (Join-Path $path '.env.example')
    $state = "branch $branch"
    if (-not $dockerfile) { $state += ', NO Dockerfile'; $problems++ }
    if (-not $envExample) { $state += ', NO .env.example'; $problems++ }
    Write-Host ("  [ok]      {0}: {1}" -f $name, $state)
}

Write-Host 'Compose environment'
$envFile = Join-Path (Join-Path $repoRoot 'compose') '.env'
if (Test-Path -LiteralPath $envFile) { Write-Host '  [ok]      compose\.env exists' }
else { Write-Host '  [todo]    copy compose\.env.example to compose\.env and fill in the secrets (docs/env-matrix.md)' -ForegroundColor Yellow }

if ($problems -gt 0) { Write-Host "$problems problem(s) found" -ForegroundColor Red; exit 1 }
Write-Host 'Layout looks good. Next: cd compose; docker compose up -d --build'
