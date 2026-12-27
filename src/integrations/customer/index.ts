import { randomUUID } from 'node:crypto';
import type { PlatformAdapter, PlatformCapabilities, PlatformHealth, PlatformOperationRequest } from '../adapter.js';
import { signActorContext } from '../../core/crypto.js';
import { AppError } from '../../core/errors.js';

const routes = [
  { key: 'customers-list', method: 'GET', path: '/internal/admin/v1/customers', permission: 'customer.customers.read', risk: 'medium' },
  { key: 'customer-detail', method: 'GET', path: '/internal/admin/v1/customers/{userId}', permission: 'customer.customers.read', risk: 'high' },
  { key: 'customer-status', method: 'POST', path: '/internal/admin/v1/customers/{userId}/status', permission: 'customer.customers.manage', risk: 'critical' },
  { key: 'customer-wallet-provision', method: 'POST', path: '/internal/admin/v1/customers/{userId}/wallet/provision', permission: 'customer.customers.manage', risk: 'critical' },
  { key: 'customer-create', method: 'POST', path: '/internal/admin/v1/customers', permission: 'customer.customers.manage', risk: 'high' },
  { key: 'customer-order-create', method: 'POST', path: '/internal/admin/v1/customers/{userId}/orders', permission: 'customer.customers.manage', risk: 'high' },
  { key: 'customer-order-payment-link-regenerate', method: 'POST', path: '/internal/admin/v1/orders/{orderId}/payment-link', permission: 'customer.customers.manage', risk: 'high' },
  { key: 'customer-order-payment-link-cancel', method: 'POST', path: '/internal/admin/v1/orders/{orderId}/payment-link/cancel', permission: 'customer.customers.manage', risk: 'high' },
  { key: 'customer-order-payment-link-get', method: 'GET', path: '/internal/admin/v1/orders/{orderId}/payment-link', permission: 'customer.customers.read', risk: 'high' },
  { key: 'referral-program-get', method: 'GET', path: '/internal/admin/v1/referral/program', permission: 'customer.referral.read', risk: 'medium' },
  { key: 'referral-program-update', method: 'POST', path: '/internal/admin/v1/referral/program', permission: 'customer.referral.manage', risk: 'high' },
  { key: 'referral-campaigns-list', method: 'GET', path: '/internal/admin/v1/referral/campaigns', permission: 'customer.referral.read', risk: 'medium' },
  { key: 'referral-campaign-create', method: 'POST', path: '/internal/admin/v1/referral/campaigns', permission: 'customer.referral.manage', risk: 'high' },
  { key: 'referral-campaign-update', method: 'POST', path: '/internal/admin/v1/referral/campaigns/{campaignId}', permission: 'customer.referral.manage', risk: 'high' },
  { key: 'referral-stats', method: 'GET', path: '/internal/admin/v1/referral/stats', permission: 'customer.referral.read', risk: 'medium' },
] as const;

export const customerRouteCatalogue = routes;

export class CustomerAdapter implements PlatformAdapter {
  readonly key = 'customer';
  readonly displayName = 'Customer';
  constructor(
    private readonly baseUrl: string,
    private readonly timeoutMs: number,
    private readonly audience: string,
    private readonly secret: string,
  ) {}

  async checkHealth(_platformId: string): Promise<PlatformHealth> {
    const checkedAt = new Date().toISOString();
    try {
      const response = await fetch(new URL('/internal/admin/v1/health', this.baseUrl), {
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      return { status: response.ok ? 'available' : 'degraded', checkedAt };
    } catch {
      return { status: 'unavailable', checkedAt };
    }
  }

  async capabilities(_platformId: string): Promise<PlatformCapabilities> {
    return {
      version: '1.0.0',
      operations: routes.map(({ key, method, permission, risk }) => ({ key, method, permission, risk })),
    };
  }

  async execute<T>(operation: PlatformOperationRequest): Promise<T> {
    const route = routes.find((item) => item.key === operation.operation);
    if (!route) throw new AppError(404, 'OPERATION_NOT_SUPPORTED', 'Customer operation is not supported');
    if (route.method !== operation.method)
      throw new AppError(405, 'OPERATION_METHOD_INVALID', 'Customer operation method is invalid');
    if (!operation.actor.permissions.includes(route.permission))
      throw new AppError(403, 'PERMISSION_DENIED', `${route.permission} permission required`);
    if (route.risk === 'critical' && (!operation.actor.mfaVerified || !operation.actor.approvalId))
      throw new AppError(403, 'APPROVAL_REQUIRED', 'Recent MFA and approved dual control are required');

    let path: string = route.path;
    const payload = operation.payload ? { ...operation.payload } : undefined;
    for (const key of ['userId', 'campaignId', 'orderId'] as const) {
      const fromPayload = payload?.[key];
      const fromQuery = operation.query?.get(key);
      const value =
        typeof fromPayload === 'string' && fromPayload
          ? fromPayload
          : typeof fromQuery === 'string'
            ? fromQuery
            : undefined;
      if (path.includes(`{${key}}`)) {
        if (!value) throw new AppError(400, 'PATH_PARAMETER_REQUIRED', `${key} is required`);
        path = path.replace(`{${key}}`, encodeURIComponent(value));
        operation.query?.delete(key);
        if (payload) delete payload[key];
      }
    }

    const now = Math.floor(Date.now() / 1000);
    const token = signActorContext(
      {
        iss: 'pepsa-admin',
        aud: this.audience,
        sub: operation.actor.actorId,
        platform: this.key,
        platformId: operation.actor.platformId,
        permissions: operation.actor.permissions,
        requestId: operation.actor.requestId,
        mfaVerified: operation.actor.mfaVerified,
        approvalId: operation.actor.approvalId,
        jti: randomUUID(),
        iat: now,
        exp: now + 60,
      },
      this.secret,
    );
    const query = operation.query?.toString();
    const response = await fetch(new URL(`${path}${query ? `?${query}` : ''}`, this.baseUrl), {
      method: route.method,
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        'x-request-id': operation.actor.requestId,
      },
      body: route.method === 'POST' ? JSON.stringify(payload ?? {}) : undefined,
      signal: AbortSignal.timeout(this.timeoutMs),
    }).catch(() => {
      throw new AppError(503, 'CUSTOMER_UNAVAILABLE', 'Customer service is unavailable');
    });
    const body = (await response.json().catch(() => ({}))) as {
      data?: T;
      error?: { code?: string; message?: string };
      message?: string;
    };
    if (!response.ok)
      throw new AppError(
        response.status,
        body.error?.code ?? 'CUSTOMER_OPERATION_FAILED',
        body.error?.message ?? body.message ?? 'Customer operation failed',
      );
    return body.data as T;
  }
}
