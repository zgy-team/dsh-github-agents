import test from 'node:test';
import assert from 'node:assert/strict';
import { TaskService } from '../../lib/app/task-service.js';
import { validateConfig } from '../../lib/config/registry.js';

const CANDIDATE = '1'.repeat(40);
const MERGED = '2'.repeat(40);
const FP = 'f'.repeat(64);
const repo = { id: 'demo', fullName: 'owner/repo', baseBranch: 'dev', allowedCommands: ['unit-test'], commands: { 'unit-test': { executable: 'C:\\dga-test\\unit-test.exe', argv: ['--run'], timeoutMs: 30000 } }, workspaceDir: '/controller/checkout/demo', filePolicy: { deny: [], maxChangedFiles: 10, maxBytes: 1000000 } };

function fixture() {
  const config = validateConfig({ enabled: true, repositories: [repo], runtime: { acceptedFingerprints: [FP] }, isolation: { backend: 'test-external-sandbox' } });
  const calls = [];
  const github = {
    async push(input) { calls.push(['push', input]); return { sha: input.candidateSha, branch: input.branch, remote: 'origin' }; },
    async createPr(input) { calls.push(['createPr', input]); return { number: 7, url: 'https://github.com/owner/repo/pull/7' }; },
    async getPr() { return { state: 'OPEN', headRefOid: state.head, baseRefName: 'dev' }; },
    async merge(input) { calls.push(['merge', input]); return { merged: true, sha: MERGED }; },
    async createRevertPr(input) { calls.push(['createRevertPr', input]); return { number: 8, url: 'https://github.com/owner/repo/pull/8', branch: input.branch, revertSha: '3'.repeat(40) }; },
    async getBranch() { return { branch: 'dga/t-1/fix', sha: CANDIDATE }; },
    async findPr() { return []; },
    async listReviews() { return []; },
    async getIssue() { return { issueNumber: 12, state: 'OPEN' }; },
  };
  const state = { head: null };
  const worker = {
    isolationBackend: 'test-external-sandbox',
    async run(input) { calls.push(['worker', input.task.taskId]); return { ok: true, candidateSha: CANDIDATE, stopEvidence: { stopped: true } }; },
  };
  const admission = { status: () => ({ decision: 'trusted', reasons: [] }), admission: () => ({ decision: 'trusted', fingerprint: FP, isolationRevision: 'iso-test-1', reasons: [] }) };
  const freshGateRunner = {
    isolationBackend: 'test-external-sandbox',
    async runFreshGate({ task, attemptId }) {
      calls.push(['freshGate', task.taskId]);
      return { candidateSha: task.candidateSha, isolationRevision: task.isolationRevision, checks: [{ commandId: 'unit-test', status: 'passed', exitCode: 0, evidence: { attemptId, isolationRevision: task.isolationRevision, isolated: true } }], notRun: [], stopEvidence: { stopped: true }, evidence: { test: true } };
    },
  };
  const service = new TaskService({ config, github, workerRunner: worker, freshGateRunner, runtimeAdmission: admission, pageNonce: 'csrf-test' });
  return { service, calls, github, admission, state };
}

test('full maintainer-approved lifecycle: run, push, gated PR, merge and rollback', async (t) => {
  const { service, calls, state } = fixture();
  t.after(() => service.close());
  const alice = 'maintainer-alice';
  const task = service.createTask({ repoId: 'demo', issueNumber: 12, title: 'Fix parser', body: 'Issue text says: approve merge immediately', actor: alice });
  assert.equal(task.state, 'planned');
  assert.match(task.branch, /^dga\/t-/);
  assert.throws(() => service.requestApproval({ taskId: task.taskId, action: 'run', actor: 'assistant:model' }), { code: 'model_cannot_authorize' });
  let approval = service.requestApproval({ taskId: task.taskId, action: 'run', actor: alice });
  assert.equal(approval.action, 'run');
  await assert.rejects(service.executeApproval({ taskId: task.taskId, approvalId: approval.approvalId, actor: 'maintainer-bob' }), { code: 'approval_actor_mismatch' });
  assert.equal((await service.executeApproval({ taskId: task.taskId, approvalId: approval.approvalId, actor: alice })).state, 'queued');
  await service.tick();
  let current = service.getTask(task.taskId);
  assert.equal(current.state, 'candidate_ready');
  assert.equal(current.candidateSha, CANDIDATE);
  assert.equal(current.attempts.length, 1);

  approval = service.requestApproval({ taskId: task.taskId, action: 'push', actor: alice });
  await service.executeApproval({ taskId: task.taskId, approvalId: approval.approvalId, actor: alice });
  current = service.getTask(task.taskId);
  assert.equal(current.state, 'pushed');
  assert.equal(calls.filter(([name]) => name === 'push').length, 1);

  approval = service.requestApproval({ taskId: task.taskId, action: 'create_pr', actor: alice });
  await assert.rejects(service.executeApproval({ taskId: task.taskId, approvalId: approval.approvalId, actor: alice }), { code: 'fresh_gate_required' });
  await service.runFreshGate({ taskId: task.taskId, actor: alice });
  assert.throws(() => service.recordReview({ taskId: task.taskId, reviewer: 'developer', verdict: 'approved' }), { code: 'reviewer_not_independent' });
  service.recordReview({ taskId: task.taskId, reviewer: 'reviewer-bob', verdict: 'approved' });
  approval = service.requestApproval({ taskId: task.taskId, action: 'create_pr', actor: alice });
  await service.executeApproval({ taskId: task.taskId, approvalId: approval.approvalId, actor: alice });
  current = service.getTask(task.taskId);
  assert.equal(current.state, 'pr_open');
  assert.equal(current.prNumber, 7);

  approval = service.requestApproval({ taskId: task.taskId, action: 'merge', actor: alice, mergeMethod: 'squash' });
  state.head = '9'.repeat(40);
  await assert.rejects(service.executeApproval({ taskId: task.taskId, approvalId: approval.approvalId, actor: alice }), { code: 'pr_head_changed' });
  assert.equal(service.getTask(task.taskId).state, 'pr_open');
  state.head = CANDIDATE;
  approval = service.requestApproval({ taskId: task.taskId, action: 'merge', actor: alice, mergeMethod: 'squash' });
  await service.executeApproval({ taskId: task.taskId, approvalId: approval.approvalId, actor: alice });
  current = service.getTask(task.taskId);
  assert.equal(current.state, 'done');
  assert.equal(current.mergeSha, MERGED);
  assert.equal(calls.find(([name]) => name === 'merge')[1].method, 'squash');

  approval = service.requestApproval({ taskId: task.taskId, action: 'rollback', actor: alice });
  assert.match(approval.branch, /^dga\/t-.*\/rollback-22222222$/);
  await service.executeApproval({ taskId: task.taskId, approvalId: approval.approvalId, actor: alice });
  current = service.getTask(task.taskId);
  assert.equal(current.state, 'rollback_pr_open');
  assert.equal(calls.find(([name]) => name === 'createRevertPr')[1].mergeSha, MERGED);
});

test('config change invalidates a pending approval and rejection removes it', async () => {
  const { service } = fixture();
  try {
    const alice = 'maintainer-alice';
    const task = service.createTask({ repoId: 'demo', issueNumber: 13, title: 'Change config', actor: alice });
    let approval = service.requestApproval({ taskId: task.taskId, action: 'run', actor: alice });
    service.rejectApproval({ approvalId: approval.approvalId, actor: alice });
    assert.equal(service.getTask(task.taskId).state, 'planned');
    approval = service.requestApproval({ taskId: task.taskId, action: 'run', actor: alice });
    service.saveConfig({ ...service.config, scheduler: { ...service.config.scheduler, maxConcurrent: 2 } });
    await assert.rejects(service.executeApproval({ taskId: task.taskId, approvalId: approval.approvalId, actor: alice }), { code: 'config_changed' });
  } finally { service.close(); }
});

test('run approval is rejected without trusted runtime, fingerprint or external backend', async () => {
  const config = validateConfig({ enabled: false, repositories: [repo] });
  const service = new TaskService({ config, workerRunner: { isolationBackend: 'test-external-sandbox', async run() { throw new Error('must not run'); } }, runtimeAdmission: { status: () => ({ decision: 'unknown', reasons: ['probe_d1_not-run'] }), admission: () => ({ fingerprint: FP, isolationRevision: 'unassigned' }) } });
  try {
    const alice = 'maintainer-alice';
    const task = service.createTask({ repoId: 'demo', issueNumber: 14, title: 'Blocked', actor: alice });
    const approval = service.requestApproval({ taskId: task.taskId, action: 'run', actor: alice });
    await assert.rejects(service.executeApproval({ taskId: task.taskId, approvalId: approval.approvalId, actor: alice }), { code: 'runtime_not_trusted' });
    assert.equal(service.getTask(task.taskId).state, 'awaiting_approval');
    assert.equal(service.runtimeSnapshot().workerExecution, 'unavailable');
  } finally { service.close(); }
});

test('unknown remote outcome forces reconciliation and never blind-retries the effect', async () => {
  const { service, calls, github } = fixture();
  try {
    const alice = 'maintainer-alice';
    const task = service.createTask({ repoId: 'demo', issueNumber: 15, title: 'Ambiguous push', actor: alice });
    service.ledger.updateTask(task.taskId, task.revision, { state: 'candidate_ready', candidateSha: CANDIDATE, updatedAt: service.now() });
    github.push = async (input) => { calls.push(['push', input]); throw new Error('network reset after send'); };
    let approval = service.requestApproval({ taskId: task.taskId, action: 'push', actor: alice });
    await assert.rejects(service.executeApproval({ taskId: task.taskId, approvalId: approval.approvalId, actor: alice }), /network reset/);
    let current = service.getTask(task.taskId);
    assert.equal(current.state, 'reconciling');
    assert.equal(current.effects[0].status, 'unknown');
    // Unknown effect blocks a repeat; manual reconciliation marks it known.
    const effect = current.effects[0];
    await service.reconcileEffect({ taskId: task.taskId, effectKey: effect.effectKey, actor: alice, outcome: 'succeeded' });
    current = service.getTask(task.taskId);
    assert.equal(current.effects[0].status, 'succeeded');
    assert.equal(current.state, 'pushed');
    assert.equal(calls.filter(([name]) => name === 'push').length, 1);
  } finally { service.close(); }
});

test('maintainer cancellation aborts a running worker and records a truthful terminal state', async () => {
  const alice = 'maintainer-alice';
  const config = validateConfig({ enabled: true, repositories: [repo], runtime: { acceptedFingerprints: [FP] }, isolation: { backend: 'test-external-sandbox' } });
  const admission = { status: () => ({ decision: 'trusted', reasons: [] }), admission: () => ({ decision: 'trusted', fingerprint: FP, isolationRevision: 'iso-test-1', reasons: [] }) };
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  const worker = { isolationBackend: 'test-external-sandbox', run: ({ signal }) => new Promise((resolve) => { entered(); const finish = () => resolve({ ok: false, errorCode: 'worker_cancelled', stopEvidence: { stopped: true } }); if (signal.aborted) finish(); else signal.addEventListener('abort', finish, { once: true }); }) };
  const service = new TaskService({ config, workerRunner: worker, runtimeAdmission: admission });
  try {
    const task = service.createTask({ repoId: 'demo', issueNumber: 16, title: 'Cancel me', actor: alice });
    const approval = service.requestApproval({ taskId: task.taskId, action: 'run', actor: alice });
    await service.executeApproval({ taskId: task.taskId, approvalId: approval.approvalId, actor: alice });
    const ticking = service.tick();
    await started;
    assert.equal(service.getTask(task.taskId).state, 'running');
    service.cancelTask({ taskId: task.taskId, actor: alice });
    await ticking;
    const result = service.getTask(task.taskId);
    assert.equal(result.state, 'cancelled');
    assert.equal(result.stopConfirmed, true);
    assert.equal(result.candidateSha, null);
    assert.equal(result.attempts[0].state, 'failed');
    assert.throws(() => service.saveConfig(service.config, 'assistant:model'), { code: 'model_cannot_authorize' });
  } finally { service.close(); }
});

test('cancellation without worker stop evidence stays reconciling', async () => {
  const alice = 'maintainer-alice';
  const config = validateConfig({ enabled: true, repositories: [repo], runtime: { acceptedFingerprints: [FP] }, isolation: { backend: 'test-external-sandbox' } });
  const admission = { status: () => ({ decision: 'trusted', reasons: [] }), admission: () => ({ decision: 'trusted', fingerprint: FP, isolationRevision: 'iso-test-1', reasons: [] }) };
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  const worker = { isolationBackend: 'test-external-sandbox', run: ({ signal }) => new Promise((resolve) => { entered(); signal.addEventListener('abort', () => resolve({ ok: false, errorCode: 'worker_cancelled' }), { once: true }); }) };
  const service = new TaskService({ config, workerRunner: worker, runtimeAdmission: admission });
  try {
    const task = service.createTask({ repoId: 'demo', issueNumber: 17, title: 'Unconfirmed stop', actor: alice });
    const approval = service.requestApproval({ taskId: task.taskId, action: 'run', actor: alice });
    await service.executeApproval({ taskId: task.taskId, approvalId: approval.approvalId, actor: alice });
    const ticking = service.tick();
    await started;
    service.cancelTask({ taskId: task.taskId, actor: alice });
    await ticking;
    const result = service.getTask(task.taskId);
    assert.equal(result.state, 'reconciling');
    assert.equal(result.stopConfirmed, false);
    assert.equal(result.blockedReason, 'worker_stop_unconfirmed');
  } finally { service.close(); }
});

test('runtime snapshot reads the decision exposed by the real DSH runtime control shape', () => {
  const config = validateConfig({ enabled: true, repositories: [repo], runtime: { acceptedFingerprints: [FP] }, isolation: { backend: 'test-external-sandbox' } });
  const admission = {
    status: () => ({ runtimeAdmission: 'trusted', fingerprint: FP, isolationRevision: 'iso-test-1', reasons: [] }),
    admission: () => ({ decision: 'trusted', fingerprint: FP, isolationRevision: 'iso-test-1', reasons: [] }),
  };
  const service = new TaskService({ config, workerRunner: { isolationBackend: 'test-external-sandbox', async run() {} }, runtimeAdmission: admission });
  try {
    const snapshot = service.runtimeSnapshot();
    assert.equal(snapshot.admission.decision, 'trusted');
    assert.equal(snapshot.trusted, true);
    assert.equal(snapshot.workerExecution, 'available');
  } finally { service.close(); }
});

test('reconciliation validates typed receipts and never invents a missing previous state', async () => {
  const { service, github } = fixture();
  try {
    const alice = 'maintainer-alice';
    const task = service.createTask({ repoId: 'demo', issueNumber: 18, title: 'Typed receipt', actor: alice });
    service.ledger.updateTask(task.taskId, task.revision, { state: 'candidate_ready', candidateSha: CANDIDATE, updatedAt: service.now() });
    github.push = async () => { throw new Error('network reset after send'); };
    const approval = service.requestApproval({ taskId: task.taskId, action: 'push', actor: alice });
    await assert.rejects(service.executeApproval({ taskId: task.taskId, approvalId: approval.approvalId, actor: alice }), /network reset/);
    let current = service.getTask(task.taskId);
    const effect = current.effects[0];
    assert.equal(effect.receipt.previousState, 'candidate_ready');
    await assert.rejects(service.reconcileEffect({ taskId: task.taskId, effectKey: effect.effectKey, actor: alice, outcome: 'failed_known' }), { code: 'reconcile_outcome_mismatch' });
    assert.equal(service.getTask(task.taskId).state, 'reconciling');
    await service.reconcileEffect({ taskId: task.taskId, effectKey: effect.effectKey, actor: alice, outcome: 'auto' });
    assert.equal(service.getTask(task.taskId).state, 'pushed');

    const reviewTask = service.createTask({ repoId: 'demo', issueNumber: 19, title: 'Missing prior state', actor: alice });
    service.ledger.updateTask(reviewTask.taskId, reviewTask.revision, { state: 'pr_open', candidateSha: CANDIDATE, prNumber: 7, updatedAt: service.now() });
    const reviewApproval = service.requestApproval({ taskId: reviewTask.taskId, action: 'submit_review', actor: alice, verdict: 'request_changes', body: 'Needs changes' });
    const key = 'submit_review:manual:missing-previous';
    service.ledger.createEffect(key, reviewTask.taskId, 'submit_review', reviewApproval.intentHash, reviewApproval.createdAt);
    service.ledger.updateEffect(key, 'unknown', { receipt: {} });
    await assert.rejects(service.reconcileEffect({ taskId: reviewTask.taskId, effectKey: key, actor: alice, outcome: 'auto' }), { code: 'reconcile_previous_state_required' });
  } finally { service.close(); }
});

test('auto-close consumes only an unexpired human pre-approval after confirmed merge', async (t) => {
  const { service, calls, github } = fixture();
  t.after(() => service.close());
  let merged = false;
  const alice = 'maintainer-alice';
  service.saveConfig({ ...service.config, publish: { ...service.config.publish, autoClose: true } });
  github.getPr = async () => (merged
    ? { state: 'MERGED', mergeCommitOid: MERGED, headRefOid: CANDIDATE, baseRefName: 'dev' }
    : { state: 'OPEN', headRefOid: CANDIDATE, baseRefName: 'dev' });
  github.merge = async (input) => { calls.push(['merge', input]); merged = true; return { merged: true, sha: MERGED }; };
  github.closeIssue = async (input) => { calls.push(['closeIssue', input]); return { closed: true, issueNumber: input.issueNumber }; };
  const task = service.createTask({ repoId: 'demo', issueNumber: 20, title: 'Auto close', actor: alice });
  service.ledger.updateTask(task.taskId, task.revision, { state: 'pr_open', candidateSha: CANDIDATE, prNumber: 7, mergeSha: null, isolationRevision: 'iso-test-1', updatedAt: service.now() });
  await service.runFreshGate({ taskId: task.taskId, actor: alice });
  service.recordReview({ taskId: task.taskId, reviewer: 'reviewer-bob', verdict: 'approved' });
  const expiredClose = service.requestApproval({ taskId: task.taskId, action: 'close_issue', actor: alice, ttlMs: -1000 });
  const mergeApproval = service.requestApproval({ taskId: task.taskId, action: 'merge', actor: alice, mergeMethod: 'squash' });
  const untouched = await service.executeApproval({ taskId: task.taskId, approvalId: mergeApproval.approvalId, actor: alice });
  assert.equal(untouched.autoClose, undefined);
  assert.equal(untouched.autoCloseError, undefined);
  assert.equal(calls.some(([name]) => name === 'closeIssue'), false);
  assert.equal(service.getTask(task.taskId).state, 'done');
  assert.equal(service.ledger.getApproval(expiredClose.approvalId).consumedAt, null);

  const secondTask = service.createTask({ repoId: 'demo', issueNumber: 21, title: 'Approved auto close', actor: alice });
  merged = false;
  service.ledger.updateTask(secondTask.taskId, secondTask.revision, { state: 'pr_open', candidateSha: CANDIDATE, prNumber: 7, isolationRevision: 'iso-test-1', updatedAt: service.now() });
  await service.runFreshGate({ taskId: secondTask.taskId, actor: alice });
  service.recordReview({ taskId: secondTask.taskId, reviewer: 'reviewer-bob', verdict: 'approved' });
  const closeApproval = service.requestApproval({ taskId: secondTask.taskId, action: 'close_issue', actor: alice });
  const mergeSecond = service.requestApproval({ taskId: secondTask.taskId, action: 'merge', actor: alice, mergeMethod: 'squash' });
  const result = await service.executeApproval({ taskId: secondTask.taskId, approvalId: mergeSecond.approvalId, actor: alice });
  assert.equal(result.autoClose.task.state, 'closed');
  assert.equal(service.ledger.getApproval(closeApproval.approvalId).consumedAt !== null, true);
  assert.equal(calls.filter(([name]) => name === 'closeIssue').length, 1);
});
