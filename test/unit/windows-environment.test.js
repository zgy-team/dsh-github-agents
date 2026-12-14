import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { privateWorkerEnvironment } from '../../lib/security/windows-environment.js';

const worker = { workerId: '01234567-89ab-4cde-8fab-0123456789ab', root: 'T:\\synthetic-worker' };

test('private environment fixes paths and deterministic identity without inheriting credentials', { skip: process.platform !== 'win32' }, () => {
  const environment = privateWorkerEnvironment(worker, {
    Path: 'C:\\Windows\\System32',
    SYNTHETIC: 'not-a-credential',
  }, 'SYNTHETIC-MACHINE');
  assert.equal(environment.Path, 'C:\\Windows\\System32');
  assert.equal(environment.SYNTHETIC, 'not-a-credential');
  assert.equal(environment.GH_TOKEN, undefined);
  assert.equal(environment.USERNAME, 'dga-0123456789ab4cde');
  assert.equal(environment.USERDOMAIN, 'SYNTHETIC-MACHINE');
  assert.equal(environment.HOME, path.join(worker.root, 'home'));
  assert.equal(environment.USERPROFILE, environment.HOME);
  assert.equal(environment.DSH_HOME, path.join(worker.root, 'home', '.dsh'));
  assert.equal(environment.TEMP, path.join(worker.root, 'tmp'));
  assert.equal(environment.DGA_WORKER_SID, undefined);
});

test('private environment rejects conflicting reserved values without changing caller-owned input', { skip: process.platform !== 'win32' }, () => {
  const values = { home: 'C:\\controller', PATH: 'C:\\Windows\\System32' };
  assert.throws(() => privateWorkerEnvironment(worker, values, 'SYNTHETIC-MACHINE'), { code: 'reserved_worker_environment' });
  assert.deepEqual(values, { home: 'C:\\controller', PATH: 'C:\\Windows\\System32' });
  const matching = privateWorkerEnvironment(worker, { DSH_HOME: 'T:\\synthetic-worker\\home\\.dsh' }, 'SYNTHETIC-MACHINE');
  assert.equal(matching.DSH_HOME, 'T:\\synthetic-worker\\home\\.dsh');
});
