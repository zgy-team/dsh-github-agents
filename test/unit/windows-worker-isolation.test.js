import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WindowsWorkerIsolation } from '../../lib/isolation/windows-worker-isolation.js';
import { workerLaunchDigest } from '../../lib/security/launch-digest.js';
import { privateWorkerEnvironment } from '../../lib/security/windows-environment.js';

const projectRoot = fileURLToPath(new URL('../../', import.meta.url));

async function fixture(t, { omitResponse = false, omitDisposeResponse = false, failed = false, preparing = false, artifactLink = false, failedBeforeLaunch = false } = {}) {
  await mkdir(path.join(projectRoot, '.attic', 'unit'), { recursive: true });
  const base = await mkdtemp(path.join(projectRoot, '.attic', 'unit', 'isolation-adapter-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const helperPath = path.join(base, 'fixture-native.exe');
  await writeFile(helperPath, 'synthetic executable, not a native security implementation');
  const calls = [];
  const spawnImpl = (executable, argv, options) => {
    calls.push({ executable, argv, options });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 4242;
    child.exitCode = null;
    child.signalCode = null;
    child.kill = () => {
      if (child.exitCode === null) {
        child.exitCode = 1;
        process.nextTick(() => child.emit('close', 1, null));
      }
      return true;
    };
    process.nextTick(async () => {
      try {
        const [operation, inputPath, responsePath] = argv;
        const input = JSON.parse(await readFile(inputPath, 'utf8'));
        const state = {
          WorkerId: input.WorkerId,
          UserName: 'synthetic-user',
          UserSid: failedBeforeLaunch ? null : 'S-1-5-21-0-0-0-1000',
          JobName: 'synthetic-job',
          State: failedBeforeLaunch ? 'failed' : failed ? 'reconcile' : preparing ? 'preparing' : 'stopped',
          ProcessId: preparing || failedBeforeLaunch ? 0 : 4343,
          ExitCode: failed || preparing || failedBeforeLaunch ? null : 0,
          StartedAt: preparing || failedBeforeLaunch ? null : '2026-12-04T00:00:00.000Z',
          TreeStopped: !failed && !preparing,
          NetworkRuleNames: ['out', 'in', 'wfp:1', 'wfp:2', 'wfp:3', 'wfp:4'],
          NetworkPolicy: 'deny',
          ActiveNetworkFilters: [],
          DescendantsAtExit: [],
          RemainingProcessIds: [],
          IsolationRevision: 'windows-user-wfp-firewall-job-v2',
          Error: failedBeforeLaunch ? 'synthetic account creation failed' : failed ? 'synthetic failure' : null,
        };
        if (operation === 'run' && !failedBeforeLaunch) {
          await mkdir(path.join(input.Root, 'logs'), { recursive: true });
          await writeFile(input.StdoutPath, 'synthetic output');
          if (artifactLink) {
            const target = path.join(base, 'controller', 'synthetic-output.txt');
            await writeFile(target, 'synthetic outside worker output');
            await rm(input.StdoutPath);
            await symlink(target, input.StdoutPath);
          }
          await writeFile(input.StderrPath, '');
        }
        if (operation === 'run') {
          await writeFile(input.StatePath, JSON.stringify(state));
          if (omitResponse) {
            child.emit('close', 1, null);
            return;
          }
        }
        if (operation === 'run' && preparing) return;
        if (operation === 'stop' && preparing) {
          await writeFile(responsePath, JSON.stringify(state));
          child.emit('close', 1, null);
          return;
        }
        if (operation === 'query' && preparing && argv[3] === 'helper-stopped') {
          state.TreeStopped = true;
          state.State = 'stopped';
        }
        if (operation === 'dispose') state.State = 'disposed';
        if (operation === 'stop') state.StopReason = 'controller-request';
        if (operation === 'dispose' && omitDisposeResponse) {
          child.emit('close', 1, null);
          return;
        }
        await writeFile(responsePath, JSON.stringify(state));
        child.emit('close', 0, null);
      } catch (error) {
        child.emit('error', error);
      }
    });
    return child;
  };
  const isolation = await new WindowsWorkerIsolation({ helperPath, spawnImpl, now: () => new Date('2026-12-04T00:00:00.000Z') }).initialize();
  const worker = await isolation.prepare({ root: path.join(base, 'worker'), stateDirectory: path.join(base, 'controller') });
  const request = {
    executable: process.execPath,
    argv: ['--fixed', 'with space', 'quote";not-a-shell'],
    cwd: worker.root,
    env: { SystemRoot: 'C:\\Windows', SYNTHETIC: 'not-a-real-credential' },
    input: 'synthetic task',
    timeoutMs: 20000,
  };
  return { isolation, worker, request, calls, helperPath };
}

test('default helper resolves from the repository native directory', { skip: process.platform !== 'win32' }, () => {
  const adapter = new WindowsWorkerIsolation();
  assert.equal(adapter.helperPath, path.join(projectRoot, 'native', 'windows', 'bin', 'dga-worker-native.exe'));
});

test('adapter binds the complete launch contract and exposes no environment values', { skip: process.platform !== 'win32' }, async (t) => {
  const { isolation, worker, request, calls, helperPath } = await fixture(t);
  const result = await worker.run(request);
  assert.equal(result.process.exitCode, 0);
  assert.equal(result.stopEvidence.treeStopped, true);
  assert.equal(result.helper.executable, helperPath);
  assert.deepEqual(calls[0].argv.slice(0, 1), ['run']);
  assert.equal(calls[0].options.shell, false);
  assert.deepEqual(result.launch.argv, request.argv);
  assert.match(result.launch.launchDigest, /^[0-9a-f]{64}$/);
  const nativeRequest = JSON.parse(await readFile(calls[0].argv[1], 'utf8'));
  assert.equal(nativeRequest.TimeoutMs, request.timeoutMs + 5000);
  const environment = privateWorkerEnvironment(worker, request.env, hostname());
  assert.equal(nativeRequest.Environment.DSH_HOME, path.join(worker.root, 'home', '.dsh'));
  assert.deepEqual(nativeRequest.Environment, environment);
  assert.equal(nativeRequest.Environment.DGA_WORKER_SID, undefined);
  assert.equal(result.launch.launchDigest, workerLaunchDigest({ ...request, env: environment }));
  assert.deepEqual(result.launch.environmentKeys, Object.keys(environment).sort());
  assert.equal(JSON.stringify(result.launch).includes('not-a-real-credential'), false);
  await assert.rejects(() => worker.run(request), { code: 'worker_already_started' });
  const disposed = await worker.dispose();
  assert.equal(disposed.state, 'disposed');
  assert.equal(isolation.workers.size, 0);
});

test('adapter rejects inconsistent digest, unsafe executable and invalid environment', { skip: process.platform !== 'win32' }, async (t) => {
  const { worker, request, calls } = await fixture(t);
  await assert.rejects(() => worker.run({ ...request, launchDigest: '0'.repeat(64) }), { code: 'invalid_worker_request' });
  await assert.rejects(() => worker.run({ ...request, executable: 'C:\\fixture.cmd' }), { code: 'unsafe_launcher' });
  await assert.rejects(() => worker.run({ ...request, argv: ['bad\0value'] }), { code: 'invalid_worker_request' });
  await assert.rejects(() => worker.run({ ...request, env: { 'BAD=NAME': 'x' } }), { code: 'invalid_worker_request' });
  await assert.rejects(() => worker.run({ ...request, timeoutMs: 0 }), { code: 'invalid_worker_request' });
  assert.equal(calls.length, 0);
});

test('native reconcile state is retained and never converted to exit zero', { skip: process.platform !== 'win32' }, async (t) => {
  const { worker, request } = await fixture(t, { failed: true });
  const result = await worker.run(request);
  assert.equal(result.state, 'reconcile');
  assert.equal(result.process.exitCode, null);
  assert.equal(result.stopEvidence.treeStopped, false);
  assert.equal(result.error, 'synthetic failure');
});

test('native account-creation failure is preserved without reading a missing worker root', { skip: process.platform !== 'win32' }, async (t) => {
  const { worker, request } = await fixture(t, { failedBeforeLaunch: true });
  const result = await worker.run(request);
  assert.equal(result.state, 'failed');
  assert.equal(result.error, 'synthetic account creation failed');
  assert.equal(result.process.exitCode, null);
  assert.equal(result.outputCollected, false);
  assert.equal(result.stdout, '');
  assert.equal(result.stopEvidence.treeStopped, true);
  assert.equal((await worker.dispose()).state, 'disposed');
});

test('missing helper response preserves state and requests real reconciliation', { skip: process.platform !== 'win32' }, async (t) => {
  const { worker, request } = await fixture(t, { omitResponse: true });
  await assert.rejects(() => worker.run(request), (error) => {
    assert.equal(error.code, 'isolation_evidence_unavailable');
    assert.match(error.details.statePath, /state\.json$/);
    assert.equal(error.details.reconciliation.stopEvidence.treeStopped, true);
    assert.equal(error.details.reconciliation.network.activeFilters.length, 0);
    return true;
  });
});

test('preparing cancellation terminates the helper and reconciles without claiming task success', { skip: process.platform !== 'win32' }, async (t) => {
  const { worker, request, calls } = await fixture(t, { preparing: true });
  const running = assert.rejects(() => worker.run(request), { code: 'isolation_evidence_unavailable' });
  const stopped = await worker.stop();
  assert.equal(stopped.treeStopped, true);
  await running;
  assert.equal(calls.some((call) => call.argv[0] === 'query' && call.argv[3] === 'helper-stopped'), true);
  assert.equal((await worker.dispose()).state, 'disposed');
});

test('missing disposal evidence is explicit and retryable', { skip: process.platform !== 'win32' }, async (t) => {
  const { isolation, worker, request } = await fixture(t, { omitDisposeResponse: true });
  await worker.run(request);
  await assert.rejects(() => worker.dispose(), { code: 'isolation_evidence_unavailable' });
  assert.equal(isolation.workers.has(worker.workerId), true);
});

test('controller refuses a worker output symlink instead of collecting its target', { skip: process.platform !== 'win32' }, async (t) => {
  const { isolation, worker, request } = await fixture(t, { artifactLink: true });
  await assert.rejects(() => worker.run(request), (error) => {
    assert.equal(error.code, 'unsafe_worker_artifact');
    assert.equal(String(error.message).includes('synthetic outside worker output'), false);
    return true;
  });
  assert.equal(isolation.workers.get(worker.workerId).lastResult, null);
});

test('native helper replacement is rejected before any process invocation', { skip: process.platform !== 'win32' }, async (t) => {
  const { isolation, worker, request, helperPath, calls } = await fixture(t);
  await writeFile(helperPath, 'changed helper');
  await assert.rejects(() => worker.run(request), { code: 'blocked_isolation_integrity' });
  assert.equal(calls.length, 0);
  assert.equal(isolation.workers.get(worker.workerId).lastResult, null);
});

test('overlong native paths are rejected before any helper or OS identity is created', { skip: process.platform !== 'win32' }, async (t) => {
  const { isolation, worker, calls } = await fixture(t);
  await assert.rejects(() => isolation.prepare({ root: path.join(worker.root, 'r'.repeat(201)), stateDirectory: path.join(worker.root, '..', 'other-controller') }), { code: 'isolation_path_too_long' });
  await assert.rejects(() => isolation.prepare({ root: path.join(worker.root, '..', 'other-worker'), stateDirectory: path.join(worker.root, '..', 's'.repeat(161)) }), { code: 'isolation_path_too_long' });
  assert.equal(calls.length, 0);
});
