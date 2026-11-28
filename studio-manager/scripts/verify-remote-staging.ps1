#Requires -Version 5.1
<#
.SYNOPSIS
  Verifies the deployed Cloudflare Worker staging endpoint (`https://tsc-studio-manager-staging.<subdomain>.workers.dev`).
#>
param(
  [Parameter(Mandatory = $true)]
  [string]$StagingUrl
)

$ErrorActionPreference = "Stop"
$base = $StagingUrl.TrimEnd('/')

Write-Host "=== VERIFYING REMOTE CLOUDFLARE STAGING: $base ===" -ForegroundColor Cyan

# 1. Health & Binding Readiness Probe
Write-Host "`n[1/4] Checking /api/health readiness probe..." -ForegroundColor Yellow
$health = Invoke-RestMethod -Uri "$base/api/health" -Method Get
$health | ConvertTo-Json -Depth 4 | Write-Host

# 2. Verify Simulator Lockdown (must return 403 Forbidden in remote staging)
Write-Host "`n[2/4] Verifying simulated payment route lockdown (/api/test-stripe/complete -> 403)..." -ForegroundColor Yellow
try {
  Invoke-WebRequest -Uri "$base/api/test-stripe/complete" -Method Post -Body '{}' -ContentType "application/json" -UseBasicParsing | Out-Null
  Write-Error "SECURITY FAILURE: Simulator route did not return 403!"
} catch {
  $code = [int]$_.Exception.Response.StatusCode
  if ($code -eq 403) {
    Write-Host "PASS: Simulator route is hard-blocked with 403 Forbidden." -ForegroundColor Green
  } else {
    Write-Warning "Unexpected status code on simulator route: $code"
  }
}

# 3. Verify Public Catalog & Storefront Preview Page
Write-Host "`n[3/4] Checking /api/public/catalog and /custom-wall-art.html..." -ForegroundColor Yellow
$cat = Invoke-RestMethod -Uri "$base/api/public/catalog" -Method Get
Write-Host "Catalog status: $($cat.status) | Stripe mode: $($cat.stripe_mode) | Published count: $($cat.artworks.Count)" -ForegroundColor Green

$page = Invoke-WebRequest -Uri "$base/custom-wall-art.html" -Method Get -UseBasicParsing
Write-Host "Staged Storefront HTML (/custom-wall-art.html) HTTP $($page.StatusCode) ($($page.Content.Length) bytes)" -ForegroundColor Green

# 4. Verify Admin UI & Unauthenticated API Lockdown (401)
Write-Host "`n[4/4] Verifying /admin UI and /api/admin/dashboard 401 guard..." -ForegroundColor Yellow
$adminPage = Invoke-WebRequest -Uri "$base/admin" -Method Get -UseBasicParsing
Write-Host "Admin UI (/admin) HTTP $($adminPage.StatusCode)" -ForegroundColor Green

try {
  Invoke-WebRequest -Uri "$base/api/admin/dashboard" -Method Get -UseBasicParsing | Out-Null
  Write-Error "SECURITY FAILURE: /api/admin/dashboard allowed unauthenticated access!"
} catch {
  $code = [int]$_.Exception.Response.StatusCode
  if ($code -eq 401) {
    Write-Host "PASS: /api/admin/dashboard denied unauthenticated request with 401." -ForegroundColor Green
  } else {
    Write-Warning "Unexpected status on /api/admin/dashboard: $code"
  }
}

Write-Host "`n=== REMOTE STAGING SMOKE VERIFICATION COMPLETE ===" -ForegroundColor Cyan
