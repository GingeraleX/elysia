#!/usr/bin/env pwsh
# Add the 'default' column to TenantConfig table
# This needs to be run manually with SSH tunnel active

$env:PGPASSWORD = "$env:ENVIRIA_DB_PASSWORD"

# For Windows, we'll use Prisma directly
cd "C:\Users\GingeraleX\Desktop\Enviria\backend"

Write-Host "Adding 'default' column to TenantConfig..." -ForegroundColor Cyan

# Use Prisma's raw query capability
$sql = 'ALTER TABLE "TenantConfig" ADD COLUMN "default" BOOLEAN NOT NULL DEFAULT false;'

npx prisma db execute --stdin <<EOF
$sql
EOF

if ($LASTEXITCODE -eq 0) {
    Write-Host "✅ Column added successfully!" -ForegroundColor Green
    Write-Host "The default field feature is now fully active!" -ForegroundColor Green
} else {
    Write-Host "❌ Failed to add column" -ForegroundColor Red
    Write-Host "You may need to run this SQL directly:" -ForegroundColor Yellow
    Write-Host $sql -ForegroundColor Gray
}

