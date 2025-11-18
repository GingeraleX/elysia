const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();

async function addDefaultColumn() {
  try {
    console.log('Adding default column to TenantConfig...');
    
    const result = await prisma.$executeRawUnsafe(
      'ALTER TABLE "TenantConfig" ADD COLUMN "default" BOOLEAN NOT NULL DEFAULT false;'
    );
    
    console.log('✅ Column added successfully!');
    console.log('The default field feature is now fully active!');
  } catch (error) {
    if (error.code === 'P3006') {
      console.log('ℹ️ Column already exists - that\'s fine!');
    } else {
      console.error('Error:', error.message);
    }
  } finally {
    await prisma.$disconnect();
  }
}

addDefaultColumn();

