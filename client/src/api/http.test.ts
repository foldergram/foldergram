import { afterEach, describe, expect, it, vi } from 'vitest';

import { RequestError, requestJson } from './http';

describe('requestJson', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('uses no-store caching for safe reads by default', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue({ ok: true })
    });
    vi.stubGlobal('fetch', fetchMock);

    await requestJson('/api/feed');

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/feed',
      expect.objectContaining({
        cache: 'no-store',
        credentials: 'same-origin'
      })
    );
  });

  it('retains a stable server error code for localized handling', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 409,
      json: async () => ({ code: 'INITIAL_PASSWORD_CONFIGURED', message: 'Deployment restriction' }),
      headers: new Headers()
    }));
    await expect(requestJson('/api/auth/password', { method: 'DELETE' })).rejects.toMatchObject({
      status: 409,
      code: 'INITIAL_PASSWORD_CONFIGURED',
      message: 'Deployment restriction'
    } satisfies Partial<RequestError>);
  });

  it('preserves an explicit cache mode when one is provided', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue({ ok: true })
    });
    vi.stubGlobal('fetch', fetchMock);

    await requestJson('/api/feed', {
      cache: 'reload'
    });

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/feed',
      expect.objectContaining({
        cache: 'reload'
      })
    );
  });
});
