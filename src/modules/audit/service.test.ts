import { describe, expect, it, vi } from 'vitest';

// The generated Prisma client is not present in every checkout; mock the
// pieces AuditService uses at runtime.
vi.mock('@prisma/client', () => {
  class PrismaClientKnownRequestError extends Error {
    code: string;
    constructor(message: string, options: { code: string }) {
      super(message);
      this.code = options.code;
    }
  }
  return {
    Prisma: {
      PrismaClientKnownRequestError,
      TransactionIsolationLevel: { ReadCommitted: 'ReadCommitted', Serializable: 'Serializable' },
    },
  };
});
import { Prisma } from '@prisma/client';
import type { Database } from '../../core/database.js';
import { AuditService } from './service.js';

function makeDb(transaction: ReturnType<typeof vi.fn>) {
  return { $transaction: transaction } as unknown as Database;
}

function txStub() {
  return {
    $executeRaw: vi.fn().mockResolvedValue(1),
    auditEvent: {
      findFirst: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue({ id: 'event-1' }),
    },
    auditDelivery: { create: vi.fn().mockResolvedValue({ id: 'delivery-1' }) },
  };
}

describe('AuditService.record', () => {
  it('serialises on the advisory lock under ReadCommitted, not Serializable', async () => {
    // Regression 2026-12-28: parallel matching-board panels queued on the
    // advisory lock under Serializable and aborted with P2034, surfacing as
    // 500s that masked the real upstream error.
    const tx = txStub();
    const transaction = vi.fn(
      async (fn: (tx: unknown) => Promise<unknown>, _options?: unknown) => fn(tx),
    );
    const audit = new AuditService(makeDb(transaction));
    await expect(
      audit.record({ action: 'platform.processing-health', outcome: 'SUCCESS', requestId: 'r1' }),
    ).resolves.toMatchObject({ id: 'event-1' });
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    expect(transaction.mock.calls[0]?.[1]).toEqual({
      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
    });
  });

  it('retries P2034 write conflicts with backoff before succeeding', async () => {
    const tx = txStub();
    const conflict = new Prisma.PrismaClientKnownRequestError('write conflict', {
      code: 'P2034',
      clientVersion: 'test',
    });
    const transaction = vi
      .fn()
      .mockRejectedValueOnce(conflict)
      .mockRejectedValueOnce(conflict)
      .mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => fn(tx));
    const audit = new AuditService(makeDb(transaction));
    await expect(
      audit.record({ action: 'platform.partners-list', outcome: 'FAILURE', requestId: 'r2' }),
    ).resolves.toMatchObject({ id: 'event-1' });
    expect(transaction).toHaveBeenCalledTimes(3);
  });
});
