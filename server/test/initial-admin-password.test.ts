import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { initializeAdminPassword } from '../src/services/initial-admin-password.js';

function createAuth() {
  let password: string | null = null;
  return {
    isEnabled: () => password !== null,
    setAdminPassword: vi.fn((next: string) => { password = next; }),
    getPassword: () => password
  };
}

const roots: string[] = [];
function secret(contents: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'foldergram-password-secret-'));
  roots.push(root);
  const file = path.join(root, 'password');
  fs.writeFileSync(file, contents);
  return file;
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('initial admin password startup configuration', () => {
  it('leaves an unconfigured new install passwordless', () => {
    const auth = createAuth();
    initializeAdminPassword(auth);
    initializeAdminPassword(auth, '');
    expect(auth.isEnabled()).toBe(false);
  });

  it('sets a password on an unprotected installation', () => {
    const auth = createAuth();
    initializeAdminPassword(auth, 'initial-secret');
    expect(auth.getPassword()).toBe('initial-secret');
    expect(auth.setAdminPassword).toHaveBeenCalledTimes(1);
  });

  it('does not replace a saved password on restart', () => {
    const auth = createAuth();
    initializeAdminPassword(auth, 'initial-secret');
    auth.setAdminPassword('user-changed-secret');
    initializeAdminPassword(auth, 'initial-secret');
    initializeAdminPassword(auth);
    expect(auth.getPassword()).toBe('user-changed-secret');
    expect(auth.setAdminPassword).toHaveBeenCalledTimes(2);
  });

  it.each(['short', ' ', 'x'.repeat(257)])('rejects invalid non-empty values', value => {
    expect(() => initializeAdminPassword(createAuth(), value)).toThrow(/Invalid initial admin password/);
  });

  it('propagates a failed write and rejects an unsuccessful initialization', () => {
    expect(() => initializeAdminPassword({
      isEnabled: () => false,
      setAdminPassword: () => { throw new Error('disk failure'); }
    }, 'configured-secret')).toThrow('disk failure');
    expect(() => initializeAdminPassword({
      isEnabled: () => false,
      setAdminPassword: () => undefined
    }, 'configured-secret')).toThrow(/not persisted/);
  });

  it.each(['secret-from-file\n', 'secret-from-file\r\n', 'secret-from-file'])('reads a regular secret file', value => {
    const auth = createAuth();
    initializeAdminPassword(auth, '', secret(value));
    expect(auth.getPassword()).toBe('secret-from-file');
  });

  it('rejects conflicts and missing secret files', () => {
    const file = secret('secret-from-file\n');
    expect(() => initializeAdminPassword(createAuth(), 'configured-secret', file)).toThrow(/only one/);
    expect(() => initializeAdminPassword(createAuth(), '', file + '.missing')).toThrow(/Cannot read/);
  });

  it('rejects empty, short, oversized and multi-newline secrets', () => {
    for (const value of ['', 'short\n', 'x'.repeat(1025), 'secret-from-file\n\n']) {
      expect(() => initializeAdminPassword(createAuth(), '', secret(value))).toThrow();
    }
  });

  it('rejects directory paths and permits secret symlinks to regular files', () => {
    const file = secret('secret-from-file');
    expect(() => initializeAdminPassword(createAuth(), '', path.dirname(file))).toThrow(/Cannot read/);
    const link = file + '.link';
    fs.symlinkSync(file, link);
    const auth = createAuth();
    initializeAdminPassword(auth, '', link);
    expect(auth.getPassword()).toBe('secret-from-file');
  });
});
