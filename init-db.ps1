#!/usr/bin/env pwsh

# Fresh Database Setup Script
# Drops old DB and creates new one from scratch

Write-Host ""
Write-Host "╔════════════════════════════════════════════════╗" -ForegroundColor Red
Write-Host "║         FRESH DATABASE INITIALIZATION          ║" -ForegroundColor Red
Write-Host "║     WARNING: This will DELETE all data!       ║" -ForegroundColor Red
Write-Host "╚════════════════════════════════════════════════╝" -ForegroundColor Red
Write-Host ""

$confirm = Read-Host "Type 'YES I UNDERSTAND' to proceed"
if ($confirm -ne "YES I UNDERSTAND") {
    Write-Host "Cancelled." -ForegroundColor Yellow
    exit 1
}

Write-Host ""
Write-Host "🔄 Resetting Prisma..." -ForegroundColor Cyan
Remove-Item -Path "node_modules\.prisma" -Recurse -Force -ErrorAction SilentlyContinue
Write-Host "✓ Prisma cache cleared" -ForegroundColor Green

Write-Host ""
Write-Host "🔄 Generating Prisma client..." -ForegroundColor Cyan
npx prisma generate
Write-Host "✓ Prisma client generated" -ForegroundColor Green

Write-Host ""
Write-Host "🔄 Pushing schema to database..." -ForegroundColor Cyan
Write-Host "   (This will create all tables from scratch)" -ForegroundColor Gray
npx prisma db push

if ($LASTEXITCODE -eq 0) {
    Write-Host ""
    Write-Host "╔════════════════════════════════════════════════╗" -ForegroundColor Green
    Write-Host "║  ✓ Database initialized successfully!         ║" -ForegroundColor Green
    Write-Host "║                                                ║" -ForegroundColor Green
    Write-Host "║  Your database is now ready to use with the   ║" -ForegroundColor Green
    Write-Host "║  latest schema including collection analysis  ║" -ForegroundColor Green
    Write-Host "╚════════════════════════════════════════════════╝" -ForegroundColor Green
    Write-Host ""
}
else {
    Write-Host ""
    Write-Host "✗ Failed to initialize database" -ForegroundColor Red
    exit 1
}

