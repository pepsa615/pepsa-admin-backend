#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function parseCsv(source) {
  const rows = [];
  let row = [], cell = '', quoted = false;
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (quoted && char === '"' && source[i + 1] === '"') { cell += '"'; i += 1; }
    else if (char === '"') quoted = !quoted;
    else if (char === ',' && !quoted) { row.push(cell); cell = ''; }
    else if ((char === '\n' || char === '\r') && !quoted) {
      if (char === '\r' && source[i + 1] === '\n') i += 1;
      row.push(cell); cell = '';
      if (row.some((value) => value.length)) rows.push(row);
      row = [];
    } else cell += char;
  }
  if (cell.length || row.length) { row.push(cell); rows.push(row); }
  const [headers = [], ...values] = rows;
  const clean = headers.map((value) => value.replace(/^\uFEFF/, '').trim());
  return values.map((cells, index) => ({
    sourceRow: index + 2,
    values: Object.fromEntries(clean.map((header, column) => [header, (cells[column] ?? '').trim()])),
  }));
}

export function normalizePhone(value) {
  let digits = String(value ?? '').replace(/\D/g, '');
  if (digits.startsWith('234') && digits.length === 13) return `+${digits}`;
  if (digits.startsWith('0') && digits.length === 11) digits = digits.slice(1);
  if (digits.length === 10) return `+234${digits}`;
  return null;
}

export function normalizeEmail(value) {
  const email = String(value ?? '').trim().toLowerCase();
  return EMAIL.test(email) ? email : null;
}

function parseDate(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  if (/^[A-Za-z]+\s+\d{1,2},?\s+\d{4}$/.test(raw) || /^\d{1,2}\s+[A-Za-z]+\s+\d{4}$/.test(raw)) {
    const parsed = new Date(`${raw} UTC`);
    return Number.isNaN(parsed.valueOf()) ? null : parsed.toISOString().slice(0, 10);
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const parsed = new Date(`${raw}T00:00:00.000Z`);
    return Number.isNaN(parsed.valueOf()) ? null : parsed.toISOString().slice(0, 10);
  }
  const parts = raw.split(/[\/-]/).map(Number);
  if (parts.length !== 3 || parts.some(Number.isNaN)) return null;
  const [a, b, c] = parts;
  const year = c < 100 ? 1900 + c : c;
  const day = a > 12 ? a : b > 12 ? b : a;
  const month = a > 12 ? b : b > 12 ? a : b;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    ? date.toISOString().slice(0, 10) : null;
}

function digest(value) { return createHash('sha256').update(value).digest('hex'); }
function normalizedGender(value) {
  const gender = String(value ?? '').trim().toUpperCase();
  return ['MALE', 'FEMALE', 'OTHER'].includes(gender) ? gender : null;
}

export function project(kind, row) {
  const v = row.values;
  if (kind === 'customer') return {
    sourceRow: row.sourceRow,
    sourceId: String(row.sourceRow),
    email: normalizeEmail(v.email), phone: normalizePhone(v.phone), dob: parseDate(v.dob),
    gender: normalizedGender(v.gender), fullName: v.name.trim(), accountName: v.Account_Name.trim(),
  };
  if (kind === 'vendor') return {
    sourceRow: row.sourceRow, sourceId: v.ID || String(row.sourceRow),
    email: normalizeEmail(v['Business Email']), phone: normalizePhone(v['Personal Phone No'] || v['Business Phone']),
    businessName: v['Brand Name'].trim(), firstName: v['First Name'].trim(), lastName: v['Last Name'].trim(),
    dob: parseDate(v.DOB), gender: normalizedGender(v.Gender), address: v['Home Address'].trim(),
    state: v.State.trim(), city: v.City.trim(),
  };
  if (kind === 'rider') return {
    sourceRow: row.sourceRow, sourceId: v.id || String(row.sourceRow), dispatchId: Number(v.dispatch_id),
    email: normalizeEmail(v.Email), phone: normalizePhone(v.phone), firstName: v['First name'].trim(),
    lastName: v['Last name'].trim(), dob: parseDate(v['Date of birth']), gender: normalizedGender(v.Gender),
    address: v['Home address'].trim(), city: v.City.trim(), state: v.State.trim(),
    engagementType: v['Engagement type'].trim(), vehicleType: v['Vehicle type'].trim(),
    vehicleBrand: v['Vehicle brand'].trim(), plateNumber: v['Plate number'].trim(),
    revenueShare: v['revenue share'].trim(), nextOfKinName: v['Kin Name'].trim(),
    nextOfKinPhone: normalizePhone(v.Phone3), nextOfKinAddress: (v.Address ?? '').trim(),
  };
  throw new Error(`Unsupported dataset: ${kind}`);
}

export function validate(kind, records) {
  const emails = new Map(), phones = new Map();
  for (const record of records) {
    if (record.email) emails.set(record.email, [...(emails.get(record.email) ?? []), record.sourceRow]);
    if (record.phone) phones.set(record.phone, [...(phones.get(record.phone) ?? []), record.sourceRow]);
  }
  return records.map((record) => {
    const reasons = [];
    if (!record.phone) reasons.push('INVALID_OR_MISSING_PHONE');
    if (kind !== 'rider' && !record.email) reasons.push('INVALID_OR_MISSING_EMAIL');
    if (kind === 'customer' && !record.dob) reasons.push('INVALID_OR_MISSING_DOB');
    if (kind === 'customer' && !record.gender) reasons.push('INVALID_OR_MISSING_GENDER');
    if (kind === 'vendor' && (!record.firstName || !record.lastName || !record.businessName)) reasons.push('MISSING_REQUIRED_NAME');
    if (kind === 'rider' && (!record.firstName || !record.lastName)) reasons.push('MISSING_REQUIRED_NAME');
    if (record.email && (emails.get(record.email)?.length ?? 0) > 1 && kind !== 'rider') reasons.push('DUPLICATE_SOURCE_EMAIL');
    if (record.phone && (phones.get(record.phone)?.length ?? 0) > 1) reasons.push('DUPLICATE_SOURCE_PHONE');
    return { ...record, disposition: reasons.length ? 'QUARANTINED' : 'READY', reasons };
  });
}

export function redactedReport(kind, file, source, results) {
  const reasons = {};
  for (const result of results) for (const reason of result.reasons) reasons[reason] = (reasons[reason] ?? 0) + 1;
  return {
    dataset: kind, file: basename(file), sourceSha256: digest(source), total: results.length,
    ready: results.filter((row) => row.disposition === 'READY').length,
    quarantined: results.filter((row) => row.disposition === 'QUARANTINED').length,
    reasons,
    quarantinedRows: results.filter((row) => row.disposition === 'QUARANTINED').map((row) => ({ sourceRow: row.sourceRow, reasons: row.reasons })),
  };
}

export async function recordAuditBatch(kind, file, source, results) {
  const { PrismaClient } = await import('@prisma/client');
  const prisma = new PrismaClient();
  const platform = kind.toUpperCase();
  const sourceSha256 = digest(source);
  try {
    return await prisma.$transaction(async (tx) => {
      const batch = await tx.legacyMigrationBatch.upsert({
        where: { platform_sourceSha256: { platform, sourceSha256 } },
        update: {
          sourceFile: basename(file),
          totalRows: results.length,
          quarantinedRows: results.filter((row) => row.disposition === 'QUARANTINED').length,
        },
        create: {
          platform,
          sourceFile: basename(file),
          sourceSha256,
          totalRows: results.length,
          quarantinedRows: results.filter((row) => row.disposition === 'QUARANTINED').length,
        },
      });
      for (const row of results) {
        const rowFingerprint = digest(JSON.stringify(row));
        await tx.legacyMigrationRecord.upsert({
          where: { batchId_sourceRow: { batchId: batch.id, sourceRow: row.sourceRow } },
          update: {
            sourceId: row.sourceId,
            rowFingerprint,
            disposition: row.disposition,
            reasons: row.reasons,
            linkedVendorSourceId: kind === 'rider' && Number.isFinite(row.dispatchId) ? String(row.dispatchId) : null,
          },
          create: {
            batchId: batch.id,
            sourceRow: row.sourceRow,
            sourceId: row.sourceId,
            rowFingerprint,
            disposition: row.disposition,
            reasons: row.reasons,
            linkedVendorSourceId: kind === 'rider' && Number.isFinite(row.dispatchId) ? String(row.dispatchId) : null,
          },
        });
      }
      return { batchId: batch.id, recorded: results.length };
    });
  } finally {
    await prisma.$disconnect();
  }
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

export function classifyProduction(results, databaseRows) {
  const byEmail = new Map(), byPhone = new Map();
  for (const row of databaseRows) {
    const [id, rawEmail, rawPhone] = row.split('\t');
    const email = normalizeEmail(rawEmail);
    const phone = normalizePhone(rawPhone);
    if (email) byEmail.set(email, [...(byEmail.get(email) ?? []), id]);
    if (phone) byPhone.set(phone, [...(byPhone.get(phone) ?? []), id]);
  }
  const summary = { new: 0, merge: 0, ambiguous: 0, quarantined: 0 };
  const ambiguousRows = [];
  for (const record of results) {
    if (record.disposition === 'QUARANTINED') { summary.quarantined += 1; continue; }
    const matches = new Set([...(record.email ? byEmail.get(record.email) ?? [] : []), ...(record.phone ? byPhone.get(record.phone) ?? [] : [])]);
    if (matches.size === 0) summary.new += 1;
    else if (matches.size === 1) summary.merge += 1;
    else { summary.ambiguous += 1; ambiguousRows.push(record.sourceRow); }
  }
  return { ...summary, ambiguousRows };
}

async function main() {
  const [mode, kind, file] = process.argv.slice(2);
  if (!['validate', 'dry-run', 'production-dry-run', 'report', 'record'].includes(mode) || !['customer', 'vendor', 'rider'].includes(kind) || !file)
    throw new Error('Usage: legacy-migration.mjs <validate|dry-run|production-dry-run|report|record> <customer|vendor|rider> <csv>');
  const source = await readFile(file, 'utf8');
  const results = validate(kind, parseCsv(source).map((row) => project(kind, row)));
  const report = redactedReport(kind, file, source, results);
  if (mode === 'production-dry-run') report.production = classifyProduction(results, (await readStdin()).split('\n').filter(Boolean));
  if (mode === 'record') report.audit = await recordAuditBatch(kind, file, source, results);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (results.some((row) => row.disposition === 'QUARANTINED') || report.production?.ambiguous) process.exitCode = 2;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) main().catch((error) => { console.error(error.message); process.exitCode = 1; });
