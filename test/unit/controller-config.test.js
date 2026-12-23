import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG, validateConfig, configRevision, executionBlockers } from '../../lib/config/registry.js';
import { assertHumanActor, buildIntent, isAllowedBranch, isSafeRemoteUrl } from '../../lib/domain/intents.js';

const repo = {
  id: 'demo', fullName: 'owner/repo', baseBranch: 'dev', allowedCommands: ['test'], workspaceDir: '/controller/checkout/demo',
  filePolicy: { deny: ['.github/workflows/**'], maxChangedFiles: 10, maxBytes: 1000000 },
};

test('default configuration is disabled, fail-closed and reports every execution blocker', () => {
  const config = validateConfig({});
  assert.equal(config.enabled, false);
  assert.deepEqual(config.runtime.acceptedFingerprints, []);
  assert.equal(config.scheduler.autoClaim, false);
  assert.equal(config.issueIntake.enabled, false);
  assert.equal(config.issueIntake.mode, 'review');
  assert.equal(config.publish.autoMerge, false);
  assert.deepEqual(executionBlockers(config), [
    'config_disabled', 'no_accepted_runtime_fingerprint', 'external_isolation_not_configured',
  ]);
  assert.equal(configRevision(config).length, 64);
});

test('configuration rejects unknown fields and every unsafe weakening', () => {
  const bad = [
    [{ unknown: true }, /unknown configuration field/],
    [{ scheduler: { autoClaim: 'yes' } }, /autoClaim/],
    [{ scheduler: { maxPerRepository: 2 } }, /maxPerRepository/],
    [{ issueIntake: { mode: 'auto-reply' } }, /review|automatic replies/],
    [{ issueIntake: { intervalMs: 10 } }, /intervalMs/],
    [{ issueIntake: { limit: 101 } }, /limit/],
    [{ publish: { autoMerge: true } }, /auto merge|automatic merge/],
    [{ publish: { requireApproval: false } }, /approval/],
    [{ runtime: { requireTrusted: false } }, /requireTrusted/],
    [{ runtime: { acceptedFingerprints: ['ABC'] } }, /SHA-256/],
    [{ isolation: { network: 'allow' } }, /network must remain deny/],
    [{ isolation: { privateHome: false } }, /privateHome/],
    [{ isolation: { processTreeKill: false } }, /processTreeKill/],
    [{ workspace: { mode: 'live-checkout' } }, /source-export/],
    [{ review: { workspace: 'controller-checkout' } }, /disposable-copy/],
    [{ runner: { commandMode: 'direct' } }, /brokered/],
    [{ github: { credentialSource: 'inherit-worker-env' } }, /gh-controller/],
    [{ enabled: true, runtime: { mode: 'purge-compatible' }, isolation: { backend: null } }, /external isolation backend/],
    [{ repositories: [{ ...repo, baseBranch: '-evil' }] }, /baseBranch/],
    [{ repositories: [{ ...repo, workspaceDir: 'relative/path' }] }, /workspaceDir/],
    [{ repositories: [{ ...repo, extra: true }] }, /unknown configuration field/],
  ];
  for (const [input, pattern] of bad) assert.throws(() => validateConfig(input), pattern, JSON.stringify(input));
  const optIn = validateConfig({ scheduler: { autoClaim: true }, publish: { autoClose: true } });
  assert.equal(optIn.scheduler.autoClaim, true);
  assert.equal(optIn.publish.autoClose, true);
  assert.equal(optIn.publish.autoMerge, false);
});

test('documented partial issue intake keeps nested defaults and execution disabled', () => {
  const config = validateConfig({
    schemaVersion: 1,
    repositories: [{ ...repo, allowedCommands: [] }],
    scheduler: { autoClaim: false },
    issueIntake: { enabled: true, mode: 'review', intervalMs: 60000, limit: 100 },
  });
  assert.equal(config.scheduler.maxConcurrent, 1);
  assert.equal(config.scheduler.leaseMs, 120000);
  assert.equal(config.issueIntake.enabled, true);
  assert.equal(config.enabled, false);
  assert.equal(config.isolation.backend, null);
  assert.deepEqual(config.runtime.acceptedFingerprints, []);
});

test('human actor guard rejects models, bots, issues and comments as approvers', () => {
  for (const actor of ['assistant:model', 'model', 'agent/worker', 'issue:123', 'comment-bot']) {
    assert.throws(() => assertHumanActor(actor), { code: 'model_cannot_authorize' }, actor);
  }
  assert.equal(assertHumanActor('  maintainer-alice  '), 'maintainer-alice');
});

test('approval intents bind exact SHA, branch namespace and merge method', () => {
  const sha = 'a'.repeat(40);
  const built = buildIntent('merge', { taskId: 't-1', repoId: 'demo', fullName: 'owner/repo', baseBranch: 'dev', candidateSha: sha, policyRevision: 'policy-v1', configRevision: 'c'.repeat(64), branch: 'dga/t-1/fix', mergeMethod: 'squash' }, '2026-01-01T00:00:00.000Z');
  assert.equal(built.intent.action, 'merge');
  assert.equal(built.intentHash.length, 64);
  assert.throws(() => buildIntent('push', { taskId: 't-1', repoId: 'demo', fullName: 'owner/repo', baseBranch: 'dev', candidateSha: 'main', policyRevision: 'p', configRevision: 'c', branch: 'dga/t-1/fix' }, '2026-01-01T00:00:00.000Z'), { code: 'candidate_sha_required' });
  assert.equal(isAllowedBranch('dga/t-1/fix', 't-1', 'dev'), true);
  assert.equal(isAllowedBranch('main', 't-1', 'dev'), false);
  assert.equal(isSafeRemoteUrl('https://github.com/owner/repo'), true);
  assert.equal(isSafeRemoteUrl('file:///tmp/repo'), false);
});
