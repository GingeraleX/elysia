const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();

async function main() {
  try {
    console.log('🔄 Checking if columns exist...');
    
    // Try to query a config to see if columns exist
    const result = await prisma.$queryRaw`
      SELECT column_name 
      FROM information_schema.columns 
      WHERE table_name='TenantConfig' AND column_name IN ('name', 'settings')
    `;
    
    console.log('Existing columns:', result.map(r => r.column_name));
    
    // Add name column if missing
    const hasName = result.some(r => r.column_name === 'name');
    if (!hasName) {
      console.log('➕ Adding "name" column...');
      await prisma.$executeRaw`
        ALTER TABLE "TenantConfig" 
        ADD COLUMN "name" TEXT NOT NULL DEFAULT 'Default Configuration'
      `;
      console.log('✅ Added "name" column');
    } else {
      console.log('✓ "name" column already exists');
    }
    
    // Add settings column if missing
    const hasSettings = result.some(r => r.column_name === 'settings');
    if (!hasSettings) {
      console.log('➕ Adding "settings" column...');
      await prisma.$executeRaw`
        ALTER TABLE "TenantConfig" 
        ADD COLUMN "settings" TEXT
      `;
      console.log('✅ Added "settings" column');
    } else {
      console.log('✓ "settings" column already exists');
    }
    
    console.log('✅ Migration completed successfully');
  } catch (error) {
    console.error('❌ Error applying migration:', error);
    process.exit(1);
  } finally {
    await prisma.$disconnect();
  }
}

main();

