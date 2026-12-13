/**
 * Canonical multi-resource lock coordinator.
 *
 * Identity: `v1\0<kind>\0<canonicalTarget>` (raw bytes, not hashed for sort order).
 * Lock files: SHA-256(identity) under a single user-scoped lockRoot.
 * Acquisition: declare full set → sort by identity bytes → dedupe → acquire in order.
 * Release: reverse order. No late acquisition after the first mutation.
 */
import {
  openSync,
  closeSync,
  writeSync,
  readFileSync,
  unlinkSync,
  mkdirSync,
  existsSync,
  readdirSync,
  rmdirSync,
  renameSync,
  linkSync,
  constants,
} from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';

/** Live homedir — do not snapshot USERPROFILE/HOME at module load. */
export function defaultLockRoot() {
  return join(homedir(), '.minimalist-installer', 'locks');
}

/** @deprecated Prefer defaultLockRoot(); this is the load-time snapshot. */
export const DEFAULT_LOCK_ROOT = defaultLockRoot();

/**
 * @param {string} kind
 * @param {string} canonicalTarget absolute canonical path (or opaque target)
 */
export function resourceIdentity(kind, canonicalTarget) {
  if (typeof kind !== 'string' || kind.length === 0) {
    throw new Error('resource kind must be a non-empty string');
  }
  if (typeof canonicalTarget !== 'string' || canonicalTarget.length === 0) {
    throw new Error('canonicalTarget must be a non-empty string');
  }
  return `v1\0${kind}\0${canonicalTarget}`;
}

export function lockFileName(identity) {
  return `${createHash('sha256').update(identity, 'utf8').digest('hex')}.lock`;
}

/** Best-effort: drop an empty lock dir (and empty `.minimalist-installer` parent). */
function pruneEmptyLockRoot(lockRoot) {
  const parent = dirname(lockRoot);
  if (!parent.toLowerCase().endsWith('.minimalist-installer')) return;
  try {
    if (readdirSync(lockRoot).length !== 0) return;
    rmdirSync(lockRoot);
    if (readdirSync(parent).length === 0) rmdirSync(parent);
  } catch { /* ignore */ }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Remove the lock at `file` when its holder is dead; true when it was removed.
 *
 * The pid check runs after the read, so a holder alive at the read may have
 * released and exited before the check, and a new live holder may own the path
 * by then: unlinking the path would drop that live lock and let two processes
 * hold it at once (lost registry updates under load). So the path is taken
 * only while it still holds the exact bytes that were read, and it is captured
 * by an atomic rename, so two waiters stealing the same dead lock cannot both
 * remove it; a live lock captured by mistake is put back.
 */
function stealIfStale(file) {
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
    if (raw.trim().length === 0) return false;
    const meta = JSON.parse(raw);
    if (!Number.isInteger(meta.pid) || isPidAlive(meta.pid)) return false;
    if (readFileSync(file, 'utf8') !== raw) return false;
  } catch {
    // Unreadable/partial lock, or gone: wait; do not steal.
    return false;
  }
  const grave = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.stale`;
  try {
    renameSync(file, grave);
  } catch {
    return false;
  }
  let captured = null;
  try { captured = readFileSync(grave, 'utf8'); } catch { /* ignore */ }
  if (captured !== raw) {
    // Another waiter stole the dead lock and a live holder took the path:
    // give the path back to it, unless someone has already created it again.
    try { linkSync(grave, file); } catch { /* ignore */ }
  }
  try { unlinkSync(grave); } catch { /* ignore */ }
  return captured === raw;
}

/**
 * Acquire exclusive locks for the given resource identities.
 * @param {string[]} identities
 * @param {{ lockRoot?: string, timeoutMs?: number, pollMs?: number }} [opts]
 * @returns {{ identities: string[], lockRoot: string, release: () => void }}
 */
export function acquireLocks(identities, opts = {}) {
  const lockRoot = resolve(opts.lockRoot ?? defaultLockRoot());
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const pollMs = opts.pollMs ?? 25;

  const unique = [...new Set(identities.filter(Boolean))];
  unique.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  mkdirSync(lockRoot, { recursive: true });

  /** @type {string[]} */
  const held = [];
  const started = Date.now();

  const release = () => {
    for (const id of [...held].reverse()) {
      const file = join(lockRoot, lockFileName(id));
      try {
        const raw = readFileSync(file, 'utf8');
        const meta = JSON.parse(raw);
        if (meta.pid === process.pid) unlinkSync(file);
      } catch {
        // Gone, or not ours: our own lock was written whole before we held it,
        // so an empty or partial file is another holder's, still being written.
      }
    }
    held.length = 0;
    pruneEmptyLockRoot(lockRoot);
  };

  try {
    for (const identity of unique) {
      const file = join(lockRoot, lockFileName(identity));
      for (;;) {
        try {
          const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o644);
          try {
            writeSync(fd, JSON.stringify({
              pid: process.pid,
              identity,
              acquiredAt: new Date().toISOString(),
            }, null, 2) + '\n');
          } finally {
            closeSync(fd);
          }
          held.push(identity);
          break;
        } catch (err) {
          if (err.code === 'ENOENT') {
            mkdirSync(lockRoot, { recursive: true });
            continue;
          }
          if (err.code !== 'EEXIST') throw err;
          // Stale lock recovery: dead PID → steal. Never unlink on parse failure
          // alone — a concurrent holder may still be writing the lock payload.
          if (stealIfStale(file)) continue;
          if (Date.now() - started > timeoutMs) {
            release();
            const e = new Error(`Timeout acquiring lock for ${identity}`);
            e.code = 'LOCK_TIMEOUT';
            throw e;
          }
          // Yield the CPU while waiting (tight spin starves sibling processes).
          const waitBuf = new Int32Array(new SharedArrayBuffer(4));
          Atomics.wait(waitBuf, 0, 0, pollMs);
        }
      }
    }
  } catch (err) {
    release();
    throw err;
  }

  return { identities: unique, lockRoot, release };
}

/**
 * Helper: declare install-root + optional extras, acquire in total order.
 */
export function acquireInstallLocks({ projectDir, extra = [], lockRoot } = {}) {
  const ids = [
    resourceIdentity('install-root', resolve(projectDir)),
    ...extra,
  ];
  return acquireLocks(ids, { lockRoot });
}
