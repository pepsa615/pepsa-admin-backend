import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  VendorAdapter,
  partnerValidatedVendorOperations,
  vendorRouteCatalogue,
  type ExternalPartnerLookup,
} from './index.js';
import { AppError } from '../../core/errors.js';

const adapter = (retries = 1) =>
  new VendorAdapter(
    'https://vendor.example',
    1_000,
    'pepsa-vendor-admin',
    'long-signing-secret',
    retries,
  );

const actor = {
  actorId: 'admin-1',
  platformId: 'platform-1',
  permissions: ['vendor.businesses.read'],
  requestId: 'request-1',
  environment: 'staging',
};

describe('VendorAdapter contract', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('keeps a complete explicit operation policy catalogue', () => {
    expect(vendorRouteCatalogue).toHaveLength(43);
    expect(vendorRouteCatalogue.find(({ key }) => key === 'vendor-suspend')).toMatchObject({
      method: 'POST',
      permission: 'vendor.businesses.status',
      risk: 'critical',
      retryable: false,
      requiresApproval: true,
    });
  });

  it('catalogues the external partner operations exactly', () => {
    const byKey = new Map(vendorRouteCatalogue.map((route) => [route.key, route]));
    expect(byKey.get('external-orders-generate')).toMatchObject({
      method: 'POST',
      permission: 'vendor.external-orders.manage',
      risk: 'high',
      requiresApproval: false,
    });
    for (const key of [
      'external-orders-list',
      'external-batches-list',
      'external-settlement-list',
      'vendor-dispatchers-list',
    ])
      expect(byKey.get(key)).toMatchObject({
        method: 'GET',
        permission: 'vendor.external-orders.read',
        risk: 'high',
        retryable: true,
      });
    for (const key of ['external-settlement-create', 'external-settlement-retry'])
      expect(byKey.get(key)).toMatchObject({
        method: 'POST',
        permission: 'vendor.external-orders.manage',
        risk: 'critical',
        requiresApproval: true,
        retryable: false,
      });
    expect(byKey.has('external-settlements-list')).toBe(false);
    expect([...partnerValidatedVendorOperations].sort()).toEqual([
      'external-orders-generate',
      'external-settlement-create',
    ]);
  });

  it('rejects a future external-order occurredAt before the vendor call', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const lookup: ExternalPartnerLookup = async () => ({
      partnerId: 'partner-gig',
      name: 'GIG',
      active: true,
      externalOrdersEnabled: true,
    });
    const withLookup = new VendorAdapter(
      'https://vendor.example',
      1_000,
      'pepsa-vendor-admin',
      'long-signing-secret',
      1,
      5,
      30_000,
      lookup,
    );
    const generateActor = {
      ...actor,
      permissions: ['vendor.external-orders.manage'],
    };
    await expect(
      withLookup.execute({
        operation: 'external-orders-generate',
        method: 'POST',
        actor: generateActor,
        payload: {
          partnerId: 'partner-gig',
          occurredAt: new Date(Date.now() + 86_400_000).toISOString(),
        },
      }),
    ).rejects.toMatchObject({ status: 422, code: 'EXTERNAL_ORDER_DATE_FUTURE' });
    expect(fetchMock).not.toHaveBeenCalled();
    // Past date passes through normalised to a UTC instant.
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ data: { id: 'batch-1' } }), { status: 200 }),
    );
    await withLookup.execute({
      operation: 'external-orders-generate',
      method: 'POST',
      actor: generateActor,
      payload: { partnerId: 'partner-gig', occurredAt: '2026-12-28T09:15:00+01:00' },
    });
    const sent = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as Record<
      string,
      unknown
    >;
    expect(sent.occurredAt).toBe('2026-12-28T08:15:00.000Z');
    expect(sent.partnerName).toBe('GIG');
  });

  it('rejects undeclared operations and method drift before network access', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      Promise.resolve().then(() =>
        adapter().execute({ operation: 'unknown', method: 'GET', actor }),
      ),
    ).rejects.toMatchObject({ code: 'OPERATION_NOT_SUPPORTED' });
    await expect(
      Promise.resolve().then(() =>
        adapter().execute({ operation: 'vendors-list', method: 'POST', actor }),
      ),
    ).rejects.toMatchObject({ code: 'OPERATION_METHOD_INVALID' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends signed, correlated and environment-scoped reads', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ data: { items: [] } }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      adapter().execute({ operation: 'vendors-list', method: 'GET', actor }),
    ).resolves.toEqual({ items: [] });
    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    const headers = init.headers as Record<string, string>;
    expect(headers['x-request-id']).toBe('request-1');
    const claims = JSON.parse(
      Buffer.from(headers.authorization!.split('.')[1]!, 'base64url').toString(),
    ) as Record<string, unknown>;
    expect(claims).toMatchObject({
      aud: 'pepsa-vendor-admin',
      platform: 'vendor',
      environment: 'staging',
      requestId: 'request-1',
    });
  });

  it('requires permission, MFA and approval for critical mutations', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      Promise.resolve().then(() =>
        adapter().execute({
          operation: 'vendor-suspend',
          method: 'POST',
          actor: { ...actor, permissions: ['vendor.businesses.status'] },
          idempotencyKey: 'idem-1',
        }),
      ),
    ).rejects.toMatchObject({ code: 'APPROVAL_REQUIRED' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('super bypass claim signs into JWT for settlement ops only, MFA still required', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ data: { ok: true } }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const lookup: ExternalPartnerLookup = async () => ({
      partnerId: 'gig',
      name: 'GIG',
      active: true,
      externalOrdersEnabled: true,
    });
    const withLookup = new VendorAdapter(
      'https://vendor.example',
      1_000,
      'pepsa-vendor-admin',
      'long-signing-secret',
      1,
      5,
      30_000,
      lookup,
    );
    await withLookup.execute({
      operation: 'external-settlement-create',
      method: 'POST',
      actor: {
        ...actor,
        permissions: ['vendor.external-orders.manage'],
        mfaVerified: true,
        dualControlBypass: 'admin.super',
      },
      idempotencyKey: 'idem-bypass',
      payload: { partnerId: 'gig', vendorId: 'v1', reason: 'settle now please' },
    });
    const headers = fetchMock.mock.calls[0]![1].headers;
    const claims = JSON.parse(
      Buffer.from(headers.authorization.split('.')[1]!, 'base64url').toString(),
    );
    expect(claims.dualControlBypass).toBe('admin.super');
    expect(claims.approvalId).toBeUndefined();
    // Bypass on non-allowlisted critical op and without MFA both rejected pre-network.
    fetchMock.mockClear();
    await expect(
      withLookup.execute({
        operation: 'vendor-suspend',
        method: 'POST',
        actor: {
          ...actor,
          permissions: ['vendor.businesses.status'],
          mfaVerified: true,
          dualControlBypass: 'admin.super',
        },
        idempotencyKey: 'idem-x',
        payload: { vendorId: 'v1', reason: 'suspend vendor now' },
      }),
    ).rejects.toMatchObject({ code: 'APPROVAL_REQUIRED' });
    await expect(
      withLookup.execute({
        operation: 'external-settlement-retry',
        method: 'POST',
        actor: {
          ...actor,
          permissions: ['vendor.external-orders.manage'],
          dualControlBypass: 'admin.super',
        },
        idempotencyKey: 'idem-y',
        payload: { settlementId: 's1', reason: 'retry settlement now' },
      }),
    ).rejects.toMatchObject({ code: 'APPROVAL_REQUIRED' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not retry mutations even when idempotent', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('unavailable', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      adapter(2).execute({
        operation: 'vendor-suspend',
        method: 'POST',
        actor: {
          ...actor,
          permissions: ['vendor.businesses.status'],
          mfaVerified: true,
          approvalId: 'approval-1',
        },
        idempotencyKey: 'idem-1',
        payload: { vendorId: 'vendor-1', reason: 'Confirmed risk response' },
      }),
    ).rejects.toMatchObject({ code: 'PLATFORM_UNAVAILABLE' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  describe('external partner validation', () => {
    const partner = {
      partnerId: 'partner-1',
      name: 'GIG Logistics',
      active: true,
      externalOrdersEnabled: true,
      defaultRateMinor: 10000,
      rateCurrency: 'NGN',
      settlementTerms: null,
    };
    const withLookup = (lookup?: ExternalPartnerLookup) =>
      new VendorAdapter(
        'https://vendor.example',
        1_000,
        'pepsa-vendor-admin',
        'long-signing-secret',
        1,
        5,
        30_000,
        lookup,
      );
    const generate = {
      operation: 'external-orders-generate',
      method: 'POST' as const,
      actor: { ...actor, permissions: ['vendor.external-orders.manage'] },
      idempotencyKey: 'idem-ext-1',
      payload: { partnerId: 'partner-1', partnerName: 'Forged Name', count: 100 },
    };

    it('passes the registry partnerName snapshot, ignoring the client name', async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValue(
          new Response(JSON.stringify({ data: { batchId: 'b1' } }), { status: 200 }),
        );
      vi.stubGlobal('fetch', fetchMock);
      const lookup = vi.fn(async () => partner);
      await expect(withLookup(lookup).execute(generate)).resolves.toEqual({ batchId: 'b1' });
      expect(lookup).toHaveBeenCalledWith(
        'partner-1',
        expect.objectContaining({ operation: 'external-orders-generate' }),
      );
      const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string);
      expect(body).toMatchObject({
        partnerId: 'partner-1',
        partnerName: 'GIG Logistics',
        count: 100,
      });
    });

    it('rejects inactive or not-enabled partners before any vendor call', async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      for (const record of [
        { ...partner, active: false },
        { ...partner, externalOrdersEnabled: false },
      ])
        await expect(withLookup(async () => record).execute(generate)).rejects.toMatchObject({
          code: 'EXTERNAL_PARTNER_NOT_ENABLED',
        });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('rejects unknown partners and missing partnerId', async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      await expect(
        withLookup(async () => {
          throw new AppError(404, 'NOT_FOUND', 'Partner not found');
        }).execute(generate),
      ).rejects.toMatchObject({ code: 'EXTERNAL_PARTNER_NOT_FOUND' });
      await expect(
        withLookup(async () => partner).execute({ ...generate, payload: { count: 1 } }),
      ).rejects.toMatchObject({ code: 'EXTERNAL_PARTNER_REQUIRED' });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('fails closed when partner validation is not configured', async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      await expect(withLookup(undefined).execute(generate)).rejects.toMatchObject({
        code: 'EXTERNAL_PARTNER_VALIDATION_UNAVAILABLE',
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('validates settlement-create but not settlement-retry', async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValue(new Response(JSON.stringify({ data: { ok: true } }), { status: 200 }));
      vi.stubGlobal('fetch', fetchMock);
      const settlementActor = {
        ...actor,
        permissions: ['vendor.external-orders.manage'],
        mfaVerified: true,
        approvalId: 'approval-1',
      };
      const lookup = vi.fn(async () => ({ ...partner, externalOrdersEnabled: false }));
      await expect(
        withLookup(lookup).execute({
          operation: 'external-settlement-create',
          method: 'POST',
          actor: settlementActor,
          idempotencyKey: 'idem-settle-1',
          payload: { partnerId: 'partner-1' },
        }),
      ).rejects.toMatchObject({ code: 'EXTERNAL_PARTNER_NOT_ENABLED' });
      // Retry resumes an existing settlement: no re-validation, even disabled.
      await expect(
        withLookup(lookup).execute({
          operation: 'external-settlement-retry',
          method: 'POST',
          actor: settlementActor,
          idempotencyKey: 'idem-settle-2',
          payload: { settlementId: 'settlement-1' },
        }),
      ).resolves.toEqual({ ok: true });
      expect(lookup).toHaveBeenCalledTimes(1);
    });
  });
});
