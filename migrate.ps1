#!/usr/bin/env pwsh

# Migration Helper Script
# Automates database migration with proper setup

param(
    [string]$MigrationName = "auto-migration",
    [switch]$Deploy = $false,
    [switch]$Reset = $false
)

$ErrorActionPreference = "Stop"

function Write-Header {
    param([string]$Message)
    Write-Host ""
    Write-Host "╔════════════════════════════════════════════════╗" -ForegroundColor Cyan
    Write-Host "║ $($Message.PadRight(46)) ║" -ForegroundColor Cyan
    Write-Host "╚════════════════════════════════════════════════╝" -ForegroundColor Cyan
    Write-Host ""
}

function Write-Step {
    param([string]$Message)
    Write-Host "▸ $Message" -ForegroundColor Yellow
}

function Write-Success {
    param([string]$Message)
    Write-Host "✓ $Message" -ForegroundColor Green
}

function Write-Error {
    param([string]$Message)
    Write-Host "✗ $Message" -ForegroundColor Red
}

try {
    Write-Header "DATABASE MIGRATION HELPER"

    # Check if we're in the backend directory
    if (-not (Test-Path "prisma\schema.prisma")) {
        Write-Error "Not in backend directory. Run this from the backend folder."
        exit 1
    }

    Write-Step "Checking SSH tunnel connection..."
    
    # Test database connection. The password is not stored in the repository.
    if (-not $env:ENVIRIA_DB_PASSWORD) {
        Write-Error "ENVIRIA_DB_PASSWORD is not set - export the database password first."
        exit 1
    }
    $env:PGPASSWORD = $env:ENVIRIA_DB_PASSWORD
    $testConnection = psql -h localhost -p 5433 -U enviria_user -d enviria_db -c "SELECT 1" 2>&1
    
    if ($LASTEXITCODE -ne 0) {
        Write-Error "Cannot connect to database at localhost:5433"
        Write-Host ""
        Write-Host "Make sure SSH tunnel is active:" -ForegroundColor Cyan
        Write-Host "  ssh -L 5433:localhost:5433 omega-docker" -ForegroundColor Gray
        exit 1
    }

    Write-Success "Database connection OK"

    if ($Reset) {
        Write-Step "Resetting Prisma client and cache..."
        Remove-Item -Path "node_modules\.prisma" -Recurse -Force -ErrorAction SilentlyContinue
        Write-Success "Cache cleared"
    }

    Write-Step "Generating Prisma client..."
    npx prisma generate

    if ($Deploy) {
        Write-Step "Deploying existing migrations (without creating new one)..."
        npx prisma migrate deploy
    }
    else {
        Write-Step "Creating and applying migration: $MigrationName"
        npx prisma migrate dev --name $MigrationName
    }

    Write-Success "Migration completed successfully!"
    Write-Host ""

}
catch {
    Write-Error "Migration failed: $_"
    exit 1
}
finally {
    Remove-Item Env:\PGPASSWORD -ErrorAction SilentlyContinue
}

