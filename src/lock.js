/**
 * Canonical multi-resource lock coordinator.
 *
 * Identity: `v1\0<kind>\0<canonicalTarget>` (raw bytes, not hashed for sort order).
 * Lock files: SHA-256(identity) under a single user-scoped lockRoot.
 * Acquisition: declare full set → sort by identity bytes → dedupe → acquire in order.
 * Release: reverse order. No late acquisition after the first mutation.
 */
import {
  readFileSync,
  unlinkSync,
  mkdirSync,
  existsSync,
  readdirSync,
  rmdirSync,
  writeFileSync,
  linkSync,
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

/** Lock bytes whose holder is gone: parsed, with a pid, and that pid dead. */
function holderIsDead(raw) {
  if (raw.trim().length === 0) return false;
  const meta = JSON.parse(raw);
  return Number.isInteger(meta.pid) && !isPidAlive(meta.pid);
}

/** Generation of a lock: its exact bytes, unique per acquisition (pid + nonce). */
function lockGeneration(raw) {
  return createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 16);
}

/**
 * Path of the k-th steal claim on the lock generation `raw` held at `file`.
 * Exported for tests only.
 */
export function stealClaimFile(file, raw, k) {
  return `${file}.${lockGeneration(raw)}.${k}.steal`;
}

/**
 * Create `target` holding exactly `body`, or throw (EEXIST when it exists).
 * The body is written to a private temp file first and published by link(),
 * so `target` is never seen empty or partial: a lock or steal claim whose
 * writer died or stalled mid-write would otherwise have to be judged by age.
 * The temp file is removed on every exit.
 */
function publishComplete(file, target, body) {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, body, { flag: 'wx', mode: 0o644 });
    if (readFileSync(tmp, 'utf8') !== body) {
      const e = new Error(`Short write publishing ${target}`);
      e.code = 'EIO';
      throw e;
    }
    linkSync(tmp, target);
  } finally {
    try { unlinkSync(tmp); } catch { /* never created */ }
  }
}

/** True when the thief that published `claim` is dead. */
function claimantIsDead(claim) {
  try {
    return !isPidAlive(Number(readFileSync(claim, 'utf8')));
  } catch {
    return false; // removed meanwhile: retry later
  }
}

/**
 * Remove what crashed thieves left next to the lock `file`, whose current bytes
 * are `raw` (we hold it): claims on any other generation, since a generation
 * off the path never comes back, and temp files of dead processes.
 */
function sweepLeftovers(file, raw) {
  const dir = dirname(file);
  const base = file.slice(dir.length + 1);
  const current = lockGeneration(raw);
  let names;
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) {
    if (!name.startsWith(`${base}.`)) continue;
    const parts = name.slice(base.length + 1).split('.');
    const garbage =
      (parts.length === 3 && parts[2] === 'steal' && parts[0] !== current) ||
      (parts.length === 3 && parts[2] === 'tmp' && !isPidAlive(Number(parts[0])));
    if (garbage) {
      try { unlinkSync(join(dir, name)); } catch { /* ignore */ }
    }
  }
}

/**
 * Remove the lock at `file` when its holder is dead; true when it was removed.
 *
 * A lock that may be live is never moved or removed. Thieves of one lock
 * generation (its exact bytes, unique by pid + nonce) are serialized by claim
 * files created with O_EXCL: claim k+1 is taken only when the owner of claim k
 * is dead, so one live thief at most works on a generation while it is on the
 * path. Inside its claim the thief re-reads the lock and unlinks it only if
 * the bytes are the ones it judged dead. Nobody can change the path between
 * that re-read and the unlink: the dead holder cannot release, creators use
 * O_EXCL, and other thieves wait for the claim. The claims are removed once
 * the generation is off the path, since it can never come back; those a
 * crashed thief left are swept by the next holder's release.
 */
function stealIfStale(file) {
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
    if (!holderIsDead(raw)) return false;
  } catch {
    // Unreadable/partial lock, or gone: wait; do not steal.
    return false;
  }
  const claims = [];
  let own = null;
  for (let k = 1; own === null; k++) {
    const claim = stealClaimFile(file, raw, k);
    try {
      publishComplete(file, claim, String(process.pid));
      own = claim;
    } catch (err) {
      if (err.code !== 'EEXIST' || !claimantIsDead(claim)) return false;
    }
    claims.push(claim);
  }
  let current = null;
  let readable = true;
  try { current = readFileSync(file, 'utf8'); } catch (err) { readable = err.code === 'ENOENT'; }
  if (!readable) {
    // Cannot tell whether the generation is still there: give up our claim only.
    try { unlinkSync(own); } catch { /* ignore */ }
    return false;
  }
  let stolen = false;
  if (current === raw) {
    try {
      unlinkSync(file);
      stolen = true;
    } catch (err) {
      if (err.code !== 'ENOENT') {
        try { unlinkSync(own); } catch { /* ignore */ }
        return false;
      }
    }
  }
  for (const claim of claims) {
    try { unlinkSync(claim); } catch { /* ignore */ }
  }
  return stolen;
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
  /** Bytes written for each held identity; a nonce makes them unique per acquisition. */
  const written = new Map();
  const started = Date.now();

  const release = () => {
    for (const id of [...held].reverse()) {
      const file = join(lockRoot, lockFileName(id));
      try {
        // Only our own acquisition's bytes: anything else is another holder's.
        if (readFileSync(file, 'utf8') === written.get(id)) {
          sweepLeftovers(file, written.get(id));
          unlinkSync(file);
        }
      } catch { /* gone */ }
    }
    held.length = 0;
    written.clear();
    pruneEmptyLockRoot(lockRoot);
  };

  try {
    for (const identity of unique) {
      const file = join(lockRoot, lockFileName(identity));
      for (;;) {
        try {
          const body = JSON.stringify({
            pid: process.pid,
            nonce: randomBytes(8).toString('hex'),
            identity,
            acquiredAt: new Date().toISOString(),
          }, null, 2) + '\n';
          publishComplete(file, file, body);
          held.push(identity);
          written.set(identity, body);
          break;
        } catch (err) {
          if (err.code === 'ENOENT') {
            mkdirSync(lockRoot, { recursive: true });
            continue;
          }
          if (err.code !== 'EEXIST') throw err;
          // Stale lock recovery: dead PID → steal. A lock is born complete, so
          // one that does not parse is not ours to judge: never unlink it.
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
