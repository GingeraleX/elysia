ALTER TABLE "TenantConfig" 
ADD COLUMN IF NOT EXISTS "name" TEXT DEFAULT 'Default Configuration';

ALTER TABLE "TenantConfig" 
ADD COLUMN IF NOT EXISTS "settings" TEXT;

