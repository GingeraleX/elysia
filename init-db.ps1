#!/usr/bin/env pwsh

# Fresh Database Setup Script
# Drops the schema and rebuilds it from prisma/migrations.
#
# The work is done by tools/wipe_db.py so there is one implementation of it: the
# previous version called `prisma db push`, which creates the tables *without*
# writing migration history. A database built that way has nothing in
# _prisma_migrations, so `migrate status` reports drift and `migrate deploy`
# cannot tell what has been applied — exactly the state this script is meant to
# get you out of, not into.

$ErrorActionPreference = "Stop"

Write-Host ""
Write-Host "╔════════════════════════════════════════════════╗" -ForegroundColor Red
Write-Host "║         FRESH DATABASE INITIALIZATION          ║" -ForegroundColor Red
Write-Host "║     WARNING: This will DELETE all data!       ║" -ForegroundColor Red
Write-Host "╚════════════════════════════════════════════════╝" -ForegroundColor Red
Write-Host ""
Write-Host "PostgreSQL only (User, Session, GuestQuota)." -ForegroundColor Gray
Write-Host "Weaviate — conversations and collections — is not touched." -ForegroundColor Gray
Write-Host ""

$confirm = Read-Host "Type 'YES I UNDERSTAND' to proceed"
if ($confirm -ne "YES I UNDERSTAND") {
    Write-Host "Cancelled." -ForegroundColor Yellow
    exit 1
}

$python = Get-Command python3 -ErrorAction SilentlyContinue
if (-not $python) { $python = Get-Command python -ErrorAction SilentlyContinue }
if (-not $python) {
    Write-Host "✗ Python 3 is required: it runs tools/wipe_db.py" -ForegroundColor Red
    exit 1
}

$resetScript = Join-Path $PSScriptRoot "../tools/wipe_db.py"
& $python.Source $resetScript --yes
exit $LASTEXITCODE
