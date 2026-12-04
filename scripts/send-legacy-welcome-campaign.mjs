#!/usr/bin/env node
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import dotenv from 'dotenv';
import nodemailer from 'nodemailer';
import { PrismaClient } from '@prisma/client';

const required = (name) => {
  if (!process.env[name]) throw new Error(`${name} is required`);
  return process.env[name];
};
const envFile = async (name) => dotenv.parse(await readFile(required(name), 'utf8'));
const databaseUrl = (env) => {
  const url = new URL(env.DATABASE_URL);
  url.searchParams.delete('schema');
  return url.toString();
};
const quote = (value) => `'${String(value).replaceAll("'", "''")}'`;
const query = (url, sql) => execFileSync('psql', [url, '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1'], { input: sql, encoding: 'utf8' }).trim();
const row = (url, sql) => {
  const result = query(url, `SELECT row_to_json(x) FROM (${sql}) x;`);
  return result ? JSON.parse(result) : null;
};
const mask = (value) => value ? `***${String(value).replace(/\D/g, '').slice(-4)}` : null;
const html = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);

const prisma = new PrismaClient();
const reportPath = process.env.CAMPAIGN_REPORT_FILE ?? 'legacy-welcome-campaign-report.json';
const retryReportPath = process.env.CAMPAIGN_RETRY_REPORT_FILE;
const selectedPlatforms = new Set((process.env.CAMPAIGN_PLATFORMS || 'CUSTOMER,VENDOR,RIDER').split(',').map((value) => value.trim().toUpperCase()).filter(Boolean));
const report = { startedAt: new Date().toISOString(), retryOf: retryReportPath || null, eligible: {}, sent: { customerEmail: 0, vendorEmail: 0, riderEmail: 0, riderSms: 0 }, failed: [], skipped: [] };
const persistReport = async () => writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function main() {
  const [customerEnv, vendorEnv, riderEnv] = await Promise.all([
    envFile('CUSTOMER_ENV_FILE'), envFile('VENDOR_ENV_FILE'), envFile('RIDER_ENV_FILE'),
  ]);
  const urls = { customer: databaseUrl(customerEnv), vendor: databaseUrl(vendorEnv), rider: databaseUrl(riderEnv) };
  const retryIds = retryReportPath
    ? new Set(JSON.parse(await readFile(retryReportPath, 'utf8')).failed.map((failure) => `${failure.platform}:${failure.id}`))
    : null;
  const transporter = nodemailer.createTransport({
    host: customerEnv.SMTP_HOST,
    port: Number(customerEnv.SMTP_PORT || 587),
    secure: customerEnv.SMTP_SECURE === 'true',
    auth: { user: customerEnv.SMTP_USER, pass: customerEnv.SMTP_PASS },
  });
  await transporter.verify();
  if (!customerEnv.TERMII_API_KEY || !customerEnv.TERMII_BASE_URL) throw new Error('Termii production configuration is incomplete');

  const batches = await prisma.legacyMigrationBatch.findMany({
    orderBy: { startedAt: 'desc' },
    distinct: ['platform'],
    include: { records: { where: { disposition: 'IMPORTED', destinationId: { not: null } } } },
  });
  for (const batch of batches) report.eligible[batch.platform] = batch.records.length;

  const sendEmail = async (to, subject, name, paragraphs, link, label) => {
    await transporter.sendMail({
      from: customerEnv.MAIL_FROM || 'Pepsa <support@pepsa.co>', to, subject,
      text: `Hello ${name},\n\n${paragraphs.join('\n\n')}\n\n${label}: ${link}\n\nNeed help? +234 813 347 7683 | support@pepsa.co\n\nPepsa Team`,
      html: `<p>Hello <strong>${html(name)}</strong>,</p>${paragraphs.map((p) => `<p>${html(p)}</p>`).join('')}<p><a href="${html(link)}">${html(label)}</a></p><p>Need help? +234 813 347 7683 · support@pepsa.co</p><p><strong>Pepsa Team</strong></p>`,
    });
  };

  for (const batch of batches) for (const record of batch.records) {
    if (!selectedPlatforms.has(batch.platform)) continue;
    if (retryIds && !retryIds.has(`${batch.platform}:${record.destinationId}`)) continue;
    try {
      if (batch.platform === 'CUSTOMER') {
        const user = row(urls.customer, `SELECT "fullName" AS name,email,"isActive" AS active FROM users WHERE id=${quote(record.destinationId)}`);
        if (!user?.email || !user.active) { report.skipped.push({ platform: 'CUSTOMER', id: record.destinationId, reason: 'ineligible' }); continue; }
        await sendEmail(user.email, 'Your Pepsa Account Is Back', user.name, [
          'Thank you for being a valued Pepsa customer. We have upgraded Pepsa to make managing deliveries easier and smoother.',
          'Use the secure password setup page to activate your migrated account. You can then register your business, create delivery links, book deliveries, and track orders.',
        ], 'https://customer.pepsa.co/forgot-password', 'Set your password');
        report.sent.customerEmail += 1;
        await sleep(Number(process.env.EMAIL_SEND_DELAY_MS || 1500));
      } else if (batch.platform === 'VENDOR') {
        const user = row(urls.vendor, `SELECT u."firstName"||' '||u."lastName" AS name,u.email FROM users u WHERE u."tenantId"=${quote(record.destinationId)} ORDER BY u."createdAt" LIMIT 1`);
        if (!user?.email) { report.skipped.push({ platform: 'VENDOR', id: record.destinationId, reason: 'missing_email' }); continue; }
        await sendEmail(user.email, 'Welcome Back to the Upgraded Pepsa Logistic Platform', user.name, [
          'Welcome back to the upgraded Pepsa Logistic Platform. Your existing account has been moved and is ready for activation.',
          'Set your password, log in, upload your updated documents, and complete and activate your Riders or Drivers. You can then manage deliveries and use your Pepsa Delivery Link.',
        ], 'https://vendor.pepsa.co/forgot-password', 'Complete your setup');
        report.sent.vendorEmail += 1;
      } else if (batch.platform === 'RIDER') {
        const rider = row(urls.rider, `SELECT name,email,phone,status FROM users WHERE id=${quote(record.destinationId)}`);
        if (!rider?.phone) { report.skipped.push({ platform: 'RIDER', id: record.destinationId, reason: 'missing_phone' }); continue; }
        const token = randomBytes(32).toString('base64url');
        const tokenHash = createHash('sha256').update(token).digest('hex');
        query(urls.rider, `BEGIN; UPDATE rider_activations SET used_at=now() WHERE rider_id=${quote(record.destinationId)} AND used_at IS NULL; INSERT INTO rider_activations (id,rider_id,token_hash,expires_at,created_at) VALUES (gen_random_uuid(),${quote(record.destinationId)},${quote(tokenHash)},now()+interval '72 hours',now()); COMMIT;`);
        const activationUrl = `${riderEnv.RIDER_ACTIVATION_BASE_URL || 'https://rider.pepsa.co/activate'}?token=${encodeURIComponent(token)}`;
        if (rider.email) {
          await sendEmail(rider.email, 'Welcome Back to the Upgraded Pepsa Dispatch App', rider.name, [
            'Welcome back to the upgraded Pepsa Dispatch App. Set your password, update or download the app, and complete your account setup.',
            'After activation, log in with your registered phone number and start receiving delivery requests within your city.',
          ], activationUrl, 'Activate your dispatcher account');
          report.sent.riderEmail += 1;
        }
        const response = await fetch(`${customerEnv.TERMII_BASE_URL.replace(/\/$/, '')}/api/sms/send`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(Number(customerEnv.TERMII_TIMEOUT_MS || 10000)),
          body: JSON.stringify({ to: rider.phone.replace(/\D/g, '').replace(/^0/, '234'), from: customerEnv.TERMII_SENDER_ID || 'Pepsa', sms: `Welcome back to the upgraded Pepsa Dispatch App. Activate your account: ${activationUrl} Then update/download the app and log in. Help: 09010874454.`, type: 'plain', api_key: customerEnv.TERMII_API_KEY, channel: customerEnv.TERMII_CHANNEL || 'generic' }),
        });
        if (!response.ok) throw new Error(`Termii rejected rider ${mask(rider.phone)} (${response.status})`);
        await response.body?.cancel(); report.sent.riderSms += 1;
      }
    } catch (error) {
      report.failed.push({ platform: batch.platform, id: record.destinationId, error: String(error?.message ?? error).replace(/[\w.+-]+@[\w.-]+/g, '[redacted-email]') });
    } finally {
      await persistReport();
    }
  }
  report.completedAt = new Date().toISOString();
  await persistReport();
  console.log(JSON.stringify({ eligible: report.eligible, sent: report.sent, failed: report.failed.length, skipped: report.skipped.length }));
}

main().finally(() => prisma.$disconnect()).catch((error) => { console.error(error.message); process.exitCode = 1; });
