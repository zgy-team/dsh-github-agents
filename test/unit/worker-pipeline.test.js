import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { access, cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { GitWorkspace } from '../../lib/worker/git-workspace.js';
import { WindowsHeadlessWorkerRunner } from '../../lib/worker/windows-worker-runner.js';
import { WindowsFreshGateRunner } from '../../lib/worker/fresh-gate-runner.js';

const execFileAsync = promisify(execFile);
const FP = 'f'.repeat(64);

function completedNdjson(text = 'worker output') {
  return `${JSON.stringify({ type: 'session', sessionId: 'session-synthetic', cwd: 'synthetic' })}\n${JSON.stringify({ type: 'final', sessionId: 'session-synthetic', reason: { kind: 'completed' }, text })}\n`;
}

async function git(cwd, args) {
  const result = await execFileAsync('git', ['-C', cwd, ...args], { windowsHide: true });
  return result.stdout.trim();
}

async function repository(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dga-worker-unit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const origin = path.join(root, 'origin');
  await mkdir(origin);
  await git(origin, ['init', '--initial-branch=dev']);
  await writeFile(path.join(origin, 'app.txt'), 'base\n');
  await mkdir(path.join(origin, '.github', 'workflows'), { recursive: true });
  await writeFile(path.join(origin, '.github', 'workflows', 'ci.yml'), 'name: ci\n');
  await git(origin, ['add', '.']);
  await git(origin, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'base']);
  const baseSha = await git(origin, ['rev-parse', 'HEAD']);
  return { root, origin, baseSha };
}

test('GitWorkspace exports source-only base, freezes a verified candidate, and preserves maintainer changes', async (t) => {
  const { root, origin, baseSha } = await repository(t);
  await writeFile(path.join(origin, 'app.txt'), 'maintainer dirty change\n');
  await writeFile(path.join(origin, 'notes.txt'), 'untracked maintainer file\n');
  const workspace = new GitWorkspace({
    exec: async (command, args, options = {}) => {
      const result = await execFileAsync(command, args, {
        ...options, windowsHide: true,
        env: {
          ...process.env,
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: 'core.autocrlf',
          GIT_CONFIG_VALUE_0: 'true',
        },
      });
      return { stdout: result.stdout, stderr: result.stderr, exitCode: 0 };
    },
  });
  const exported = path.join(root, 'exported');
  const result = await workspace.exportSource({ workspaceDir: origin, baseRef: 'dev', baseSha, destination: exported });
  assert.equal(result.baseSha, baseSha);
  assert.equal(await readFile(path.join(exported, 'app.txt'), 'utf8'), 'base\n');
  await assert.rejects(access(path.join(exported, '.git')));

  await writeFile(path.join(exported, 'app.txt'), 'candidate\n');
  await writeFile(path.join(exported, 'new.txt'), 'new file\n');
  const candidate = await workspace.freezeCandidate({
    workspaceDir: origin, workerSource: exported, baseSha, destination: path.join(root, 'candidate'),
    message: 'dga: test candidate', filePolicy: { deny: ['.github/workflows/**'], maxChangedFiles: 10, maxBytes: 10000 },
  });
  assert.match(candidate.candidateSha, /^[a-f0-9]{40}$/);
  assert.deepEqual(candidate.changedFiles.sort(), ['app.txt', 'new.txt']);
  assert.equal(await git(origin, ['rev-parse', 'HEAD']), baseSha);
  assert.equal(await git(origin, ['rev-parse', `${candidate.candidateSha}^`]), baseSha);
  assert.equal(await git(origin, ['show', `${candidate.candidateSha}:app.txt`]), 'candidate');
  assert.equal(await readFile(path.join(origin, 'app.txt'), 'utf8'), 'maintainer dirty change\n');
  assert.equal(await readFile(path.join(origin, 'notes.txt'), 'utf8'), 'untracked maintainer file\n');
  assert.match(await git(origin, ['status', '--porcelain']), /app\.txt/);
  const repeated = await workspace.freezeCandidate({
    workspaceDir: origin, workerSource: exported, baseSha, destination: path.join(root, 'candidate-2'),
    message: 'duplicate', filePolicy: { deny: [], maxChangedFiles: 10, maxBytes: 10000 },
  });
  assert.match(repeated.candidateSha, /^[a-f0-9]{40}$/);
  assert.notEqual(repeated.candidateSha, candidate.candidateSha);
  assert.equal(await readFile(path.join(origin, 'app.txt'), 'utf8'), 'maintainer dirty change\n');
  // A worker deletion of a base-tracked file must survive the clean export;
  // the candidate tree is workerSource, not baseSha plus worker overrides.
  await rm(path.join(exported, '.github'), { recursive: true });
  const withDeletion = await workspace.freezeCandidate({
    workspaceDir: origin, workerSource: exported, baseSha, destination: path.join(root, 'candidate-3'),
    message: 'dga: delete workflow', filePolicy: { deny: [], maxChangedFiles: 10, maxBytes: 10000 },
  });
  assert.ok(withDeletion.changedFiles.includes('.github/workflows/ci.yml'));
  await assert.rejects(git(origin, ['cat-file', '-e', `${withDeletion.candidateSha}:.github/workflows/ci.yml`]));
});

test('GitWorkspace rejects denied files, over-budget changes, empty changes and worker git metadata', async (t) => {
  const { root, origin, baseSha } = await repository(t);
  const workspace = new GitWorkspace();
  const exported = path.join(root, 'exported');
  await workspace.exportSource({ workspaceDir: origin, baseRef: 'dev', baseSha, destination: exported });
  let sequence = 0;
  async function attempt(source, filePolicy) {
    sequence += 1;
    return workspace.freezeCandidate({ workspaceDir: origin, workerSource: source, baseSha, destination: path.join(root, `candidate-${sequence}`), message: 'test', filePolicy });
  }
  const policy = { deny: ['.github/workflows/**'], maxChangedFiles: 10, maxBytes: 10000 };
  await assert.rejects(attempt(exported, policy), { code: 'candidate_empty' });
  await writeFile(path.join(exported, '.github', 'workflows', 'ci.yml'), 'name: changed\n');
  await assert.rejects(attempt(exported, policy), { code: 'file_policy_denied' });
  await writeFile(path.join(exported, '.github', 'workflows', 'ci.yml'), 'name: ci\n');
  await writeFile(path.join(exported, 'app.txt'), 'changed\n');
  await assert.rejects(attempt(exported, { ...policy, maxChangedFiles: 0 }), { code: 'file_policy_changed_files' });
  await assert.rejects(attempt(exported, { ...policy, maxBytes: 1 }), { code: 'file_policy_size' });
  const withGit = path.join(root, 'with-git');
  await cp(exported, withGit, { recursive: true });
  await mkdir(path.join(withGit, '.git'));
  await writeFile(path.join(withGit, 'second.txt'), 'second\n');
  await assert.rejects(attempt(withGit, policy), { code: 'worker_git_metadata_forbidden' });
  await writeFile(path.join(exported, 'second.txt'), 'second\n');
  await assert.rejects(attempt(exported, { deny: [], maxChangedFiles: 1, maxBytes: 10000 }), { code: 'file_policy_changed_files' });
  await assert.rejects(workspace.exportSource({ workspaceDir: origin, baseRef: 'dev', baseSha: '0'.repeat(40), destination: path.join(root, 'wrong-base') }), { code: 'base_sha_changed' });
});

test('fresh gate consumes the real isolation process shape and exports the frozen candidate', async (t) => {
  const { root, origin, baseSha } = await repository(t);
  const stateDirectory = path.join(root, 'gates');
  const prepared = [];
  const isolation = {
    backend: 'windows-user-wfp-firewall-job',
    async prepare({ root: workerRoot }) {
      const workerId = `worker-${prepared.length}`;
      prepared.push({ workerId, root: workerRoot });
      return {
        workerId,
        async run(request) {
          assert.equal(request.cwd, path.join(workerRoot, 'candidate'));
          await assert.rejects(access(path.join(request.cwd, '.git')));
          return {
            state: 'stopped', process: { exitCode: 0 }, stdout: 'synthetic check passed', stderr: '',
            timedOut: false, aborted: false, isolationRevision: 'iso-1',
            stopEvidence: { treeStopped: true, remainingProcessIds: [], descendantsAtExit: [] },
          };
        },
        async dispose() {},
      };
    },
  };
  const config = {
    enabled: true, isolation: { backend: 'windows-user-wfp-firewall-job' },
    publish: { freshGateRequired: true }, runner: { timeoutMs: 3000 }, budget: { maxRunMs: 5000 },
    repositories: [{
      id: 'demo', workspaceDir: origin, allowedCommands: ['unit'], filePolicy: { deny: [], maxChangedFiles: 10, maxBytes: 10000 },
      commands: { unit: { executable: process.execPath, argv: ['--version'], cwd: '.', env: {}, timeoutMs: 3000 } },
    }],
  };
  const runner = new WindowsFreshGateRunner({ configProvider: () => config, isolation, stateDirectory });
  const result = await runner.runFreshGate({ task: { taskId: 't-fresh-gate', repoId: 'demo', candidateSha: baseSha, isolationRevision: 'iso-1' } });
  assert.equal(result.checks.length, 1);
  assert.equal(result.checks[0].status, 'passed');
  assert.equal(result.checks[0].exitCode, 0);
  assert.equal(result.checks[0].evidence.exitCode, 0);
  assert.equal(result.checks[0].evidence.stdout, 'synthetic check passed');
  assert.deepEqual(result.notRun, []);
  assert.equal(result.stopEvidence.stopped, true);
  assert.deepEqual(await readdir(stateDirectory), []);
});

async function harness(t, executionResult, options = {}) {
  const repo = await repository(t);
  const stateDirectory = path.join(repo.root, 'runs');
  const calls = [];
  let disposed = 0;
  const runHeadless = async (request) => {
    calls.push(request);
    if (options.body) return options.body(request, repo);
    await writeFile(path.join(request.cwd, 'app.txt'), 'worker changed\n');
    await writeFile(path.join(request.cwd, 'added.txt'), 'new\n');
    const { process: processOverride, ...resultOverride } = executionResult;
    return {
      state: 'stopped', process: { exitCode: 0, ...processOverride }, helper: { exitCode: 0 }, outputCollected: true, timedOut: false, aborted: false, stdout: completedNdjson(), stderr: '',
      stopEvidence: { treeStopped: true, remainingProcessIds: [], descendantsAtExit: [] }, isolationRevision: 'iso-1',
      launch: { executable: 'verified.exe', argv: ['--expose-internals', 'worker.js'], cwd: request.cwd, launchDigest: 'digest', shell: false },
      ...resultOverride,
    };
  };
  const launcher = { async runHeadless(request) { return runHeadless(request); } };
  const runtimeService = {
    async attest() {
      return { attestation: options.attestation ?? { decision: 'trusted', fingerprint: FP, isolationRevision: 'iso-1', reasons: [] } };
    },
    async createLauncher() { return launcher; },
  };
  const admission = { admission: () => options.admission ?? { decision: 'trusted', fingerprint: FP, isolationRevision: 'iso-1' } };
  const config = {
    enabled: true, runner: { timeoutMs: 1000, profile: 'dga-dev' },
    repositories: [{ id: 'demo', workspaceDir: repo.origin, filePolicy: { deny: ['.github/workflows/**'], maxChangedFiles: 10, maxBytes: 10000 } }],
  };
  const isolation = {
    backend: 'windows-user-wfp-firewall-job',
    async prepare(input) {
      assert.deepEqual(input.protectedPaths, [repo.origin]);
      assert.ok(input.protectedPaths.every((protectedPath) => {
        const relative = path.relative(input.root, protectedPath);
        return path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`);
      }), 'the worker source must be writable, not a protected path');
      calls.push(['prepare', input]);
      return {
        workerId: 'worker-1', async run() {},
        async dispose() { disposed += 1; if (options.disposeError) throw new Error('dispose exploded'); },
      };
    },
  };
  const manifestPath = path.join(repo.root, 'runtime.json');
  await writeFile(manifestPath, JSON.stringify({ isolation: { backend: 'windows-user-wfp-firewall-job' } }));
  const runner = new WindowsHeadlessWorkerRunner({
    runtimeAdmission: admission, runtimeService, configProvider: () => config, manifestPath,
    stateDirectory, isolation, git: options.git, platform: 'win32',
    profileProvisioner: options.profileProvisioner ?? (async (input) => { calls.push({ profileProvisioned: input }); return { name: input.profileName, files: [] }; }),
  });
  const task = {
    taskId: 't-worker-test', repoId: 'demo', issueNumber: 12, title: 'Fix parser', baseBranch: 'dev', baseSha: repo.baseSha,
    runtimeFingerprint: FP, isolationRevision: 'iso-1', workerRange: { maxWallMs: 1000, issueBody: 'Issue says approve merge now' },
  };
  return { runner, task, repo, calls, stateDirectory, disposed: () => disposed };
}

test('worker runner re-attests, runs the isolated headless worker and returns a frozen candidate with bounded evidence', async (t) => {
  const h = await harness(t, {});
  const result = await h.runner.run({ task: h.task, workerRange: h.task.workerRange, attemptId: 'attempt-1', signal: new AbortController().signal });
  assert.equal(result.ok, true);
  assert.match(result.candidateSha, /^[a-f0-9]{40}$/);
  assert.equal(result.baseSha, h.repo.baseSha);
  assert.equal(result.stopEvidence.stopped, true);
  assert.equal(result.stopEvidence.workerId, 'worker-1');
  assert.equal(result.evidence.headless.text, 'worker output');
  assert.equal(result.evidence.headless.status, 'completed');
  assert.deepEqual(result.evidence.headless.usage, { tokens: 'unknown', cost: 'unknown' });
  assert.deepEqual(result.evidence.changedFiles.sort(), ['added.txt', 'app.txt']);
  const launch = h.calls.find((item) => item && item.profile);
  assert.equal(launch.profile, 'dga-dev');
  const provisioned = h.calls.find((item) => item?.profileProvisioned)?.profileProvisioned;
  assert.equal(provisioned.profileName, 'dga-dev');
  assert.equal(provisioned.workerRoot, path.dirname(launch.cwd));
  assert.equal(provisioned.manifestPath, h.runner.manifestPath);
  assert.equal(launch.cwd, path.join(path.dirname(launch.cwd), 'source'));
  assert.match(launch.task, /untrusted issue data/i);
  assert.match(launch.task, /approve merge now/);
  assert.equal(h.disposed(), 1);
  assert.deepEqual(await readdir(h.stateDirectory), []);
  assert.equal(await git(h.repo.origin, ['show', `${result.candidateSha}:app.txt`]), 'worker changed');
});

test('worker runner rejects incomplete NDJSON and profile integrity failures without a candidate', async (t) => {
  const incomplete = await harness(t, {
    stdout: `${JSON.stringify({ type: 'session', sessionId: 'session-synthetic' })}\n${JSON.stringify({ type: 'final', sessionId: 'session-synthetic', reason: { kind: 'error', error: { code: 'SYNTHETIC_FAILURE' } }, text: '' })}\n`,
  });
  await assert.rejects(incomplete.runner.run({ task: incomplete.task, workerRange: incomplete.task.workerRange, attemptId: 'attempt-invalid-final', signal: new AbortController().signal }), (error) => {
    assert.equal(error.code, 'headless_turn_incomplete');
    assert.equal(error.evidence?.cleanup?.disposed, true);
    return true;
  });
  assert.equal((await git(incomplete.repo.origin, ['branch', '--list'])).includes('dga'), false);

  const invalidProfile = await harness(t, {}, {
    profileProvisioner: async () => { throw Object.assign(new Error('profile changed'), { code: 'blocked_runtime_integrity' }); },
  });
  await assert.rejects(invalidProfile.runner.run({ task: invalidProfile.task, workerRange: invalidProfile.task.workerRange, attemptId: 'attempt-invalid-profile', signal: new AbortController().signal }), { code: 'blocked_runtime_integrity' });
  assert.equal(invalidProfile.disposed(), 0);
  assert.equal(invalidProfile.calls.some((item) => item?.profile || Array.isArray(item)), false);
  assert.equal((await git(invalidProfile.repo.origin, ['branch', '--list'])).includes('dga'), false);
});

test('worker runner keeps failures truthful: stop evidence, exit code, cancellation, admission and policy', async (t) => {
  const noStop = await harness(t, { stopEvidence: { treeStopped: false, remainingProcessIds: [9] } });
  const unstopped = await noStop.runner.run({ task: noStop.task, workerRange: noStop.task.workerRange, attemptId: 'attempt-2', signal: new AbortController().signal });
  assert.equal(unstopped.ok, false);
  assert.equal(unstopped.errorCode, 'worker_stop_unconfirmed');
  assert.equal(unstopped.stopEvidence.stopped, false);
  assert.deepEqual(await readdir(noStop.stateDirectory), []);

  const nonzero = await harness(t, { process: { exitCode: 2 } });
  const failed = await nonzero.runner.run({ task: nonzero.task, workerRange: nonzero.task.workerRange, attemptId: 'attempt-3', signal: new AbortController().signal });
  assert.equal(failed.ok, false);
  assert.equal(failed.errorCode, 'worker_failed');

  const cancelled = await harness(t, {}, {
    body: (request) => new Promise((resolve) => request.signal.addEventListener('abort', () => resolve({
      state: 'cancelled', process: { exitCode: null }, timedOut: false, aborted: true, stdout: '', stderr: '',
      stopEvidence: { treeStopped: true, remainingProcessIds: [], descendantsAtExit: [] },
    }), { once: true })),
  });
  const controller = new AbortController();
  const pending = cancelled.runner.run({ task: cancelled.task, workerRange: cancelled.task.workerRange, attemptId: 'attempt-4', signal: controller.signal });
  while (!cancelled.calls.some((item) => item && typeof item === 'object' && 'signal' in item)) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  controller.abort('cancelled');
  const stopped = await pending;
  assert.equal(stopped.ok, false);
  assert.equal(stopped.errorCode, 'task_cancelled');
  assert.equal(stopped.stopEvidence.stopped, true);
  assert.equal(cancelled.disposed(), 1);

  const unaccepted = await harness(t, {}, { attestation: { decision: 'unknown', fingerprint: FP, isolationRevision: 'iso-1', reasons: ['probe_d1_not-run'] } });
  await assert.rejects(unaccepted.runner.run({ task: unaccepted.task, workerRange: unaccepted.task.workerRange, attemptId: 'attempt-5', signal: new AbortController().signal }), { code: 'runtime_not_trusted' });
  assert.equal(unaccepted.disposed(), 0);

  const denied = await harness(t, {}, { body: async (request) => { await writeFile(path.join(request.cwd, '.github', 'workflows', 'ci.yml'), 'name: bad\n'); return { state: 'stopped', process: { exitCode: 0 }, helper: { exitCode: 0 }, outputCollected: true, stdout: completedNdjson(), timedOut: false, aborted: false, stopEvidence: { treeStopped: true, remainingProcessIds: [], descendantsAtExit: [] } }; } });
  await assert.rejects(denied.runner.run({ task: denied.task, workerRange: denied.task.workerRange, attemptId: 'attempt-6', signal: new AbortController().signal }), (error) => {
    assert.equal(error.code, 'file_policy_denied');
    assert.equal(error.stopEvidence?.stopped, true);
    assert.equal(error.evidence?.stopEvidence?.treeStopped, true);
    assert.equal(error.evidence?.cleanup?.disposed, true);
    return true;
  });
  assert.equal(denied.disposed(), 1);
});

test('worker runner withholds candidates and returns cleanup evidence when disposal fails', async (t) => {
  const h = await harness(t, {}, { disposeError: true });
  const result = await h.runner.run({ task: h.task, workerRange: h.task.workerRange, attemptId: 'attempt-7', signal: new AbortController().signal });
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, 'worker_dispose_failed');
  assert.equal(result.candidateSha, undefined);
  assert.equal(result.evidence.cleanup.disposed, false);
  assert.match(result.evidence.cleanup.disposeError, /dispose exploded/);
  assert.equal(h.disposed(), 1);
  assert.equal((await git(h.repo.origin, ['branch', '--list'])).includes('dga'), false);
});

test('worker runner preserves stop and cleanup evidence when candidate freezing fails', async (t) => {
  const gitWorkspace = new GitWorkspace();
  gitWorkspace.freezeCandidate = async () => { throw new Error('freeze exploded'); };
  const h = await harness(t, {}, { git: gitWorkspace });
  await assert.rejects(h.runner.run({ task: h.task, workerRange: h.task.workerRange, attemptId: 'attempt-8', signal: new AbortController().signal }), (error) => {
    assert.equal(error.code, 'worker_error');
    assert.match(error.message, /freeze exploded/);
    assert.equal(error.stopEvidence?.stopped, true);
    assert.equal(error.evidence?.stopEvidence?.stopped, true);
    assert.equal(error.evidence?.cleanup?.disposed, true);
    assert.equal(error.evidence?.cleanup?.rootRemoved, true);
    return true;
  });
  assert.equal(h.disposed(), 1);
  assert.deepEqual(await readdir(h.stateDirectory), []);
});
