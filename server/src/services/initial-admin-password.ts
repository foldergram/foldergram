import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';

import { AUTH_PASSWORD_MAX_LENGTH, AUTH_PASSWORD_MIN_LENGTH, authService } from './auth-service.js';

type InitialPasswordAuth = Pick<typeof authService, 'isEnabled' | 'setAdminPassword'>;
const MAX_SECRET_BYTES = 1024;

function readPasswordFile(file: string): string {
  let descriptor: number | undefined;
  try {
    // Nonblocking open prevents FIFO/device hangs; fstat rejects non-regular targets.
    // Allow symlinks to regular files, as some secret mounts expose them.
    descriptor = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    const stat = fstatSync(descriptor);
    if (!stat.isFile() || stat.size > MAX_SECRET_BYTES || stat.size === 0) {
      throw new Error('Not a regular, nonempty password secret file within the size limit.');
    }
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(descriptor, bytes, offset, bytes.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    if (offset !== stat.size) {
      throw new Error('Password secret file changed while being read.');
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, offset)).replace(/\r?\n$/, '');
  } catch {
    throw new Error('Cannot read a valid INITIAL_ADMIN_PASSWORD_FILE; refusing to start.');
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

/**
 * Runs before HTTP listen. Invalid initial credentials fail closed.
 * Existing credentials are never replaced.
 */
export function initializeAdminPassword(
  auth: InitialPasswordAuth = authService,
  environmentPassword?: string,
  passwordFile?: string
): void {
  const file = passwordFile?.trim();
  const hasEnvironmentPassword = Boolean(environmentPassword);
  if (hasEnvironmentPassword && file) {
    throw new Error('Configure only one of INITIAL_ADMIN_PASSWORD and INITIAL_ADMIN_PASSWORD_FILE.');
  }
  if (!hasEnvironmentPassword && !file) return;

  const password = file ? readPasswordFile(file) : environmentPassword;
  if (!password || password.length < AUTH_PASSWORD_MIN_LENGTH || password.length > AUTH_PASSWORD_MAX_LENGTH || !password.trim() || (file && /[\r\n]/.test(password))) {
    throw new Error('Invalid initial admin password; expected 8 to 256 non-blank characters.');
  }
  if (auth.isEnabled()) return;
  auth.setAdminPassword(password);
  if (!auth.isEnabled()) {
    throw new Error('Initial admin password was not persisted; refusing to start.');
  }
}
