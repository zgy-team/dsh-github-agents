import test from 'node:test';
import assert from 'node:assert/strict';
import { WORKER_LAUNCH_CONTRACT_REVISION, workerLaunchDigest } from '../../lib/security/launch-digest.js';

function request(value = 'first') {
  return {
    executable: 'T:\\synthetic\\tool.exe',
    argv: ['--fixed', 'with space'],
    cwd: 'T:\\synthetic\\workspace',
    env: { PATH: 'C:\\Windows\\System32', SYNTHETIC: value },
    timeoutMs: 15000,
  };
}

test('launch digest binds environment values without exposing them', () => {
  const first = workerLaunchDigest(request());
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.notEqual(first, workerLaunchDigest(request('second')));
  assert.notEqual(first, workerLaunchDigest({ ...request(), timeoutMs: 15001 }));
  assert.equal(first, workerLaunchDigest({ ...request(), env: { synthetic: 'first', path: 'C:\\Windows\\System32' } }));
  assert.equal(WORKER_LAUNCH_CONTRACT_REVISION, 'windows-isolated-argv-v1');
});

test('launch digest rejects ambiguous or unsafe environment', () => {
  assert.throws(() => workerLaunchDigest({ ...request(), env: { PATH: 'one', Path: 'two' } }), { code: 'invalid_environment' });
  assert.throws(() => workerLaunchDigest({ ...request(), env: { 'BAD=NAME': 'value' } }), { code: 'invalid_environment' });
  assert.throws(() => workerLaunchDigest({ ...request(), env: { SYNTHETIC: 'bad\0value' } }), { code: 'invalid_environment' });
});
