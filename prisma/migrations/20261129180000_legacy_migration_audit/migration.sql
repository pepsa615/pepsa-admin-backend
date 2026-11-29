CREATE TYPE "LegacyMigrationPlatform" AS ENUM ('CUSTOMER', 'VENDOR', 'RIDER');
CREATE TYPE "LegacyMigrationDisposition" AS ENUM ('READY', 'QUARANTINED', 'IMPORTED', 'MERGED', 'UNCHANGED', 'FAILED');

CREATE TABLE "legacy_migration_batches" (
  "id" TEXT NOT NULL,
  "platform" "LegacyMigrationPlatform" NOT NULL,
  "sourceFile" TEXT NOT NULL,
  "sourceSha256" TEXT NOT NULL,
  "totalRows" INTEGER NOT NULL,
  "importedRows" INTEGER NOT NULL DEFAULT 0,
  "mergedRows" INTEGER NOT NULL DEFAULT 0,
  "quarantinedRows" INTEGER NOT NULL DEFAULT 0,
  "failedRows" INTEGER NOT NULL DEFAULT 0,
  "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "completedAt" TIMESTAMP(3),
  CONSTRAINT "legacy_migration_batches_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "legacy_migration_records" (
  "id" TEXT NOT NULL,
  "batchId" TEXT NOT NULL,
  "sourceRow" INTEGER NOT NULL,
  "sourceId" TEXT NOT NULL,
  "rowFingerprint" TEXT NOT NULL,
  "disposition" "LegacyMigrationDisposition" NOT NULL,
  "reasons" JSONB,
  "destinationId" TEXT,
  "actionTaken" TEXT,
  "linkedVendorSourceId" TEXT,
  "linkedVendorDestinationId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "legacy_migration_records_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "legacy_migration_batches_platform_sourceSha256_key" ON "legacy_migration_batches"("platform", "sourceSha256");
CREATE INDEX "legacy_migration_batches_platform_startedAt_idx" ON "legacy_migration_batches"("platform", "startedAt");
CREATE UNIQUE INDEX "legacy_migration_records_batchId_sourceRow_key" ON "legacy_migration_records"("batchId", "sourceRow");
CREATE INDEX "legacy_migration_records_destinationId_idx" ON "legacy_migration_records"("destinationId");
CREATE INDEX "legacy_migration_records_disposition_idx" ON "legacy_migration_records"("disposition");
ALTER TABLE "legacy_migration_records" ADD CONSTRAINT "legacy_migration_records_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "legacy_migration_batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
