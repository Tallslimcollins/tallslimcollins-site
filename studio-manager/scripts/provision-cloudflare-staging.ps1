#Requires -Version 5.1
<#
.SYNOPSIS
  TallSlimCollins Studio Manager — Phase 1 (Milestone A4)
  Interactive Local Provisioning Script for Isolated Cloudflare Workers + D1 + R2 Staging.

.DESCRIPTION
  Runs locally in Stevan's PowerShell terminal so credentials never pass through chat or Git.
  - Uses only Free-Tier Cloudflare resources (`tsc-studio-manager-staging` D1 & `tsc-studio-media-staging` R2).
  - Prompts interactively for the Tallslimcollins Design Stripe Sandbox keys (`sk_test_...`, `whsec_...`)
    and Admin password via `wrangler secret put --env staging`.
  - Applies D1 migrations (`0001_init.sql` and `0002_seed_inventory.sql`).
  - Deploys to `https://tsc-studio-manager-staging.<subdomain>.workers.dev` (zero production DNS changes).
#>

$ErrorActionPreference = "Stop"
$env:PATH = "C:\Users\talls\AppData\Local\hermes\node;" + $env:PATH

Set-Location (Split-Path -Parent $PSScriptRoot)
Write-Host "=== TALLSLIMCOLLINS STUDIO MANAGER · MILESTONE A4 STAGING PROVISIONER ===" -ForegroundColor Cyan

# Step 1: Verify Cloudflare authentication
Write-Host "`n[1/6] Checking Cloudflare Wrangler authentication..." -ForegroundColor Yellow
$whoami = npx.cmd --yes wrangler whoami 2>&1 | Out-String
if ($whoami -match "not authenticated|login") {
  Write-Host "Opening browser for Cloudflare login..." -ForegroundColor Cyan
  npx.cmd --yes wrangler login
} else {
  Write-Host $whoami
}

# Step 2: Create or locate D1 Database (tsc-studio-manager-staging)
Write-Host "`n[2/6] Ensuring free-tier D1 database 'tsc-studio-manager-staging' exists..." -ForegroundColor Yellow
$d1ListJson = npx.cmd --yes wrangler d1 list --json 2>$null | Out-String
$dbId = $null
if ($d1ListJson) {
  try {
    $d1List = $d1ListJson | ConvertFrom-Json
    $match = $d1List | Where-Object { $_.name -eq "tsc-studio-manager-staging" } | Select-Object -First 1
    if ($match) { $dbId = $match.uuid }
  } catch {}
}

if (-not $dbId) {
  $createOut = npx.cmd --yes wrangler d1 create tsc-studio-manager-staging 2>&1 | Out-String
  Write-Host $createOut
  if ($createOut -match 'database_id\s*=\s*"([0-9a-fA-F-]+)"') {
    $dbId = $matches[1]
  }
}

if ($dbId) {
  Write-Host "Bound D1 database_id: $dbId" -ForegroundColor Green
  $tomlPath = Join-Path (Get-Location) "wrangler.toml"
  $toml = Get-Content $tomlPath -Raw
  $toml = $toml -replace 'database_id\s*=\s*"[0-9a-fA-F-]+"', "database_id = `"$dbId`""
  Set-Content $tomlPath -Value $toml -NoNewline
} else {
  Write-Warning "Could not auto-detect D1 database_id. Please paste the UUID into studio-manager/wrangler.toml."
}

# Step 3: Create R2 Bucket (tsc-studio-media-staging)
Write-Host "`n[3/6] Ensuring free-tier R2 bucket 'tsc-studio-media-staging' exists..." -ForegroundColor Yellow
$r2Out = npx.cmd --yes wrangler r2 bucket create tsc-studio-media-staging 2>&1 | Out-String
Write-Host $r2Out

# Step 4: Apply D1 Schema & Draft Inventory Seed Migrations
Write-Host "`n[4/6] Applying D1 schema (0001) and 7-piece draft seed inventory (0002) to remote staging..." -ForegroundColor Yellow
npx.cmd --yes wrangler d1 migrations apply tsc-studio-manager-staging --env staging --remote

# Step 5: Configure Isolated Staging Secrets (Interactive — Never stored in files or Git)
Write-Host "`n[5/6] Configuring Worker secrets in Cloudflare Staging (enter values when prompted):" -ForegroundColor Yellow
Write-Host "  -> 1. TSC_ADMIN_PASSWORD (choose a strong password, minimum 12 characters)" -ForegroundColor Cyan
npx.cmd --yes wrangler secret put TSC_ADMIN_PASSWORD --env staging

Write-Host "  -> 2. STRIPE_SECRET_KEY (paste Tallslimcollins Design sandbox key starting with sk_test_...)" -ForegroundColor Cyan
npx.cmd --yes wrangler secret put STRIPE_SECRET_KEY --env staging

Write-Host "  -> 3. STRIPE_WEBHOOK_SECRET (paste Tallslimcollins Design sandbox webhook signing secret starting with whsec_...)" -ForegroundColor Cyan
npx.cmd --yes wrangler secret put STRIPE_WEBHOOK_SECRET --env staging

$configureEmail = Read-Host "Do you want to configure RESEND_API_KEY now for live email receipt delivery? (y/n)"
if ($configureEmail -match '^[Yy]') {
  npx.cmd --yes wrangler secret put RESEND_API_KEY --env staging
}

# Step 6: Deploy Isolated Staging Worker (*.workers.dev)
Write-Host "`n[6/6] Deploying isolated staging Worker (tsc-studio-manager-staging)..." -ForegroundColor Yellow
npx.cmd --yes wrangler deploy --env staging

Write-Host "`n=== STAGING DEPLOYMENT COMPLETE ===" -ForegroundColor Green
Write-Host "Next: Run .\scripts\verify-remote-staging.ps1 -StagingUrl https://tsc-studio-manager-staging.<your-subdomain>.workers.dev" -ForegroundColor Cyan
