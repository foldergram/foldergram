import { DatabaseSync } from 'node:sqlite';

export const SQLITE_BUSY_TIMEOUT_MS = 5000;

export interface SqliteConnectionPolicy {
  fileBacked: boolean;
  foreignKeys: boolean;
  busyTimeoutMs: number;
  journalMode: string;
  synchronous: number;
}

export interface OpenSqliteDatabaseOptions {
  busyTimeoutMs?: number;
  onConfigured?: (policy: SqliteConnectionPolicy) => void;
}

interface ForeignKeysPragmaRow {
  foreign_keys?: number;
}

interface BusyTimeoutPragmaRow {
  timeout?: number;
}

interface JournalModePragmaRow {
  journal_mode?: string;
}

interface SynchronousPragmaRow {
  synchronous?: number;
}

interface WalCheckpointPragmaRow {
  busy?: number;
  log?: number;
  checkpointed?: number;
}

export interface SqliteWalCheckpointResult {
  busy: number;
  logFrames: number;
  checkpointedFrames: number;
  complete: boolean;
}

function readJournalMode(database: DatabaseSync): string {
  const row = database.prepare('PRAGMA journal_mode').get() as JournalModePragmaRow | undefined;
  return (row?.journal_mode ?? 'unknown').toLowerCase();
}

/**
 * Switches a file-backed database to WAL, if it can.
 *
 * WAL is best-effort. A database that another connection holds open with a
 * write transaction - a second Foldergram process, the migration runner, or a
 * database viewer that writes - cannot change its journal mode while that
 * lock is held, and the statement fails with `database is locked`.
 *
 * The failure must not stop the server from starting. The database stays
 * usable in the journal mode it already has, and the caller reports the mode
 * that was resolved instead of assuming WAL.
 */
function tryEnableWal(database: DatabaseSync): string {
  try {
    const row = database.prepare('PRAGMA journal_mode = WAL').get() as JournalModePragmaRow | undefined;
    return (row?.journal_mode ?? readJournalMode(database)).toLowerCase();
  } catch {
    // The database is locked, or the filesystem refuses the switch. Either
    // way the connection stays usable in the mode it had.
    return readJournalMode(database);
  }
}

export function checkpointSqliteWal(database: DatabaseSync): SqliteWalCheckpointResult | null {
  if (readJournalMode(database) !== 'wal') {
    return null;
  }

  const row = database.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as WalCheckpointPragmaRow | undefined;
  const busy = row?.busy ?? 0;
  const logFrames = row?.log ?? 0;
  const checkpointedFrames = row?.checkpointed ?? 0;

  return {
    busy,
    logFrames,
    checkpointedFrames,
    complete: busy === 0 && checkpointedFrames === logFrames
  };
}

export function configureSqliteConnection(
  database: DatabaseSync,
  options: { fileBacked: boolean; busyTimeoutMs?: number }
): SqliteConnectionPolicy {
  const busyTimeoutMs = Math.max(0, Math.trunc(options.busyTimeoutMs ?? SQLITE_BUSY_TIMEOUT_MS));
  database.exec('PRAGMA foreign_keys = ON');
  database.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);

  let journalMode: string;
  if (options.fileBacked) {
    journalMode = tryEnableWal(database);
    if (journalMode === 'wal') {
      database.exec('PRAGMA synchronous = NORMAL');
    }
  } else {
    journalMode = readJournalMode(database);
  }

  const foreignKeysRow = database.prepare('PRAGMA foreign_keys').get() as ForeignKeysPragmaRow | undefined;
  const busyTimeoutRow = database.prepare('PRAGMA busy_timeout').get() as BusyTimeoutPragmaRow | undefined;
  const synchronousRow = database.prepare('PRAGMA synchronous').get() as SynchronousPragmaRow | undefined;

  return {
    fileBacked: options.fileBacked,
    foreignKeys: foreignKeysRow?.foreign_keys === 1,
    busyTimeoutMs: busyTimeoutRow?.timeout ?? busyTimeoutMs,
    journalMode,
    synchronous: synchronousRow?.synchronous ?? 0
  };
}

export function openSqliteDatabase(
  databasePath: string,
  options: OpenSqliteDatabaseOptions = {}
): DatabaseSync {
  const database = new DatabaseSync(databasePath);
  try {
    // Configure the shared connection policy before any schema access,
    // including on short-lived connections used during startup checks.
    const policy = configureSqliteConnection(database, {
      fileBacked: databasePath !== ':memory:',
      busyTimeoutMs: options.busyTimeoutMs
    });
    options.onConfigured?.(policy);
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}
