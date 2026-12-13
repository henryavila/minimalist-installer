import { describe, it, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { acquireLocks, resourceIdentity, lockFileName } from '../src/lock.js';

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

  it('release leaves a lock file it cannot read as its own', () => {
    const { lockRoot, id, file } = setup();
    const locks = acquireLocks([id], { lockRoot });
    // Another holder, still writing its payload, owns the path now.
    writeFileSync(file, '');
    locks.release();
    assert.equal(existsSync(file), true);
  });
});
