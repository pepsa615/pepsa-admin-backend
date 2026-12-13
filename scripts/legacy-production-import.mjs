#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import dotenv from 'dotenv';
import { PrismaClient } from '@prisma/client';
import { parseCsv, project, validate } from './legacy-migration.mjs';

const q = (value) => value == null ? 'NULL' : `'${String(value).replaceAll("'", "''")}'`;
const dbUrl = (envFile) => {
  const parsed = dotenv.parse(requireFile(envFile));
  const url = new URL(parsed.DATABASE_URL);
  url.searchParams.delete('schema');
  return url.toString();
};
const requireFile = (file) => execFileSync('cat', [file], { encoding: 'utf8' });
const sql = (url, statement) => execFileSync('psql', [url, '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1'], {
  input: statement,
  encoding: 'utf8',
  maxBuffer: 1024 * 1024,
}).trim();
const lockedSecret = () => `legacy-activation-required-${randomBytes(32).toString('hex')}`;

async function source(kind, file) {
  const raw = await readFile(file, 'utf8');
  return validate(kind, parseCsv(raw).map((row) => project(kind, row)));
}

async function auditBatch(prisma, kind, file) {
  const batch = await prisma.legacyMigrationBatch.findFirst({
    where: { platform: kind.toUpperCase(), sourceFile: basename(file) },
    orderBy: { startedAt: 'desc' },
  });
  if (!batch) throw new Error(`Audit batch missing for ${kind}`);
  return batch;
}

async function mark(prisma, batchId, row, disposition, destinationId, actionTaken, linkedVendorDestinationId = null) {
  await prisma.legacyMigrationRecord.update({
    where: { batchId_sourceRow: { batchId, sourceRow: row.sourceRow } },
    data: { disposition, destinationId, actionTaken, linkedVendorDestinationId },
  });
}

async function importCustomers(prisma, url, file) {
  const rows = await source('customer', file);
  const batch = await auditBatch(prisma, 'customer', file);
  let imported = 0;
  for (const row of rows.filter((item) => item.disposition === 'READY')) {
    try {
      const result = sql(url, `
        INSERT INTO "users" ("id","fullName","email","dob","gender","phone","password","emailVerified","phoneVerified","onboardingStatus","kycStatus","isActive","createdAt","updatedAt")
        VALUES (gen_random_uuid(),${q(row.fullName)},${q(row.email)},${q(row.dob)}::date,${q(row.gender)}::"Gender",${q(row.phone)},${q(lockedSecret())},true,false,'PROFILE_PENDING'::"OnboardingStatus",'PENDING'::"KycStatus",true,now(),now())
        ON CONFLICT ("email") DO UPDATE SET
          "fullName"=EXCLUDED."fullName", "dob"=EXCLUDED."dob", "gender"=EXCLUDED."gender", "phone"=EXCLUDED."phone",
          "password"=EXCLUDED."password", "transactionPin"=NULL, "phoneVerified"=false,
          "onboardingStatus"='PROFILE_PENDING'::"OnboardingStatus", "kycStatus"='PENDING'::"KycStatus", "updatedAt"=now()
        RETURNING "id";`);
      await mark(prisma, batch.id, row, 'IMPORTED', result, 'UPSERTED_ACCOUNT_REQUIRES_ACTIVATION');
      imported += 1;
    } catch (error) {
      await mark(prisma, batch.id, row, 'FAILED', null, 'IMPORT_FAILED');
      throw new Error(`Customer source row ${row.sourceRow} failed: ${error.message}`);
    }
  }
  await prisma.legacyMigrationBatch.update({ where: { id: batch.id }, data: { importedRows: imported, completedAt: new Date() } });
  return { imported, quarantined: rows.length - imported };
}

async function importVendors(prisma, url, file) {
  const rows = await source('vendor', file);
  const batch = await auditBatch(prisma, 'vendor', file);
  const mapping = new Map();
  let imported = 0;
  for (const row of rows.filter((item) => item.disposition === 'READY')) {
    try {
      const result = sql(url, `
        WITH vendor_row AS (
          INSERT INTO "vendors" ("id","type","status","businessName","email","phone","publicSlug","paymentProvisioning","createdAt","updatedAt")
          VALUES (gen_random_uuid(),'INDIVIDUAL'::"VendorType",'IN_PROGRESS'::"VendorStatus",${q(row.businessName)},${q(row.email)},${q(row.phone)},gen_random_uuid()::text,'PENDING'::"PaymentProvisioningStatus",now(),now())
          ON CONFLICT ("email") DO UPDATE SET "businessName"=EXCLUDED."businessName", "phone"=EXCLUDED."phone", "status"='IN_PROGRESS'::"VendorStatus", "updatedAt"=now()
          RETURNING "id"
        ), user_row AS (
          INSERT INTO "users" ("id","tenantId","email","normalizedEmail","firstName","lastName","phone","passwordHash","status","tokenVersion","createdAt","updatedAt")
          SELECT gen_random_uuid(),"id",${q(row.email)},${q(row.email)},${q(row.firstName)},${q(row.lastName)},${q(row.phone)},${q(lockedSecret())},'ACTIVE'::"UserStatus",1,now(),now() FROM vendor_row
          ON CONFLICT ("normalizedEmail") DO UPDATE SET "firstName"=EXCLUDED."firstName", "lastName"=EXCLUDED."lastName", "phone"=EXCLUDED."phone", "passwordHash"=EXCLUDED."passwordHash", "status"='ACTIVE'::"UserStatus", "tokenVersion"="users"."tokenVersion"+1, "updatedAt"=now()
          RETURNING "id","tenantId"
        ), role_row AS (
          INSERT INTO "roles" ("id","tenantId","name","permissions","isOwner","createdAt","updatedAt")
          SELECT gen_random_uuid(),"tenantId",'Owner',ARRAY['*']::text[],true,now(),now() FROM user_row
          ON CONFLICT ("tenantId","name") DO UPDATE SET "permissions"=ARRAY['*']::text[], "isOwner"=true, "updatedAt"=now()
          RETURNING "id","tenantId"
        ), assignment AS (
          INSERT INTO "user_roles" ("userId","roleId","assignedAt") SELECT u."id",r."id",now() FROM user_row u JOIN role_row r ON r."tenantId"=u."tenantId"
          ON CONFLICT ("userId","roleId") DO NOTHING
        ), application AS (
          INSERT INTO "onboarding_applications" ("id","tenantId","createdById","version","status","personalData","createdAt","updatedAt")
          SELECT gen_random_uuid(),"tenantId","id",1,'DRAFT'::"ApplicationStatus",jsonb_build_object(
            'firstName',${q(row.firstName)},'lastName',${q(row.lastName)},'phone',${q(row.phone)},
            'dateOfBirth',${q(row.dob)},'gender',${q(row.gender)},'homeAddress',${q(row.address)},
            'state',${q(row.state)},'city',${q(row.city)}
          ),now(),now() FROM user_row
          ON CONFLICT ("tenantId","version") DO UPDATE SET "personalData"=COALESCE("onboarding_applications"."personalData",EXCLUDED."personalData"),"updatedAt"=now()
        ) SELECT "tenantId","id" FROM user_row;`);
      const [vendorId, userId] = result.split('|');
      mapping.set(String(row.sourceId), { vendorId, name: row.businessName });
      await mark(prisma, batch.id, row, 'IMPORTED', vendorId, `OWNER:${userId};REQUIRES_ACTIVATION`);
      imported += 1;
    } catch (error) {
      await mark(prisma, batch.id, row, 'FAILED', null, 'IMPORT_FAILED');
      throw new Error(`Vendor source row ${row.sourceRow} failed: ${error.message}`);
    }
  }
  await prisma.legacyMigrationBatch.update({ where: { id: batch.id }, data: { importedRows: imported, completedAt: new Date() } });
  return { imported, quarantined: rows.length - imported, mapping };
}

const vehicle = (value) => {
  const normalized = String(value).toUpperCase();
  if (normalized.includes('TRICYCLE')) return 'TRICYCLE';
  if (normalized.includes('CAR')) return 'CAR';
  if (normalized.includes('VAN')) return 'VAN';
  if (normalized.includes('TRUCK')) return 'TRUCK';
  return 'MOTORCYCLE';
};

async function importRiders(prisma, url, file, vendorMapping) {
  const rows = await source('rider', file);
  const batch = await auditBatch(prisma, 'rider', file);
  const emailCounts = new Map();
  for (const row of rows) if (row.email) emailCounts.set(row.email, (emailCounts.get(row.email) ?? 0) + 1);
  let imported = 0, linked = 0;
  for (const row of rows.filter((item) => item.disposition === 'READY')) {
    const vendor = vendorMapping.get(String(row.dispatchId));
    const safeEmail = row.email && emailCounts.get(row.email) === 1 ? row.email : null;
    try {
      const riderId = sql(url, `
        ${vendor ? `WITH vendor_row AS (
          INSERT INTO "vendors" ("id","dispatch_id","vendor_id","name","available","created_at","updated_at")
          VALUES (gen_random_uuid(),${Number(row.dispatchId)},${q(vendor.vendorId)},${q(vendor.name)},true,now(),now())
          ON CONFLICT ("vendor_id") DO UPDATE SET "name"=EXCLUDED."name", "available"=true, "updated_at"=now()
          RETURNING "id","dispatch_id"
        )` : ''}
        INSERT INTO "users" ("id","dispatch_id","name","fname","lname","account_no","email","password","default_password","dob","gender","phone","home_address","city","state","postal_code","nok_name","nok_phone","nok_address","vehicle_model","plate_no","v_status","status","admin","pin_status","selfie_status","activity","vehicle_type","vendor_id","provisioning_status","created_at","updated_at")
        ${vendor ? `SELECT gen_random_uuid(),v."dispatch_id",${q(`${row.firstName} ${row.lastName}`)},${q(row.firstName)},${q(row.lastName)},${q(`RDR-LEGACY-${row.sourceId}`)},${q(safeEmail)},NULL,true,${q(row.dob)},${q(row.gender)},${q(row.phone)},${q(row.address)},${q(row.city)},${q(row.state)},'000000',${q(row.nextOfKinName)},${q(row.nextOfKinPhone)},${q(row.nextOfKinAddress)},${q(row.vehicleBrand)},${q(row.plateNumber)},'0'::"Flag",'uncompleted'::"UserStatus",'pending'::"AdminStatus",'0'::"Flag",'0'::"Flag",'offline'::"Activity",${q(vehicle(row.vehicleType))}::"VehicleType",v."id",'PENDING_ACTIVATION'::"RiderProvisioningStatus",now(),now() FROM vendor_row v` : `VALUES (gen_random_uuid(),${Number(row.dispatchId)},${q(`${row.firstName} ${row.lastName}`)},${q(row.firstName)},${q(row.lastName)},${q(`RDR-LEGACY-${row.sourceId}`)},${q(safeEmail)},NULL,true,${q(row.dob)},${q(row.gender)},${q(row.phone)},${q(row.address)},${q(row.city)},${q(row.state)},'000000',${q(row.nextOfKinName)},${q(row.nextOfKinPhone)},${q(row.nextOfKinAddress)},${q(row.vehicleBrand)},${q(row.plateNumber)},'0'::"Flag",'uncompleted'::"UserStatus",'pending'::"AdminStatus",'0'::"Flag",'0'::"Flag",'offline'::"Activity",${q(vehicle(row.vehicleType))}::"VehicleType",NULL,'PENDING_ACTIVATION'::"RiderProvisioningStatus",now(),now())`}
        ON CONFLICT ("phone") DO UPDATE SET "name"=EXCLUDED."name", "fname"=EXCLUDED."fname", "lname"=EXCLUDED."lname", "email"=EXCLUDED."email", "password"=NULL, "default_password"=true, "dob"=EXCLUDED."dob", "gender"=EXCLUDED."gender", "home_address"=EXCLUDED."home_address", "city"=EXCLUDED."city", "state"=EXCLUDED."state", "nok_name"=EXCLUDED."nok_name", "nok_phone"=EXCLUDED."nok_phone", "nok_address"=EXCLUDED."nok_address", "vehicle_model"=EXCLUDED."vehicle_model", "plate_no"=EXCLUDED."plate_no", "status"='uncompleted'::"UserStatus", "admin"='pending'::"AdminStatus", "access_pin"=NULL, "pin_status"='0'::"Flag", "selfie_status"='0'::"Flag", "activity"='offline'::"Activity", "vehicle_type"=EXCLUDED."vehicle_type", "vendor_id"=EXCLUDED."vendor_id", "provisioning_status"='PENDING_ACTIVATION'::"RiderProvisioningStatus", "updated_at"=now()
        RETURNING "id";`);
      await mark(prisma, batch.id, row, 'IMPORTED', riderId, vendor ? 'UPSERTED_AND_LINKED_REQUIRES_ACTIVATION' : 'UPSERTED_UNLINKED_MISSING_VENDOR_REQUIRES_ACTIVATION', vendor?.vendorId ?? null);
      imported += 1;
      if (vendor) linked += 1;
    } catch (error) {
      await mark(prisma, batch.id, row, 'FAILED', null, 'IMPORT_FAILED');
      throw new Error(`Rider source row ${row.sourceRow} failed: ${error.message}`);
    }
  }
  await prisma.legacyMigrationBatch.update({ where: { id: batch.id }, data: { importedRows: imported, completedAt: new Date() } });
  return { imported, linked, unlinked: imported - linked, quarantined: rows.length - imported };
}

async function main() {
  const [customerFile, vendorFile, riderFile] = process.argv.slice(2);
  if (!customerFile || !vendorFile || !riderFile) throw new Error('Expected customer, vendor, and rider CSV paths');
  for (const key of ['CUSTOMER_ENV_FILE', 'VENDOR_ENV_FILE', 'RIDER_ENV_FILE']) if (!process.env[key]) throw new Error(`${key} is required`);
  const prisma = new PrismaClient();
  try {
    const customer = await importCustomers(prisma, dbUrl(process.env.CUSTOMER_ENV_FILE), customerFile);
    const vendor = await importVendors(prisma, dbUrl(process.env.VENDOR_ENV_FILE), vendorFile);
    const rider = await importRiders(prisma, dbUrl(process.env.RIDER_ENV_FILE), riderFile, vendor.mapping);
    process.stdout.write(`${JSON.stringify({ customer, vendor: { imported: vendor.imported, quarantined: vendor.quarantined }, rider }, null, 2)}\n`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
