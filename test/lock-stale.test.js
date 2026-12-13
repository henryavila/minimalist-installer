import { describe, it, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import fs, { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import * as lock from '../src/lock.js';

const { acquireLocks, resourceIdentity, lockFileName } = lock;

// Path of the k-th steal claim; origin/main has no claims (a name nobody uses).
const claimFile = (file, raw, k) => (lock.stealClaimFile ?? (() => `${file}.no-claims.${k}`))(file, raw, k);

// A pid that belonged to a process that has exited and been reaped.
function deadPid() {
  return spawnSync(process.execPath, ['-e', '']).pid;
}

function lockBody(pid) {
  return JSON.stringify({ pid, identity: 'x', acquiredAt: new Date().toISOString() }, null, 2) + '\n';
}

describe('stale lock recovery', () => {
  let root;
  const realKill = process.kill;
  afterEach(() => {
    process.kill = realKill;
    if (root) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  function setup() {
    root = mkdtempSync(join(tmpdir(), 'mi-stale-'));
    const lockRoot = join(root, 'locks');
    const id = resourceIdentity('registry', join(root, 'registry.json'));
    return { lockRoot, id, file: join(lockRoot, lockFileName(id)) };
  }

  it('takes over a lock whose holder is dead', () => {
    const { lockRoot, id, file } = setup();
    acquireLocks([id], { lockRoot }).release();
    writeFileSync(file, lockBody(deadPid()));
    const locks = acquireLocks([id], { lockRoot, timeoutMs: 2000 });
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).pid, process.pid);
    locks.release();
    assert.equal(existsSync(file), false);
  });

  it('does not take a live lock that replaced the dead one between the read and the pid check', () => {
    const { lockRoot, id, file } = setup();
    acquireLocks([id], { lockRoot }).release();
    const gone = deadPid();
    const live = lockBody(process.ppid);
    writeFileSync(file, lockBody(gone));
    // The holder read by the waiter releases and exits, and a live process
    // takes the lock, while the waiter is between its read and its pid check.
    process.kill = (pid, sig) => {
      if (sig === 0 && pid === gone) writeFileSync(file, live);
      return realKill.call(process, pid, sig);
    };
    assert.throws(() => acquireLocks([id], { lockRoot, timeoutMs: 200, pollMs: 10 }), { code: 'LOCK_TIMEOUT' });
    assert.equal(readFileSync(file, 'utf8'), live);
    assert.deepEqual(readdirSync(lockRoot), [lockFileName(id)]);
  });

  it('does not take a dead lock while a live thief holds the steal claim', () => {
    const { lockRoot, id, file } = setup();
    acquireLocks([id], { lockRoot }).release();
    const dead = lockBody(deadPid());
    writeFileSync(file, dead);
    // A live thief is between its re-read and its unlink: nobody else may touch the path.
    const claim = claimFile(file, dead, 1);
    writeFileSync(claim, String(process.ppid));
    assert.throws(() => acquireLocks([id], { lockRoot, timeoutMs: 200, pollMs: 10 }), { code: 'LOCK_TIMEOUT' });
    assert.equal(readFileSync(file, 'utf8'), dead);
    assert.equal(readFileSync(claim, 'utf8'), String(process.ppid));
  });

  it('a thief that died inside the steal claim does not block the others', () => {
    const { lockRoot, id, file } = setup();
    acquireLocks([id], { lockRoot }).release();
    const dead = lockBody(deadPid());
    writeFileSync(file, dead);
    writeFileSync(claimFile(file, dead, 1), String(deadPid()));
    const locks = acquireLocks([id], { lockRoot, timeoutMs: 2000 });
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).pid, process.pid);
    assert.deepEqual(readdirSync(lockRoot), [lockFileName(id)]);
    locks.release();
    assert.equal(existsSync(file), false);
  });

  it('a steal claim is never visible without the pid of its thief', () => {
    const { lockRoot, id, file } = setup();
    acquireLocks([id], { lockRoot }).release();
    writeFileSync(file, lockBody(deadPid()));
    // Before every fs call the lock makes, look at the claims on disk: an empty
    // one would have to be judged by age, and a thief suspended for that long
    // would be taken for dead while it still works on the lock.
    const seen = [];
    const names = ['openSync', 'writeSync', 'closeSync', 'linkSync', 'writeFileSync', 'unlinkSync', 'readFileSync', 'readdirSync'];
    const real = Object.fromEntries(names.map((n) => [n, fs[n]]));
    const look = () => {
      for (const name of real.readdirSync(lockRoot)) {
        if (!name.endsWith('.steal')) continue;
        try { seen.push(real.readFileSync(join(lockRoot, name), 'utf8')); } catch { /* gone */ }
      }
    };
    for (const n of names) fs[n] = (...args) => { look(); return real[n](...args); };
    syncBuiltinESMExports();
    let locks;
    try {
      locks = acquireLocks([id], { lockRoot, timeoutMs: 2000 });
    } finally {
      Object.assign(fs, real);
      syncBuiltinESMExports();
    }
    locks.release();
    assert.ok(seen.length > 0, 'the steal went through a claim');
    assert.deepEqual([...new Set(seen)], [String(process.pid)]);
  });

  it('release sweeps claims and temp files that crashed thieves left', () => {
    const { lockRoot, id, file } = setup();
    acquireLocks([id], { lockRoot }).release();
    // Thieves that died after removing older generations, before their cleanup.
    const leftovers = [1, 2, 3].map((k) => claimFile(file, lockBody(deadPid()), k));
    for (const claim of leftovers) writeFileSync(claim, String(deadPid()));
    const deadTmp = `${file}.${deadPid()}.0badc0de.tmp`;
    const liveTmp = `${file}.${process.ppid}.0badc0de.tmp`;
    writeFileSync(deadTmp, String(deadPid()));
    writeFileSync(liveTmp, String(process.ppid));
    acquireLocks([id], { lockRoot }).release();
    assert.deepEqual(readdirSync(lockRoot), [liveTmp.slice(lockRoot.length + 1)]);
  });

  it('release leaves a lock taken by another acquisition of the same pid', () => {
    const { lockRoot, id, file } = setup();
    const locks = acquireLocks([id], { lockRoot });
    // The path now holds another acquisition's lock with our pid but another nonce.
    const other = JSON.stringify({ pid: process.pid, nonce: 'other', identity: id }) + '\n';
    writeFileSync(file, other);
    locks.release();
    assert.equal(readFileSync(file, 'utf8'), other);
  });

  it('release leaves a lock file it cannot read as its own', () => {
    const { lockRoot, id, file } = setup();
    const locks = acquireLocks([id], { lockRoot });
    // Another holder, still writing its payload, owns the path now.
    writeFileSync(file, '');
    locks.release();
    assert.equal(existsSync(file), true);
  });
});
