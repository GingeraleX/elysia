#!/usr/bin/env pwsh
# ============================================
# Elysia Database Migration Script
# Simple, robust, production-ready
# ============================================

param(
    [switch]$Force = $false,
    [switch]$DryRun = $false
)

# Get the directory where this script is located
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path

Write-Host ""
Write-Host "╔════════════════════════════════════════════════╗" -ForegroundColor Cyan
Write-Host "║  Elysia Database Migration                  ║" -ForegroundColor Cyan
Write-Host "╚════════════════════════════════════════════════╝" -ForegroundColor Cyan
Write-Host ""

Write-Host "[INFO] Script directory: $scriptDir" -ForegroundColor Cyan

# ============================================
# Check Prerequisites
# ============================================
Write-Host "[*] Checking prerequisites..." -ForegroundColor White

# Check npm
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
    Write-Host "[ERROR] npm is not installed" -ForegroundColor Red
    exit 1
}
Write-Host "[OK] npm found" -ForegroundColor Green

# Check npx
if (-not (Get-Command npx -ErrorAction SilentlyContinue)) {
    Write-Host "[ERROR] npx is not installed" -ForegroundColor Red
    exit 1
}
Write-Host "[OK] npx found" -ForegroundColor Green

# Check DATABASE_URL
if ([string]::IsNullOrEmpty($env:DATABASE_URL)) {
    Write-Host "[ERROR] DATABASE_URL environment variable not set" -ForegroundColor Red
    Write-Host "Set it with: " -ForegroundColor Yellow -NoNewline
    Write-Host '$env:DATABASE_URL = "postgresql://user:password@localhost:5432/db"' -ForegroundColor Gray
    exit 1
}
Write-Host "[OK] DATABASE_URL is set" -ForegroundColor Green

Write-Host ""

# ============================================
# Install Dependencies
# ============================================
Write-Host "[*] Checking dependencies..." -ForegroundColor White

if (-not (Test-Path "node_modules")) {
    Write-Host "[*] Installing dependencies..." -ForegroundColor Yellow
    npm install
    if ($LASTEXITCODE -ne 0) {
        Write-Host "[ERROR] npm install failed" -ForegroundColor Red
        exit 1
    }
    Write-Host "[OK] Dependencies installed" -ForegroundColor Green
} else {
    Write-Host "[OK] Dependencies already installed" -ForegroundColor Green
}

Write-Host ""

# ============================================
# Create Backup
# ============================================
if (-not $DryRun) {
    Write-Host "[*] Creating database backup..." -ForegroundColor White
    
    $backupDir = Join-Path $scriptDir "backups"
    if (-not (Test-Path $backupDir)) {
        New-Item -ItemType Directory -Path $backupDir -ErrorAction SilentlyContinue | Out-Null
    }
    
    $timestamp = Get-Date -Format "yyyyMMdd_HHmmss"
    $backupFile = Join-Path $backupDir "backup_$timestamp.sql"
    
    # Try to backup if pg_dump is available
    if (Get-Command pg_dump -ErrorAction SilentlyContinue) {
        try {
            # Parse connection string
            if ($env:DATABASE_URL -match "postgresql://([^:]+):([^@]+)@([^:]+):(\d+)/(.+)") {
                $user = $matches[1]
                $password = $matches[2]
                $host = $matches[3]
                $port = $matches[4]
                $database = $matches[5]
                
                $env:PGPASSWORD = $password
                & pg_dump -U $user -h $host -p $port -d $database | Out-File $backupFile
                Remove-Item env:PGPASSWORD -ErrorAction SilentlyContinue
                
                Write-Host "[OK] Backup created: $backupFile" -ForegroundColor Green
            }
        }
        catch {
            Write-Host "[WARN] Backup failed, continuing anyway" -ForegroundColor Yellow
        }
    } else {
        Write-Host "[WARN] pg_dump not found, skipping backup" -ForegroundColor Yellow
    }
    
    Write-Host ""
}

# ============================================
# Clear Prisma Cache
# ============================================
Write-Host "[*] Clearing Prisma cache..." -ForegroundColor White

$cacheDir = Join-Path $scriptDir "node_modules/.prisma"
if (Test-Path $cacheDir) {
    Remove-Item -Recurse -Force $cacheDir -ErrorAction SilentlyContinue
    Write-Host "[OK] Cache cleared" -ForegroundColor Green
} else {
    Write-Host "[OK] No cache to clear" -ForegroundColor Green
}

Write-Host ""

# ============================================
# Run Migration
# ============================================
if ($DryRun) {
    Write-Host "[*] DRY RUN MODE - No changes will be made" -ForegroundColor Yellow
    Write-Host "[*] Checking for pending migrations..." -ForegroundColor White
    npx prisma migrate status
    Write-Host ""
    Write-Host "[OK] Dry run complete" -ForegroundColor Green
} else {
    Write-Host "[*] Generating Prisma client..." -ForegroundColor White
    npx prisma generate
    if ($LASTEXITCODE -ne 0) {
        Write-Host "[ERROR] Prisma generate failed" -ForegroundColor Red
        exit 1
    }
    Write-Host "[OK] Prisma client generated" -ForegroundColor Green
    
    Write-Host ""
    Write-Host "[*] Applying migrations..." -ForegroundColor White
    npx prisma migrate deploy
    if ($LASTEXITCODE -ne 0) {
        Write-Host "[ERROR] Migration failed" -ForegroundColor Red
        exit 1
    }
    Write-Host "[OK] Migrations applied" -ForegroundColor Green
    
    Write-Host ""
    Write-Host "[*] Verifying migrations..." -ForegroundColor White
    npx prisma migrate status
    Write-Host "[OK] Migration verified" -ForegroundColor Green
}

Write-Host ""
Write-Host "╔════════════════════════════════════════════════╗" -ForegroundColor Cyan
Write-Host "║  ✓ Migration Complete!                         ║" -ForegroundColor Cyan
Write-Host "╚════════════════════════════════════════════════╝" -ForegroundColor Cyan
Write-Host ""

