const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();

async function main() {
  try {
    console.log('🔄 Applying migration: allow multiple configs per tenant...');
    
    // Drop unique constraint
    console.log('➕ Removing unique constraint on tenantId...');
    await prisma.$executeRaw`
      ALTER TABLE "TenantConfig" DROP CONSTRAINT IF EXISTS "TenantConfig_tenantId_key"
    `;
    console.log('✅ Removed unique constraint');
    
    // Create index for efficient queries
    console.log('➕ Creating index on tenantId...');
    await prisma.$executeRaw`
      CREATE INDEX IF NOT EXISTS "TenantConfig_tenantId_idx" ON "TenantConfig"("tenantId")
    `;
    console.log('✅ Created index');
    
    console.log('✅ Migration applied successfully');
  } catch (error) {
    console.error('❌ Error applying migration:', error);
    process.exit(1);
  } finally {
    await prisma.$disconnect();
  }
}

main();

