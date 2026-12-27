import { afterEach, describe, expect, it, vi } from 'vitest';
import { CustomerAdapter, customerRouteCatalogue } from './index.js';

const adapter = () =>
  new CustomerAdapter(
    'https://customer.example',
    1_000,
    'pepsa-customer-admin',
    'long-signing-secret',
  );

const actor = (permissions: string[]) => ({
  actorId: 'admin-1',
  platformId: 'platform-1',
  permissions,
  requestId: 'request-1',
});

describe('CustomerAdapter admin customer / payment-link contract', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('declares the five customer-create / order payment-link operations', () => {
    const byKey = new Map(customerRouteCatalogue.map((route) => [route.key, route]));
    expect(byKey.get('customer-create')).toMatchObject({
      method: 'POST',
      path: '/internal/admin/v1/customers',
      permission: 'customer.customers.manage',
      risk: 'high',
    });
    expect(byKey.get('customer-order-create')).toMatchObject({
      method: 'POST',
      path: '/internal/admin/v1/customers/{userId}/orders',
      permission: 'customer.customers.manage',
      risk: 'high',
    });
    expect(byKey.get('customer-order-payment-link-regenerate')).toMatchObject({
      method: 'POST',
      path: '/internal/admin/v1/orders/{orderId}/payment-link',
      permission: 'customer.customers.manage',
      risk: 'high',
    });
    expect(byKey.get('customer-order-payment-link-cancel')).toMatchObject({
      method: 'POST',
      path: '/internal/admin/v1/orders/{orderId}/payment-link/cancel',
      permission: 'customer.customers.manage',
      risk: 'high',
    });
    expect(byKey.get('customer-order-payment-link-get')).toMatchObject({
      method: 'GET',
      path: '/internal/admin/v1/orders/{orderId}/payment-link',
      permission: 'customer.customers.read',
      risk: 'high',
    });
  });

  it('substitutes userId, keeps reason + order in the body, and returns the payment link', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          data: {
            orderId: 'order-1',
            amount: '5400.00',
            currency: 'NGN',
            paymentUrl: 'https://pay.example/order-1',
            checkout: {
              accountNumber: '0123456789',
              bankName: '9PSB',
              accountName: 'Pepsa',
              expiresAt: '2026-12-28T00:00:00.000Z',
              status: 'PENDING',
            },
            orderStatus: 'QUOTED',
            paymentStatus: 'PENDING',
          },
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    const order = {
      deliveryType: 'interstate',
      pickup: { address: 'A' },
      delivery: { address: 'B' },
    };
    await expect(
      adapter().execute({
        operation: 'customer-order-create',
        method: 'POST',
        actor: actor(['customer.customers.manage']),
        payload: { userId: 'user 1', reason: 'Walk-in customer order', order },
      }),
    ).resolves.toMatchObject({ orderId: 'order-1', paymentUrl: 'https://pay.example/order-1' });
    expect(String(fetchMock.mock.calls[0]![0])).toBe(
      'https://customer.example/internal/admin/v1/customers/user%201/orders',
    );
    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    expect(JSON.parse(String(init.body))).toEqual({ reason: 'Walk-in customer order', order });
  });

  it('substitutes orderId from query on the payment-link read without leaking it as a query param', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ data: { orderId: 'order-1', paymentStatus: 'PENDING' } }), {
          status: 200,
        }),
      );
    vi.stubGlobal('fetch', fetchMock);
    await adapter().execute({
      operation: 'customer-order-payment-link-get',
      method: 'GET',
      actor: actor(['customer.customers.read']),
      query: new URLSearchParams({ orderId: 'order-1' }),
    });
    expect(String(fetchMock.mock.calls[0]![0])).toBe(
      'https://customer.example/internal/admin/v1/orders/order-1/payment-link',
    );
  });

  it('rejects manage operations without the manage permission before network access', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      Promise.resolve().then(() =>
        adapter().execute({
          operation: 'customer-create',
          method: 'POST',
          actor: actor(['customer.customers.read']),
          payload: {
            fullName: 'Ada',
            email: 'ada@example.com',
            phone: '08030000000',
            reason: 'Walk-in signup',
          },
        }),
      ),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
