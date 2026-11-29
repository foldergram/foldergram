import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ALLOW_DOWNLOADS_SETTING_KEY } from '../src/constants/app-setting-keys.js';
import { requestTestApp } from './http-test-utils.js';

vi.mock('dotenv', () => ({ default: { config: vi.fn() } }));

const settingPath = '/api/admin/settings/allow-downloads';
const mutationHeaders = { 'x-foldergram-intent': '1' };

describe('download button settings', () => {
  let root: string;
  let db: typeof import('../src/db/database.js')['databaseManager'] | undefined;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'foldergram-download-settings-'));
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('DATA_ROOT', path.join(root, 'data'));
    vi.stubEnv('GALLERY_ROOT', path.join(root, 'gallery'));
    vi.stubEnv('DB_DIR', path.join(root, 'db'));
    vi.stubEnv('THUMBNAILS_DIR', path.join(root, 'thumbnails'));
    vi.stubEnv('PREVIEWS_DIR', path.join(root, 'previews'));
    vi.stubEnv('PUBLIC_DEMO_MODE', '0');
    vi.resetModules();
  });

  afterEach(async () => {
    db?.close();
    db = undefined;
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });

  async function startApp() {
    ({ databaseManager: db } = await import('../src/db/database.js'));
    const { createApp } = await import('../src/app.js');
    const { authService } = await import('../src/services/auth-service.js');
    authService.refresh();
    const app = createApp();
    return (method: string, body?: unknown, headers: Record<string, string> = mutationHeaders, url = settingPath) =>
      requestTestApp(app, method, url, headers, body);
  }

  it('defaults on, persists both values across database reopen, and schedules no scan', async () => {
    const request = await startApp();
    const { appSettingsRepository, scanRunRepository } = await import('../src/db/repositories.js');
    expect(appSettingsRepository.get(ALLOW_DOWNLOADS_SETTING_KEY)).toBeNull();
    expect(await request('GET', undefined, {}, '/api/status'))
      .toMatchObject({ status: 200, body: { preferences: { allowDownloads: true } } });

    for (const allowDownloads of [false, true]) {
      expect(await request('PUT', { allowDownloads }))
        .toMatchObject({ status: 200, body: { preferences: { allowDownloads } } });
      expect(appSettingsRepository.get(ALLOW_DOWNLOADS_SETTING_KEY)).toBe(String(allowDownloads));
      db?.close();
      for (const url of ['/api/status', '/api/admin/stats']) {
        expect(await request('GET', undefined, {}, url))
          .toMatchObject({ status: 200, body: { preferences: { allowDownloads } } });
      }
    }
    expect(scanRunRepository.latest()).toBeUndefined();
  });

  it('rejects missing and non-boolean values without changing the saved preference', async () => {
    const request = await startApp();
    const { appSettingsRepository } = await import('../src/db/repositories.js');
    for (const body of [undefined, {}, { allowDownloads: 'false' }, { allowDownloads: 0 }, { allowDownloads: null }]) {
      expect((await request('PUT', body)).status).toBe(400);
      expect(appSettingsRepository.get(ALLOW_DOWNLOADS_SETTING_KEY)).toBeNull();
    }
  });

  it('requires admin access and rejects untrusted mutations', async () => {
    const request = await startApp();
    const { authService } = await import('../src/services/auth-service.js');
    const { appSettingsRepository } = await import('../src/db/repositories.js');
    authService.setAdminPassword('fixture-admin-password');
    authService.setViewerAccess('password', 'fixture-viewer-password');
    expect((await request('PUT', { allowDownloads: false })).status).toBe(401);

    async function login(password: string) {
      const result = await request('POST', { password }, mutationHeaders, '/api/auth/login');
      expect(result.status).toBe(200);
      return { Cookie: result.headers.get('set-cookie')!.split(';', 1)[0] };
    }

    const viewer = await login('fixture-viewer-password');
    expect((await request('PUT', { allowDownloads: false }, { ...viewer, ...mutationHeaders })).status).toBe(403);
    const admin = await login('fixture-admin-password');
    expect((await request('PUT', { allowDownloads: false }, admin)).status).toBe(403);
    expect((await request('PUT', { allowDownloads: false }, {
      ...admin, ...mutationHeaders, Origin: 'https://untrusted.example'
    })).status).toBe(403);
    expect(appSettingsRepository.get(ALLOW_DOWNLOADS_SETTING_KEY)).toBeNull();
    expect((await request('PUT', { allowDownloads: false }, { ...admin, ...mutationHeaders })).status).toBe(200);

    authService.setViewerAccess('public');
    expect((await request('PUT', { allowDownloads: true })).status).toBe(401);
    expect(await request('GET', undefined, {}, '/api/status'))
      .toMatchObject({ status: 200, body: { preferences: { allowDownloads: false } } });
    expect(appSettingsRepository.get(ALLOW_DOWNLOADS_SETTING_KEY)).toBe('false');
  });

  it('blocks updates in public demo mode', async () => {
    vi.stubEnv('PUBLIC_DEMO_MODE', '1');
    const request = await startApp();
    const { appSettingsRepository } = await import('../src/db/repositories.js');
    expect(await request('PUT', { allowDownloads: false }))
      .toMatchObject({ status: 403, body: { message: 'Disabled in public demo.' } });
    expect(appSettingsRepository.get(ALLOW_DOWNLOADS_SETTING_KEY)).toBeNull();
  });
});
