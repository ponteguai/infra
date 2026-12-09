<#
.SYNOPSIS
  Compares the environment variables of every Ponteguai service with docs/env-matrix.md and compose/docker-compose.yml.

.DESCRIPTION
  Sources of truth per service: its .env.example and the variables its code reads (api: config/env.ts, mcp: src/config.ts,
  dashboard/storefront: process.env.* in src and next.config.ts).
  ERROR   a variable the service reads or declares that is not documented in the matrix, or a ${VAR} used by the compose
          file that compose/.env.example does not declare.
  WARN    declared but not wired into compose, documented but not declared (e.g. added by the hardening phase and not yet
          in the code), compose passes a variable the service does not declare.
  Read by the code but not configuration (set by the runtime): NODE_ENV, VERCEL (set by Vercel), CI, Next's own.
  Exit code 1 when there is any ERROR.

.PARAMETER SiblingsRoot
  Folder that holds ponteguai-api, ponteguai-dashboard, ponteguai-storefront and ponteguai-mcp. Default: the parent of this repo.

.PARAMETER ComposeOnly
  Only check compose/docker-compose.yml against compose/.env.example and the matrix (no sibling repositories needed).
#>
[CmdletBinding()]
param(
    [string]$SiblingsRoot,
    [switch]$ComposeOnly
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
if (-not $SiblingsRoot) { $SiblingsRoot = Split-Path -Parent $repoRoot }
# Path segments are combined with the platform's separator so the script also runs on PowerShell 7 for Linux
function P([string[]]$parts) { return [System.IO.Path]::Combine($parts) }

$matrixPath = P @($repoRoot, 'docs', 'env-matrix.md')
$composePath = P @($repoRoot, 'compose', 'docker-compose.yml')
$composeEnvPath = P @($repoRoot, 'compose', '.env.example')

# Variables that are deliberately not passed through compose (reason in the value)
$notInCompose = @{
    api        = @{ STRIPE_API_BASE_URL = 'tests only, never set in production' }
    dashboard  = @{
        NEXT_PUBLIC_CLERK_SIGN_IN_URL = 'Dockerfile default'
        NEXT_PUBLIC_CLERK_SIGN_UP_URL = 'Dockerfile default'
        NEXT_PUBLIC_CLERK_SIGN_IN_FALLBACK_REDIRECT_URL = 'Dockerfile default'
        NEXT_PUBLIC_CLERK_SIGN_UP_FALLBACK_REDIRECT_URL = 'Dockerfile default'
        NEXT_PUBLIC_STOREFRONT_ORDER_PATH = 'Dockerfile default'
    }
    storefront = @{ DEV_STORE_SLUG = 'development only' }
}
# Read by the code but not configuration (set by the runtime or derived)
$ignoredInCode = @('NODE_ENV', 'SF_IMAGE_HOSTS', 'NEXT_RUNTIME', 'NEXT_PHASE', 'CI', 'VERCEL')
# Variables compose passes that a runtime library reads (not the service's own configuration schema)
$sdkVariables = @('AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY')
# compose service(s) whose environment/build args count for each project
$composeServices = @{ api = @('api', 'migrate'); dashboard = @('dashboard'); storefront = @('storefront'); mcp = @('mcp') }

$errors = New-Object System.Collections.Generic.List[string]
$warnings = New-Object System.Collections.Generic.List[string]
function Add-Error([string]$m) { $script:errors.Add($m) }
function Add-Warn([string]$m) { $script:warnings.Add($m) }

function Get-EnvExampleVars([string]$path) {
    $names = @()
    foreach ($line in Get-Content -LiteralPath $path) {
        # commented-out examples ("# BILLING_PLANS=...") are not declarations
        if ($line -match '^\s*([A-Z][A-Z0-9_]*)=') { $names += $Matches[1] }
    }
    return $names | Sort-Object -Unique
}

function Get-CommentedExampleVars([string]$path) {
    # "# TRUST_FORWARDED_FOR=false": an optional setting shown as a commented example (documented, but not a declaration)
    $names = @()
    foreach ($line in Get-Content -LiteralPath $path) { if ($line -match '^\s*#\s*([A-Z][A-Z0-9_]*)=') { $names += $Matches[1] } }
    return $names | Sort-Object -Unique
}

function Get-MatrixVars([string]$path) {
    $result = @{}
    $section = $null
    foreach ($line in Get-Content -LiteralPath $path) {
        # "## api (ponteguai-api)" -> section "api"; any other H2 ends the previous section
        if ($line -match '^##\s+(\S+)') { $section = $Matches[1].ToLower(); if (-not $result.ContainsKey($section)) { $result[$section] = @() }; continue }
        if ($section -and $line -match '^\|\s*`([A-Z][A-Z0-9_]*)`') { $result[$section] += $Matches[1] }
    }
    return $result
}

function Get-ComposeVars([string]$path) {
    # Parses the layout used in this repo: services at 2 spaces, "environment:"/"args:" at 4 and keys at 6/8 spaces.
    $result = @{}
    $service = $null; $block = $null
    foreach ($line in Get-Content -LiteralPath $path) {
        if ($line -match '^services:\s*$') { $inServices = $true; continue }
        if ($line -match '^\S' -and $line -notmatch '^services:') { $inServices = $false }
        if (-not $inServices) { continue }
        if ($line -match '^  ([a-z0-9-]+):\s*$') { $service = $Matches[1]; $block = $null; if (-not $result.ContainsKey($service)) { $result[$service] = @() }; continue }
        if ($line -match '^    (environment|args):(\s+&\S+)?\s*$' -or $line -match '^      (args):\s*$') { $block = $Matches[1]; continue }
        if ($line -match '^    \S' -and $line -notmatch '^      ') { if ($line -notmatch '^    (environment|args):') { $block = $null } }
        if ($service -and $block -and $line -match '^\s{6,8}([A-Z][A-Z0-9_]*):') { $result[$service] += $Matches[1] }
    }
    return $result
}

function Get-CodeVars([string]$project, [string]$dir) {
    $names = @()
    switch ($project) {
        'api' {
            $text = Get-Content -LiteralPath (P @($dir, 'src', 'shared', 'infrastructure', 'config', 'env.ts')) -Raw
            $names += [regex]::Matches($text, '(?m)^\s{4}([A-Z][A-Z0-9_]+):\s*(z\b|masterKey)') | ForEach-Object { $_.Groups[1].Value }
        }
        'mcp' {
            $text = Get-Content -LiteralPath (P @($dir, 'src', 'config.ts')) -Raw
            $names += [regex]::Matches($text, '(?m)^\s{2}([A-Z][A-Z0-9_]+):\s*z\.') | ForEach-Object { $_.Groups[1].Value }
        }
        default {
            $files = @(Get-ChildItem -LiteralPath (Join-Path $dir 'src') -Recurse -File -Include *.ts, *.tsx, *.mjs | Where-Object { $_.Name -notmatch '\.test\.' })
            $files += Get-Item -LiteralPath (Join-Path $dir 'next.config.ts') -ErrorAction SilentlyContinue
            foreach ($f in $files) {
                $source = Get-Content -LiteralPath $f.FullName -Raw
                $names += [regex]::Matches($source, 'process\.env\.([A-Z][A-Z0-9_]*[A-Z0-9])(?![A-Z0-9_*])') | ForEach-Object { $_.Groups[1].Value }
                # helpers that receive the environment as a parameter (`env.FRONTEND_TRUST_TOKEN`)
                $names += [regex]::Matches($source, '(?<![\w.])env\.([A-Z][A-Z0-9_]*[A-Z0-9])(?![A-Z0-9_*])') | ForEach-Object { $_.Groups[1].Value }
            }
        }
    }
    return $names | Where-Object { ($ignoredInCode -notcontains $_) -and ($_ -notlike 'E2E_*') } | Sort-Object -Unique
}

foreach ($p in @($matrixPath, $composePath, $composeEnvPath)) {
    if (-not (Test-Path -LiteralPath $p)) { Write-Host "Missing file: $p" -ForegroundColor Red; exit 2 }
}

$matrix = Get-MatrixVars $matrixPath
$compose = Get-ComposeVars $composePath

# 1. compose file <-> compose/.env.example
$composeText = Get-Content -LiteralPath $composePath -Raw
$referenced = [regex]::Matches($composeText, '\$\{([A-Z][A-Z0-9_]*)') | ForEach-Object { $_.Groups[1].Value } | Sort-Object -Unique
$declared = Get-EnvExampleVars $composeEnvPath
foreach ($v in $referenced) { if ($declared -notcontains $v) { Add-Error "compose: `${$v} is used by docker-compose.yml but not declared in compose/.env.example" } }
foreach ($v in $declared) { if ($referenced -notcontains $v -and $v -ne 'COMPOSE_PROFILES') { Add-Warn "compose: $v is declared in compose/.env.example but never used by docker-compose.yml" } }
if (-not $matrix.ContainsKey('compose')) { Add-Error 'env-matrix.md has no "## compose" section' }
else {
    # compose variables are documented under "## compose" or, when they keep the service's own name, under that service
    $everywhere = @(); foreach ($k in $matrix.Keys) { $everywhere += $matrix[$k] }
    foreach ($v in $declared) { if ($everywhere -notcontains $v) { Add-Error "matrix: compose/.env.example variable $v is not documented in env-matrix.md" } }
}

# 2. each service
if (-not $ComposeOnly) {
    foreach ($project in 'api', 'dashboard', 'storefront', 'mcp') {
        $dir = Join-Path $SiblingsRoot "ponteguai-$project"
        if (-not (Test-Path -LiteralPath $dir)) { Add-Warn "${project}: $dir not found, skipped (run scripts/bootstrap.ps1)"; continue }
        $examplePath = Join-Path $dir '.env.example'
        $example = if (Test-Path -LiteralPath $examplePath) { @(Get-EnvExampleVars $examplePath) } else { Add-Error "${project}: .env.example is missing"; @() }
        $code = @(Get-CodeVars $project $dir)
        $documented = if ($matrix.ContainsKey($project)) { @($matrix[$project]) } else { Add-Error "env-matrix.md has no '## $project' section"; @() }
        $wired = @(); foreach ($s in $composeServices[$project]) { if ($compose.ContainsKey($s)) { $wired += $compose[$s] } }
        $allowed = if ($notInCompose.ContainsKey($project)) { $notInCompose[$project] } else { @{} }

        foreach ($v in ($example + $code | Sort-Object -Unique)) {
            if ($documented -notcontains $v) { Add-Error "${project}: $v is read/declared by the service but missing from env-matrix.md" }
            if ($wired -notcontains $v -and -not $allowed.ContainsKey($v)) { Add-Warn "${project}: $v is not passed by docker-compose.yml" }
        }
        $commented = if (Test-Path -LiteralPath $examplePath) { @(Get-CommentedExampleVars $examplePath) } else { @() }
        foreach ($v in $code) { if (($example -notcontains $v) -and ($commented -notcontains $v)) { Add-Warn "${project}: $v is read by the code but absent from .env.example" } }
        foreach ($v in $documented) { if (($example + $code) -notcontains $v) { Add-Warn "${project}: $v is documented but neither in .env.example nor in the code (hardening phase not merged yet?)" } }
        foreach ($v in $wired) { if ((($example + $code) -notcontains $v) -and ($sdkVariables -notcontains $v)) { Add-Warn "${project}: docker-compose.yml passes $v, which the service does not declare" } }
    }
}

foreach ($w in $warnings) { Write-Host "WARN   $w" -ForegroundColor Yellow }
foreach ($e in $errors) { Write-Host "ERROR  $e" -ForegroundColor Red }
Write-Host ("{0} error(s), {1} warning(s)" -f $errors.Count, $warnings.Count)
if ($errors.Count -gt 0) { exit 1 }
