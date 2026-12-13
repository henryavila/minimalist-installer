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

// Run fn with fs functions replaced (hooks map name -> real => replacement).
function withFs(hooks, fn) {
  const real = Object.fromEntries(Object.keys(hooks).map((n) => [n, fs[n]]));
  for (const [n, make] of Object.entries(hooks)) fs[n] = make(real[n]);
  syncBuiltinESMExports();
  try {
    return fn();
  } finally {
    Object.assign(fs, real);
    syncBuiltinESMExports();
  }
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

  it('a steal claim is born only by linking a file that already holds the pid', () => {
    const { lockRoot, id, file } = setup();
    acquireLocks([id], { lockRoot }).release();
    writeFileSync(file, lockBody(deadPid()));
    // Any other way to create the claim has a window where it exists empty, and
    // a thief stalled in that window would be taken for dead by the others.
    const creators = ['openSync', 'writeFileSync', 'appendFileSync', 'copyFileSync', 'renameSync', 'symlinkSync', 'cpSync', 'createWriteStream'];
    const direct = [];
    const linked = [];
    const hooks = Object.fromEntries(creators.map((n) => [n, (real) => (...args) => {
      if (args.some((a) => typeof a === 'string' && a.endsWith('.steal'))) direct.push(n);
      return real(...args);
    }]));
    hooks.linkSync = (real) => (src, dst) => {
      if (String(dst).endsWith('.steal')) linked.push(fs.readFileSync(src, 'utf8'));
      return real(src, dst);
    };
    const locks = withFs(hooks, () => acquireLocks([id], { lockRoot, timeoutMs: 2000 }));
    locks.release();
    assert.deepEqual(direct, []);
    assert.deepEqual(linked, [String(process.pid)]);
  });

  it('a temp file whose write fails is removed', () => {
    const { lockRoot, id, file } = setup();
    acquireLocks([id], { lockRoot }).release();
    writeFileSync(file, lockBody(deadPid()));
    // The disk fills up after each private file is created.
    const enospc = () => Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    assert.throws(() => withFs({
      writeFileSync: (real) => (path, data, opts) => {
        if (!String(path).startsWith(lockRoot)) return real(path, data, opts);
        real(path, '', opts);
        throw enospc();
      },
    }, () => acquireLocks([id], { lockRoot, timeoutMs: 200, pollMs: 10 })));
    assert.deepEqual(readdirSync(lockRoot).filter((n) => n.endsWith('.tmp')), []);
  });

  it('a short write never leaves a lock that its own release refuses', () => {
    const { lockRoot, id } = setup();
    // Every write to a lock file silently drops its last byte.
    const short = (data) => (typeof data === 'string' ? data.slice(0, -1) : data);
    try {
      withFs({
        writeSync: (real) => (fd, data, ...rest) => real(fd, short(data), ...rest),
        writeFileSync: (real) => (path, data, opts) => real(path, String(path).startsWith(lockRoot) ? short(data) : data, opts),
      }, () => acquireLocks([id], { lockRoot, timeoutMs: 200 })).release();
    } catch { /* refusing to hold a lock it could not write whole is fine */ }
    const locks = acquireLocks([id], { lockRoot, timeoutMs: 300 });
    locks.release();
    assert.deepEqual(readdirSync(lockRoot), []);
  });

  it('a holder that dies while creating the lock does not block the others', () => {
    const { lockRoot, id } = setup();
    // The child is killed right after the first file it creates under lockRoot
    // appears, before anything is written into it.
    const child = `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
      const die = () => process.kill(process.pid, 'SIGKILL');
      const rfs = fs.writeFileSync;
      fs.writeSync = () => die();
      fs.writeFileSync = (p, d, o) => { rfs(p, '', o); die(); };
      syncBuiltinESMExports();
      const { acquireLocks } = await import(${JSON.stringify(new URL('../src/lock.js', import.meta.url).href)});
      acquireLocks([${JSON.stringify(id)}], { lockRoot: ${JSON.stringify(lockRoot)} });`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', child]);
    assert.equal(r.signal, 'SIGKILL');
    assert.ok(readdirSync(lockRoot).length > 0, 'the child left a file behind');
    const locks = acquireLocks([id], { lockRoot, timeoutMs: 2000 });
    locks.release();
    assert.deepEqual(readdirSync(lockRoot), []);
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
