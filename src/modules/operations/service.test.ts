import { describe, expect, it, vi } from 'vitest';
import { OperationService } from './service.js';

function setup(approval?: Record<string, unknown>) {
  const executed: any[] = [];
  const audits: any[] = [];
  const db: any = {
    platform: {
      findUnique: vi.fn(async () => ({
        id: 'platform-1',
        key: 'vendor',
        adapterType: 'vendor',
        name: 'Vendor',
      })),
    },
    adminOperation: {
      findUnique: vi.fn(async () => null),
      create: vi.fn(async ({ data }: any) => ({ id: 'op-1', status: 'RUNNING', ...data })),
      update: vi.fn(async ({ data }: any) => ({ id: 'op-1', ...data })),
    },
    approvalRequest: {
      findUnique: vi.fn(async () => approval ?? null),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
  };
  const adapter = {
    capabilities: vi.fn(async () => ({
      operations: [
        {
          key: 'external-settlement-create',
          method: 'POST',
          permission: 'vendor.external-orders.manage',
          risk: 'critical',
        },
        {
          key: 'external-settlement-retry',
          method: 'POST',
          permission: 'vendor.external-orders.manage',
          risk: 'critical',
        },
        {
          key: 'vendor-suspend',
          method: 'POST',
          permission: 'vendor.businesses.status',
          risk: 'critical',
        },
      ],
    })),
    execute: vi.fn(async (req: any) => {
      executed.push(req);
      return { ok: true };
    }),
  };
  const service = new OperationService(
    db,
    { get: () => adapter } as never,
    { record: vi.fn(async (row: any) => audits.push(row)) } as never,
  );
  return { service, executed, audits, db };
}
const base = {
  platformKey: 'vendor',
  method: 'POST' as const,
  actorId: 'admin-1',
  requestId: 'req-1',
  reason: 'settle partner orders now',
  payload: { vendorId: 'v1', partnerId: 'gig', quantity: 1, fundingReference: 'F1' },
};

describe('OperationService super-admin settlement bypass', () => {
  it('super create/retry execute with no approval, bypass claim + audit, approvalId null', async () => {
    for (const operation of ['external-settlement-create', 'external-settlement-retry']) {
      const { service, executed, audits, db } = setup();
      const result = await service.execute({
        ...base,
        operation,
        idempotencyKey: `k-${operation}`,
        permissions: new Set(['admin.super']),
      });
      expect(result).toEqual({ ok: true });
      expect(executed[0].actor.dualControlBypass).toBe('admin.super');
      expect(executed[0].actor.approvalId).toBeUndefined();
      expect(executed[0].actor.mfaVerified).toBe(true);
      expect(db.adminOperation.create.mock.calls[0][0].data.approvalId).toBeNull();
      expect(audits.at(-1).metadata).toMatchObject({
        dualControlBypass: 'admin.super',
        bypassBasis: 'admin.super',
      });
    }
  });
  it('super other critical still 428 without approval', async () => {
    const { service } = setup();
    await expect(
      service.execute({
        ...base,
        operation: 'vendor-suspend',
        idempotencyKey: 'k2',
        permissions: new Set(['admin.super']),
      }),
    ).rejects.toMatchObject({ status: 428, code: 'APPROVAL_REQUIRED' });
  });
  it('non-super create no approval 428; with approved dual (2) executes', async () => {
    const perms = new Set(['vendor.external-orders.manage']);
    const a = setup();
    await expect(
      a.service.execute({
        ...base,
        operation: 'external-settlement-create',
        idempotencyKey: 'k3',
        permissions: perms,
      }),
    ).rejects.toMatchObject({ status: 428 });
    const approval = {
      id: 'appr-1',
      status: 'APPROVED',
      expiresAt: new Date(Date.now() + 60_000),
      requesterId: 'admin-1',
      action: 'operation.execute',
      platformId: 'platform-1',
      approvalsRequired: 2,
      payload: { operation: 'external-settlement-create', payload: base.payload },
    };
    const b = setup(approval);
    await expect(
      b.service.execute({
        ...base,
        operation: 'external-settlement-create',
        idempotencyKey: 'k4',
        permissions: perms,
        approvalId: 'appr-1',
      }),
    ).resolves.toEqual({ ok: true });
    expect(b.executed[0].actor.approvalId).toBe('appr-1');
    expect(b.executed[0].actor.dualControlBypass).toBeUndefined();
    // approvalsRequired=1 approval does not authorize operation.execute
    const c = setup({ ...approval, approvalsRequired: 1 });
    await expect(
      c.service.execute({
        ...base,
        operation: 'external-settlement-create',
        idempotencyKey: 'k5',
        permissions: perms,
        approvalId: 'appr-1',
      }),
    ).rejects.toMatchObject({ code: 'APPROVAL_INVALID' });
  });
});
