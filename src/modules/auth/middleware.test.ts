import { describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';
import { loadConfig } from '../../core/config.js';
import type { Database } from '../../core/database.js';
import type { AuditService } from '../audit/service.js';
import { AuthorizationMiddleware } from './middleware.js';

const response = () => ({ locals: {}, setHeader: vi.fn() }) as unknown as Response;

describe('platform and environment isolation', () => {
  it('does not disclose an unassigned platform', async () => {
    const db = {
      platform: { findUnique: vi.fn().mockResolvedValue({ id: 'platform-b', key: 'b' }) },
    } as unknown as Database;
    const middleware = new AuthorizationMiddleware(db, loadConfig({ NODE_ENV: 'test' }), {
      record: vi.fn(),
    } as unknown as AuditService);
    const request = {
      params: { platformKey: 'b' },
      header: vi.fn(),
      admin: { platformIds: new Set(['platform-a']), permissions: new Set(), assignmentScopes: [] },
    } as unknown as Request;
    const next = vi.fn();
    await middleware.requirePlatform(request, response(), next);
    expect(next.mock.calls[0]?.[0]).toMatchObject({ status: 404, code: 'NOT_FOUND' });
  });

  it('ignores client environment headers and uses the sole ACTIVE production env', async () => {
    const db = {
      platform: { findUnique: vi.fn().mockResolvedValue({ id: 'platform-a', key: 'a' }) },
      platformEnvironment: {
        findFirst: vi.fn().mockResolvedValue({ id: 'prod-id', key: 'production' }),
      },
    } as unknown as Database;
    const middleware = new AuthorizationMiddleware(db, loadConfig({ NODE_ENV: 'test' }), {
      record: vi.fn(),
    } as unknown as AuditService);
    const request = {
      params: { platformKey: 'a' },
      header: vi.fn().mockReturnValue('sandbox'),
      admin: {
        platformIds: new Set(['platform-a']),
        permissions: new Set(['a.read']),
        assignmentScopes: [
          { platformId: 'platform-a', environmentId: undefined, permissions: ['a.read'] },
        ],
      },
    } as unknown as Request;
    const res = response();
    const next = vi.fn();
    await middleware.requirePlatform(request, res, next);
    expect(next).toHaveBeenCalledWith();
    expect(res.locals.effectivePermissions).toEqual(new Set(['a.read']));
    expect(res.locals.platformEnvironment).toEqual({ id: 'prod-id', key: 'production' });
  });

  it('slides the session cookie and extends expiry on authenticated requests', async () => {
    const lastSeenAt = new Date(Date.now() - 2 * 60_000);
    const expiresAt = new Date(Date.now() + 60_000);
    const update = vi.fn().mockResolvedValue({});
    const db = {
      adminSession: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'session-1',
          revokedAt: null,
          mfaVerifiedAt: new Date(),
          expiresAt,
          lastSeenAt,
          csrfHash: 'csrf',
          stepUpAt: null,
          user: {
            id: 'user-1',
            email: 'admin@pepsa.co',
            name: 'Admin',
            status: 'ACTIVE',
            memberships: [],
            assignments: [],
            emergencyGrants: [],
          },
        }),
        update,
      },
    } as unknown as Database;
    const config = loadConfig({ NODE_ENV: 'test' });
    const cookie = vi.fn();
    const response = {
      locals: {},
      setHeader: vi.fn(),
      cookie,
    } as unknown as Response;
    const middleware = new AuthorizationMiddleware(db, config, {
      record: vi.fn(),
    } as unknown as AuditService);
    const next = vi.fn();
    await middleware.requireSession(
      {
        headers: { cookie: `${config.session.cookieName}=session-token` },
      } as unknown as Request,
      response,
      next,
    );
    expect(next).toHaveBeenCalledWith();
    expect(cookie).toHaveBeenCalledWith(
      config.session.cookieName,
      'session-token',
      expect.objectContaining({ maxAge: config.session.ttlMs }),
    );
    expect(update).toHaveBeenCalledWith({
      where: { id: 'session-1' },
      data: {
        lastSeenAt: expect.any(Date),
        expiresAt: expect.any(Date),
      },
    });
  });

  it('rejects a missing CSRF token', () => {
    const middleware = new AuthorizationMiddleware(
      {} as Database,
      loadConfig({ NODE_ENV: 'test' }),
      { record: vi.fn() } as unknown as AuditService,
    );
    const next = vi.fn();
    middleware.requireCsrf(
      { header: vi.fn(), admin: { csrfToken: 'hash' } } as unknown as Request,
      response(),
      next,
    );
    expect(next.mock.calls[0]?.[0]).toMatchObject({ code: 'CSRF_INVALID' });
  });
});
