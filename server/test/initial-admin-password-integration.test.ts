import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { requestTestApp } from './http-test-utils.js';

type Auth = typeof import('../src/services/auth-service.js');
type Db = typeof import('../src/db/database.js');

describe.sequential('initial password real SQLite and HTTP integration', () => {
  let root: string;
  let auth: Auth['authService'];
  let databaseManager: Db['databaseManager'];
  let appSettings: typeof import('../src/db/repositories.js')['appSettingsRepository'];
  let initialize: typeof import('../src/services/initial-admin-password.js')['initializeAdminPassword'];
  let createApp: typeof import('../src/app.js')['createApp'];

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'fg-initial-admin-integration-'));
  });

  beforeEach(async () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('INITIAL_ADMIN_PASSWORD', '');
    vi.stubEnv('INITIAL_ADMIN_PASSWORD_FILE', '');
    vi.stubEnv('DATA_ROOT', path.join(root, 'data'));
    vi.stubEnv('GALLERY_ROOT', path.join(root, 'gallery'));
    vi.stubEnv('DB_DIR', path.join(root, 'db'));
    vi.stubEnv('THUMBNAILS_DIR', path.join(root, 'thumbnails'));
    vi.stubEnv('PREVIEWS_DIR', path.join(root, 'previews'));
    vi.stubEnv('HLS_CACHE_DIR', path.join(root, 'hls-cache'));
    await fs.mkdir(path.join(root, 'gallery'), { recursive: true });
    vi.resetModules();
    await reload();
  });

  async function reload() {
    const service = await import('../src/services/auth-service.js');
    auth = service.authService;
    databaseManager = (await import('../src/db/database.js')).databaseManager;
    appSettings = (await import('../src/db/repositories.js')).appSettingsRepository;
    initialize = (await import('../src/services/initial-admin-password.js')).initializeAdminPassword;
    createApp = (await import('../src/app.js')).createApp;
  }

  afterEach(async () => {
    databaseManager?.close();
    vi.unstubAllEnvs();
    vi.resetModules();
    await fs.rm(path.join(root, 'db'), { recursive: true, force: true });
  });

  afterAll(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('stays passwordless when unconfigured and protects the first HTTP request once configured', async () => {
    expect(auth.isEnabled()).toBe(false);
    initialize(auth);
    expect(auth.isEnabled()).toBe(false);
    initialize(auth, 'original-password');
    const app = createApp();
    const denied = await requestTestApp(app, 'GET', '/api/feed');
    expect(denied.status).toBe(401);
    expect((await requestTestApp(app, 'POST', '/api/auth/login', { 'x-foldergram-intent': '1' }, { password: 'wrong-password' })).status).toBe(401);
    const login = await requestTestApp(app, 'POST', '/api/auth/login', { 'x-foldergram-intent': '1' }, { password: 'original-password' });
    expect(login.status).toBe(200);
    expect(login.body.auth.role).toBe('admin');
    const storedHash = appSettings.get('auth.password_hash');
    expect(storedHash).toBeTruthy();
    expect(storedHash).not.toContain('original-password');
  });

  it('preserves updated credentials and viewer mode across a real database reopen', async () => {
    initialize(auth, 'original-password');
    auth.setViewerAccess('public');
    const app = createApp();
    const credentials = { 'x-foldergram-intent': '1' };
    const login = await requestTestApp(app, 'POST', '/api/auth/login', credentials, { password: 'original-password' });
    const oldCookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';
    const changed = await requestTestApp(app, 'PUT', '/api/auth/password', { ...credentials, Cookie: oldCookie }, {
      currentPassword: 'original-password', password: 'changed-password'
    });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    const currentCookie = changed.headers.get('set-cookie')?.split(';')[0] ?? '';
    databaseManager.close();
    vi.resetModules();
    await reload();
    initialize(auth, 'different-startup-password');
    expect(auth.authenticatePassword('changed-password')).toBe('admin');
    expect(auth.authenticatePassword('original-password')).toBeNull();
    expect(auth.authenticatePassword('different-startup-password')).toBeNull();
    expect(auth.getViewerAccessMode()).toBe('public');
    const restored = await requestTestApp(createApp(), 'GET', '/api/auth/status', { Cookie: currentCookie });
    expect(restored.body).toMatchObject({ authenticated: true, role: 'admin', accessMode: 'public' });
    expect((await requestTestApp(createApp(), 'GET', '/api/feed')).status).not.toBe(401);
  });

  it('preserves viewer-password access and blocks unauthenticated admin access', async () => {
    initialize(auth, 'admin-password123');
    auth.setViewerAccess('password', 'viewer-password123');
    databaseManager.close();
    vi.resetModules();
    await reload();
    initialize(auth);
    expect(auth.authenticatePassword('viewer-password123')).toBe('viewer');
    expect(auth.authenticatePassword('admin-password123')).toBe('admin');
    expect((await requestTestApp(createApp(), 'GET', '/api/admin/stats')).status).toBe(401);
  });

  it('rolls back all initial credential writes on a failure halfway through', () => {
    databaseManager.connection.exec(`
      CREATE TRIGGER fail_session_version
      BEFORE INSERT ON app_settings
      WHEN NEW.key = 'auth.session_version'
      BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END;
    `);
    expect(() => initialize(auth, 'original-password')).toThrow(/simulated write failure/);
    expect(appSettings.get('auth.password_hash')).toBeNull();
    expect(appSettings.get('auth.password_salt')).toBeNull();
    expect(appSettings.get('auth.session_secret')).toBeNull();
    expect(appSettings.get('auth.session_version')).toBeNull();
    expect(auth.isEnabled()).toBe(false);
  });

  it('rolls back viewer changes and password disabling when a database write fails', () => {
    initialize(auth, 'original-password');
    databaseManager.connection.exec(`
      CREATE TRIGGER fail_viewer_update BEFORE UPDATE ON app_settings
      WHEN NEW.key = 'auth.session_version'
      BEGIN SELECT RAISE(ABORT, 'viewer update interrupted'); END;
    `);
    expect(() => auth.setViewerAccess('public')).toThrow(/viewer update interrupted/);
    expect(auth.getViewerAccessMode()).toBe('off');
    expect(appSettings.get('auth.viewer_access_mode')).toBe('off');
    databaseManager.connection.exec('DROP TRIGGER fail_viewer_update;');
    databaseManager.connection.exec(`
      CREATE TRIGGER fail_auth_disable BEFORE DELETE ON app_settings
      WHEN OLD.key = 'auth.session_version'
      BEGIN SELECT RAISE(ABORT, 'disable interrupted'); END;
    `);
    expect(() => auth.disable()).toThrow(/disable interrupted/);
    expect(auth.verifyAdminPassword('original-password')).toBe(true);
    expect(appSettings.get('auth.password_hash')).toBeTruthy();
    expect(appSettings.get('auth.session_version')).toBeTruthy();
  });

  it('refuses an incomplete stored password state instead of unlocking the gallery', () => {
    initialize(auth, 'original-password');
    appSettings.remove('auth.session_secret');
    expect(() => auth.refresh()).toThrow(/Incomplete or invalid/);
  });

  it('allows disabling through HTTP only after deployment configuration is removed', async () => {
    initialize(auth, 'original-password');
    const app = createApp();
    const credentials = { 'x-foldergram-intent': '1' };
    const login = await requestTestApp(app, 'POST', '/api/auth/login', credentials, { password: 'original-password' });
    const cookie = login.headers.get('set-cookie')?.split(';')[0];
    expect(cookie).toBeTruthy();
    expect((await requestTestApp(app, 'DELETE', '/api/auth/password', { ...credentials, 'Content-Length': String(Buffer.byteLength(JSON.stringify({ currentPassword: 'wrong-password' }))) }, { currentPassword: 'wrong-password' })).status).toBe(401);
    expect((await requestTestApp(app, 'DELETE', '/api/auth/password', { ...credentials, 'Content-Length': String(Buffer.byteLength(JSON.stringify({ currentPassword: 'original-password' }))) }, { currentPassword: 'original-password' })).status).toBe(401);
    const disabled = await requestTestApp(app, 'DELETE', '/api/auth/password', { ...credentials, Cookie: cookie!, 'Content-Length': String(Buffer.byteLength(JSON.stringify({ currentPassword: 'original-password' }))) }, { currentPassword: 'original-password' });
    expect(disabled.status, JSON.stringify(disabled.body)).toBe(200);
    expect(auth.isEnabled()).toBe(false);
  });

  it('blocks disabling at the service and HTTP boundary when a startup password remains configured', async () => {
    databaseManager.close();
    vi.stubEnv('INITIAL_ADMIN_PASSWORD', 'configured-secret');
    vi.resetModules();
    await reload();
    initialize(auth, 'configured-secret');
    expect(() => auth.disable()).toThrow(/Remove INITIAL_ADMIN_PASSWORD/);
    const credentials = { 'x-foldergram-intent': '1' };
    const login = await requestTestApp(createApp(), 'POST', '/api/auth/login', credentials, { password: 'configured-secret' });
    const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';
    const blocked = await requestTestApp(createApp(), 'DELETE', '/api/auth/password', { ...credentials, Cookie: cookie, 'Content-Length': String(Buffer.byteLength(JSON.stringify({ currentPassword: 'configured-secret' }))) }, { currentPassword: 'configured-secret' });
    expect(blocked.status, JSON.stringify(blocked.body)).toBe(409);
    expect(blocked.body.code).toBe('INITIAL_PASSWORD_CONFIGURED');
    expect(auth.isEnabled()).toBe(true);
  });
});
