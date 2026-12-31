import { Prisma } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import type { Database } from '../../core/database.js';
import type { AuditService } from '../audit/service.js';
import type { NotificationService } from '../notifications/service.js';
import { ApprovalService } from './service.js';

const prismaError = (code: string) =>
  new Prisma.PrismaClientKnownRequestError('test', { code, clientVersion: '6.19.3' });

const approvalIncludeRow = {
  id: 'approval-id',
  action: 'role.assign',
  riskLevel: 'HIGH',
  status: 'PENDING',
  reason: 'Need elevated access',
  payload: { roleId: 'role-a' },
  approvalsRequired: 1,
  expiresAt: new Date(Date.now() + 60_000),
  createdAt: new Date(),
  updatedAt: new Date(),
  resolvedAt: null,
  executedAt: null,
  platformId: null,
  requesterId: 'requester-id',
  requester: { id: 'requester-id', name: 'Requester', email: 'requester@pepsa.test' },
  platform: null,
  decisions: [],
};

describe('approval authorization', () => {
  it('binds an approval to its exact payload and claims it once', async () => {
    const approval = {
      id: 'approval-id',
      status: 'APPROVED',
      expiresAt: new Date(Date.now() + 60_000),
      requesterId: 'actor-id',
      action: 'role.assign',
      platformId: 'platform-id',
      executedAt: null,
      payload: { roleId: 'role-a', userId: 'user-a' },
    };
    const db = {
      approvalRequest: {
        findUnique: vi.fn().mockResolvedValue(approval),
        updateMany: vi.fn().mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 }),
      },
    } as unknown as Database;
    await expect(
      ApprovalService.assertApproved(db, {
        id: approval.id,
        requesterId: approval.requesterId,
        action: approval.action,
        platformId: approval.platformId,
        payload: { userId: 'user-a', roleId: 'role-a' },
      }),
    ).resolves.toMatchObject({ id: approval.id });
    await expect(
      ApprovalService.assertApproved(db, {
        id: approval.id,
        requesterId: approval.requesterId,
        action: approval.action,
        platformId: approval.platformId,
        payload: { roleId: 'role-a', userId: 'user-a' },
      }),
    ).rejects.toMatchObject({ code: 'APPROVAL_USED' });
    await expect(
      ApprovalService.assertApproved(db, {
        id: approval.id,
        requesterId: approval.requesterId,
        action: approval.action,
        platformId: approval.platformId,
        payload: { roleId: 'role-b', userId: 'user-a' },
      }),
    ).rejects.toMatchObject({ code: 'APPROVAL_INVALID' });
  });
});

describe('approval persistence errors', () => {
  it('maps missing governance tables to a deployable 503 on list', async () => {
    const db = {
      approvalRequest: {
        findMany: vi.fn().mockRejectedValue(prismaError('P2021')),
      },
    } as unknown as Database;
    const service = new ApprovalService(
      db,
      { record: vi.fn() } as unknown as AuditService,
      { create: vi.fn() } as unknown as NotificationService,
    );
    await expect(service.list({ actorId: 'actor-id', canReadAll: true })).rejects.toMatchObject({
      status: 503,
      code: 'GOVERNANCE_SCHEMA_UNAVAILABLE',
    });
  });

  it('rejects approval requests for unknown platforms before insert', async () => {
    const db = {
      platform: { findUnique: vi.fn().mockResolvedValue(null) },
      approvalRequest: { create: vi.fn() },
    } as unknown as Database;
    const service = new ApprovalService(
      db,
      { record: vi.fn() } as unknown as AuditService,
      { create: vi.fn() } as unknown as NotificationService,
    );
    await expect(
      service.request({
        requesterId: 'actor-id',
        platformId: 'missing-platform',
        action: 'role.assign',
        riskLevel: 'HIGH',
        reason: 'Need elevated access',
        payload: { roleId: 'role-a' },
        approvalsRequired: 1,
        expiresAt: new Date(Date.now() + 60_000),
        requestId: 'request-id',
      }),
    ).rejects.toMatchObject({ status: 422, code: 'INVALID_PLATFORM' });
    expect(db.approvalRequest.create).not.toHaveBeenCalled();
  });

  it('returns 201 semantics even when audit logging fails after create', async () => {
    const db = {
      approvalRequest: {
        create: vi.fn().mockResolvedValue(approvalIncludeRow),
      },
    } as unknown as Database;
    const audit = { record: vi.fn().mockRejectedValue(new Error('audit unavailable')) };
    const service = new ApprovalService(
      db,
      audit as unknown as AuditService,
      { create: vi.fn() } as unknown as NotificationService,
    );
    await expect(
      service.request({
        requesterId: 'requester-id',
        action: 'role.assign',
        riskLevel: 'HIGH',
        reason: 'Need elevated access',
        payload: { roleId: 'role-a' },
        approvalsRequired: 1,
        expiresAt: new Date(Date.now() + 60_000),
        requestId: 'request-id',
      }),
    ).resolves.toMatchObject({ id: 'approval-id' });
  });

  it('maps duplicate decisions to a conflict instead of an internal error', async () => {
    const current = {
      id: 'approval-id',
      status: 'PENDING',
      expiresAt: new Date(Date.now() + 60_000),
      requesterId: 'requester-id',
      platformId: null,
      action: 'role.assign',
      approvalsRequired: 1,
      decisions: [],
    };
    const db = {
      approvalRequest: {
        findUnique: vi.fn().mockResolvedValue(current),
        update: vi.fn(),
      },
      $transaction: vi.fn().mockRejectedValue(prismaError('P2002')),
    } as unknown as Database;
    const service = new ApprovalService(
      db,
      { record: vi.fn() } as unknown as AuditService,
      { create: vi.fn() } as unknown as NotificationService,
    );
    await expect(
      service.decide({
        approvalId: current.id,
        approverId: 'approver-id',
        decision: 'APPROVE',
        reason: 'Looks good to me',
        requestId: 'request-id',
      }),
    ).rejects.toMatchObject({ status: 409, code: 'APPROVAL_ALREADY_DECIDED' });
  });
});

describe('operation.execute approvalsRequired enforcement', () => {
  it('raises client-supplied approvalsRequired=1 to 2 server-side', async () => {
    const create = vi.fn(async ({ data }: any) => ({ ...approvalIncludeRow, ...data }));
    const db = {
      platform: { findUnique: vi.fn().mockResolvedValue({ id: 'platform-1' }) },
      approvalRequest: { create },
    } as unknown as Database;
    const service = new ApprovalService(
      db,
      { record: vi.fn().mockResolvedValue(undefined) } as unknown as AuditService,
      { create: vi.fn() } as unknown as NotificationService,
    );
    await service.request({
      requesterId: 'requester-id',
      platformId: 'platform-1',
      action: 'operation.execute',
      riskLevel: 'CRITICAL',
      reason: 'critical operation please',
      payload: { operation: 'x' },
      approvalsRequired: 1,
      expiresAt: new Date(Date.now() + 60_000),
      requestId: 'req-1',
    });
    expect(create.mock.calls[0]![0].data.approvalsRequired).toBe(2);
  });
});
