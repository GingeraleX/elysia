cconst { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();

async function addWeaviateStorageFields() {
  try {
    console.log('Adding Weaviate storage & configuration fields...');
    
    // Weaviate Storage Configuration
    await prisma.$executeRawUnsafe(
      'ALTER TABLE "TenantConfig" ADD COLUMN "weaviateStorageUrl" TEXT NOT NULL DEFAULT \'http://localhost:8080\';'
    ).catch(() => console.log('weaviateStorageUrl column may already exist'));
    
    await prisma.$executeRawUnsafe(
      'ALTER TABLE "TenantConfig" ADD COLUMN "weaviateStorageApiKey" TEXT;'
    ).catch(() => console.log('weaviateStorageApiKey column may already exist'));
    
    await prisma.$executeRawUnsafe(
      'ALTER TABLE "TenantConfig" ADD COLUMN "saveConfigs" BOOLEAN NOT NULL DEFAULT true;'
    ).catch(() => console.log('saveConfigs column may already exist'));
    
    await prisma.$executeRawUnsafe(
      'ALTER TABLE "TenantConfig" ADD COLUMN "saveConversations" BOOLEAN NOT NULL DEFAULT true;'
    ).catch(() => console.log('saveConversations column may already exist'));
    
    await prisma.$executeRawUnsafe(
      'ALTER TABLE "TenantConfig" ADD COLUMN "configCollectionId" TEXT;'
    ).catch(() => console.log('configCollectionId column may already exist'));
    
    await prisma.$executeRawUnsafe(
      'ALTER TABLE "TenantConfig" ADD COLUMN "conversationCollectionId" TEXT;'
    ).catch(() => console.log('conversationCollectionId column may already exist'));
    
    // Weaviate Cluster Fields
    await prisma.$executeRawUnsafe(
      'ALTER TABLE "TenantConfig" ADD COLUMN "weaviateTreeTimeout" INTEGER NOT NULL DEFAULT 0;'
    ).catch(() => console.log('weaviateTreeTimeout column may already exist'));
    
    await prisma.$executeRawUnsafe(
      'ALTER TABLE "TenantConfig" ADD COLUMN "weaviateClientTimeout" INTEGER NOT NULL DEFAULT 0;'
    ).catch(() => console.log('weaviateClientTimeout column may already exist'));
    
    await prisma.$executeRawUnsafe(
      'ALTER TABLE "TenantConfig" ADD COLUMN "weaviateGrpcPort" INTEGER NOT NULL DEFAULT 50051;'
    ).catch(() => console.log('weaviateGrpcPort column may already exist'));
    
    await prisma.$executeRawUnsafe(
      'ALTER TABLE "TenantConfig" ADD COLUMN "weaviateGrpcHost" TEXT NOT NULL DEFAULT \'localhost\';'
    ).catch(() => console.log('weaviateGrpcHost column may already exist'));
    
    console.log('✅ All Weaviate storage & configuration fields added successfully!');
    console.log('Configs and conversations will now be saved to Weaviate!');
  } catch (error) {
    console.error('Error:', error.message);
  } finally {
    await prisma.$disconnect();
  }
}

addWeaviateStorageFields();

