import test from 'node:test';
import assert from 'node:assert/strict';
import { TaskService } from '../../lib/app/task-service.js';
import { validateConfig } from '../../lib/config/registry.js';

const CANDIDATE = '1'.repeat(40);
const MERGED = '2'.repeat(40);
const FP = 'f'.repeat(64);
const ALICE = 'maintainer-alice';
const repo = { id: 'demo', fullName: 'owner/repo', baseBranch: 'dev', allowedCommands: ['unit-test'], commands: { 'unit-test': { executable: 'C:\\dga-test\\unit-test.exe', argv: ['--run'], timeoutMs: 30000 } }, workspaceDir: '/controller/checkout/demo', filePolicy: { deny: [], maxChangedFiles: 10, maxBytes: 1000000 } };

function githubFixture() {
  const calls = [];
  const remote = { prState: 'OPEN', issueState: 'OPEN' };
  const github = {
    async push(input) { calls.push(['push', input]); return { sha: input.candidateSha, branch: input.branch, remote: 'origin' }; },
    async createPr(input) { calls.push(['createPr', input]); return { number: 7, url: 'https://github.com/owner/repo/pull/7' }; },
    async getPr() {
      calls.push(['getPr']);
      return { state: remote.prState, headRefOid: CANDIDATE, baseRefName: 'dev', mergeCommitOid: remote.prState === 'MERGED' ? MERGED : null };
    },
    async merge(input) { calls.push(['merge', input]); remote.prState = 'MERGED'; return { merged: true, sha: MERGED }; },
    async submitReview(input) {
      calls.push(['submitReview', input]);
      return { reviewId: 55, commitOid: input.commitOid, state: input.event === 'APPROVE' ? 'APPROVED' : 'CHANGES_REQUESTED' };
    },
    async closeIssue(input) { calls.push(['closeIssue', input]); remote.issueState = 'CLOSED'; return { closed: true, issueNumber: input.issueNumber, state: 'CLOSED' }; },
    async getBranch() { return { branch: 'dga/t-1/fix', sha: CANDIDATE }; },
    async findPr() { return [{ number: 7, url: 'https://github.com/owner/repo/pull/7', state: 'OPEN', headRefName: 'dga/t-1/fix', headRefOid: CANDIDATE, baseRefName: 'dev' }]; },
    async listReviews({ number }) { return [{ reviewId: 55, commitOid: CANDIDATE, state: 'APPROVED', body: 'Approved after fixes', submittedAt: new Date().toISOString(), number }]; },
    async getIssue() { return { issueNumber: 30, state: remote.issueState }; },
    async createRevertPr() { throw new Error('rollback not used in this test'); },
  };
  return { github, calls, remote };
}

function fixture(overrides = {}, worker = null) {
  const config = validateConfig({
    enabled: true, repositories: [repo], runtime: { acceptedFingerprints: [FP] }, isolation: { backend: 'test-external-sandbox' },
    ...overrides,
  });
  const { github, calls, remote } = githubFixture();
  const workerRunner = worker ?? {
    isolationBackend: 'test-external-sandbox',
    async run({ task }) { calls.push(['worker', task.taskId]); return { ok: true, candidateSha: CANDIDATE, baseSha: task.baseSha, stopEvidence: { stopped: true } }; },
  };
  const admission = { status: () => ({ decision: 'trusted', reasons: [] }), admission: () => ({ decision: 'trusted', fingerprint: FP, isolationRevision: 'iso-test-1', reasons: [] }) };
  const freshGateRunner = {
    isolationBackend: 'test-external-sandbox',
    async runFreshGate({ task, attemptId }) {
      calls.push(['freshGate', task.taskId]);
      return { ok: true, candidateSha: task.candidateSha, isolationRevision: task.isolationRevision, checks: repo.allowedCommands.map((commandId) => ({ commandId, status: 'passed', exitCode: 0, evidence: { attemptId, isolationRevision: task.isolationRevision, real: true } })), notRun: [], stopEvidence: { stopped: true }, evidence: { test: true } };
    },
  };
  const service = new TaskService({ config, github, workerRunner, freshGateRunner, runtimeAdmission: admission, pageNonce: 'csrf-test' });
  return { service, github, calls, remote };
}

async function openPrTask(service, { issueNumber = 30, withGate = true, withReview = true } = {}) {
  const task = service.createTask({ repoId: 'demo', issueNumber, title: `Task ${issueNumber}`, actor: ALICE });
  const current = service.getTask(task.taskId);
  service.ledger.updateTask(task.taskId, current.revision, { state: 'pr_open', candidateSha: CANDIDATE, prNumber: 7, isolationRevision: 'iso-test-1', updatedAt: service.now() });
  if (withGate) await service.runFreshGate({ taskId: task.taskId, actor: ALICE });
  if (withReview) service.recordReview({ taskId: task.taskId, candidateSha: CANDIDATE, reviewer: 'reviewer-bob', verdict: 'approved' });
  return service.getTask(task.taskId);
}

test('auto-claim scheduler starts from configuration, polls queued work and stops on close', async (t) => {
  const { service, calls } = fixture({ scheduler: { autoClaim: true, heartbeatMs: 100, leaseMs: 5000, maxConcurrent: 1, maxPerRepository: 1 } });
  try {
    assert.equal(service.runtimeSnapshot().scheduler.running, true);
    const task = service.createTask({ repoId: 'demo', issueNumber: 20, title: 'Auto claimed', actor: ALICE });
    const approval = service.requestApproval({ taskId: task.taskId, action: 'run', actor: ALICE });
    await service.executeApproval({ taskId: task.taskId, approvalId: approval.approvalId, actor: ALICE });
    let current = service.getTask(task.taskId);
    const deadline = Date.now() + 5000;
    while (current.state !== 'candidate_ready' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      current = service.getTask(task.taskId);
    }
    assert.equal(current.state, 'candidate_ready');
    assert.equal(current.candidateSha, CANDIDATE);
    assert.equal(calls.filter(([name]) => name === 'worker').length, 1);
  } finally {
    service.close();
  }
  assert.equal(service.runtimeSnapshot().scheduler.running, false);
});

test('manual tick respects maxConcurrent and does not claim a second approved task early', async (t) => {
  const gates = [];
  let entered = 0;
  const worker = {
    isolationBackend: 'test-external-sandbox',
    async run({ task }) {
      entered += 1;
      await new Promise((resolve) => gates.push(resolve));
      return { ok: true, candidateSha: CANDIDATE, baseSha: task.baseSha, stopEvidence: { stopped: true } };
    },
  };
  const { service } = fixture({ scheduler: { maxConcurrent: 1, maxPerRepository: 1, autoClaim: false } }, worker);
  try {
    for (const issueNumber of [21, 22]) {
      const task = service.createTask({ repoId: 'demo', issueNumber, title: `Concurrent ${issueNumber}`, actor: ALICE });
      const approval = service.requestApproval({ taskId: task.taskId, action: 'run', actor: ALICE });
      await service.executeApproval({ taskId: task.taskId, approvalId: approval.approvalId, actor: ALICE });
    }
    const firstTick = service.tick();
    while (entered < 1) await new Promise((resolve) => setTimeout(resolve, 10));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(entered, 1);
    gates.shift()();
    await firstTick;
    assert.equal(entered, 1);
    const secondTick = service.tick();
    while (entered < 2) await new Promise((resolve) => setTimeout(resolve, 10));
    gates.shift()();
    await secondTick;
    assert.equal(entered, 2);
    assert.deepEqual(service.listTasks().map((task) => task.state), ['candidate_ready', 'candidate_ready']);
  } finally {
    service.close();
  }
});

test('scheduler retries a stopped worker failure within the same approved budget, but never retries an unconfirmed stop', async (t) => {
  const outcomes = [
    { ok: false, errorCode: 'worker_failed', stopEvidence: { stopped: true } },
    { ok: true, candidateSha: CANDIDATE, stopEvidence: { stopped: true } },
  ];
  let workers = 0;
  const worker = { isolationBackend: 'test-external-sandbox', async run() { workers += 1; return outcomes.shift(); } };
  const { service } = fixture({ runner: { maxAttempts: 2, timeoutMs: 1000 } }, worker);
  try {
    const task = service.createTask({ repoId: 'demo', issueNumber: 23, title: 'Retry stopped failure', actor: ALICE });
    const approval = service.requestApproval({ taskId: task.taskId, action: 'run', actor: ALICE });
    await service.executeApproval({ taskId: task.taskId, approvalId: approval.approvalId, actor: ALICE });
    await service.tick();
    const current = service.getTask(task.taskId);
    assert.equal(workers, 2);
    assert.equal(current.state, 'candidate_ready');
    assert.equal(current.attemptsUsed, 2);
    assert.deepEqual(current.attempts.map((attempt) => attempt.state), ['failed', 'succeeded']);
  } finally {
    service.close();
  }
});

test('worker failure without stop evidence is terminal and not retried automatically', async (t) => {
  let workers = 0;
  const worker = { isolationBackend: 'test-external-sandbox', async run() { workers += 1; return { ok: false, errorCode: 'worker_stop_unconfirmed', stopEvidence: { stopped: false } }; } };
  const { service } = fixture({ runner: { maxAttempts: 3, timeoutMs: 1000 } }, worker);
  try {
    const task = service.createTask({ repoId: 'demo', issueNumber: 24, title: 'Do not retry live process', actor: ALICE });
    const approval = service.requestApproval({ taskId: task.taskId, action: 'run', actor: ALICE });
    await service.executeApproval({ taskId: task.taskId, approvalId: approval.approvalId, actor: ALICE });
    await service.tick();
    const current = service.getTask(task.taskId);
    assert.equal(workers, 1);
    assert.equal(current.state, 'failed');
    assert.equal(current.blockedReason, 'worker_stop_unconfirmed');
    assert.equal((await service.tick()).started, 0);
  } finally {
    service.close();
  }
});

test('GitHub review submission is approval-bound and a changes-request verdict records changes_requested', async (t) => {
  const { service, calls } = fixture();
  try {
    const task = await openPrTask(service, { issueNumber: 25 });
    let approval = service.requestApproval({ taskId: task.taskId, action: 'submit_review', actor: ALICE, verdict: 'request_changes', body: 'Please fix edge case' });
    let result = await service.executeApproval({ taskId: task.taskId, approvalId: approval.approvalId, actor: ALICE });
    assert.equal(result.task.state, 'changes_requested');
    const submitted = calls.find(([name]) => name === 'submitReview')[1];
    assert.deepEqual({ commitOid: submitted.commitOid, event: submitted.event, body: submitted.body }, { commitOid: CANDIDATE, event: 'REQUEST_CHANGES', body: 'Please fix edge case' });
    approval = service.requestApproval({ taskId: task.taskId, action: 'submit_review', actor: ALICE, verdict: 'approve', body: 'Approved after fixes' });
    result = await service.executeApproval({ taskId: task.taskId, approvalId: approval.approvalId, actor: ALICE });
    assert.equal(result.task.state, 'pr_open');
    const approvals = calls.filter(([name]) => name === 'submitReview');
    assert.equal(approvals.at(-1)[1].event, 'APPROVE');
    assert.equal(result.effect.status, 'succeeded');
    assert.equal(result.effect.receipt.reviewId, 55);
  } finally {
    service.close();
  }
});

test('approving review and merge actions refuse to proceed without a fresh gate and independent review', async (t) => {
  const { service } = fixture();
  try {
    const task = await openPrTask(service, { issueNumber: 26, withGate: false, withReview: true });
    assert.throws(() => service.requestApproval({ taskId: task.taskId, action: 'submit_review', actor: ALICE, verdict: 'approve' }), { code: 'fresh_gate_required' });
    const noReview = await openPrTask(service, { issueNumber: 27, withGate: true, withReview: false });
    assert.throws(() => service.requestApproval({ taskId: noReview.taskId, action: 'submit_review', actor: ALICE, verdict: 'approve' }), { code: 'review_approval_required' });
    const unguardedMerge = service.requestApproval({ taskId: noReview.taskId, action: 'merge', actor: ALICE });
    await assert.rejects(service.executeApproval({ taskId: noReview.taskId, approvalId: unguardedMerge.approvalId, actor: ALICE }), { code: 'review_approval_required' });
    assert.equal(service.getTask(noReview.taskId).approvals.find((approval) => approval.approvalId === unguardedMerge.approvalId).consumedAt, null);
    assert.throws(() => service.requestApproval({ taskId: noReview.taskId, action: 'merge', actor: 'assistant:model' }), { code: 'model_cannot_authorize' });
  } finally {
    service.close();
  }
});

test('merge approval closes the issue automatically only after a separate pre-approval and verified merged PR', async (t) => {
  const { service, calls, remote } = fixture({ publish: { autoClose: true } });
  try {
    const task = await openPrTask(service, { issueNumber: 28 });
    const closeApproval = service.requestApproval({ taskId: task.taskId, action: 'close_issue', actor: ALICE });
    assert.equal(closeApproval.action, 'close_issue');
    assert.equal(closeApproval.mergeSha, null);
    await assert.rejects(service.executeApproval({ taskId: task.taskId, approvalId: closeApproval.approvalId, actor: ALICE }), { code: 'close_requires_merged_task' });
    assert.equal(service.getTask(task.taskId).state, 'pr_open');
    const mergeApproval = service.requestApproval({ taskId: task.taskId, action: 'merge', actor: ALICE, mergeMethod: 'squash' });
    const result = await service.executeApproval({ taskId: task.taskId, approvalId: mergeApproval.approvalId, actor: ALICE });
    assert.equal(result.task.state, 'closed');
    assert.equal(result.task.mergeSha, MERGED);
    assert.equal(result.task.issueClosed, true);
    assert.equal(result.autoClose.task.state, 'closed');
    assert.deepEqual(calls.filter(([name]) => ['merge', 'closeIssue'].includes(name)).map(([name]) => name), ['merge', 'closeIssue']);
    assert.equal(remote.issueState, 'CLOSED');
    const closedEffect = result.task.effects.find((effect) => effect.type === 'close_issue');
    assert.equal(closedEffect.status, 'succeeded');
    assert.equal(closedEffect.receipt.issueNumber, 28);
    assert.equal(service.getTask(task.taskId).approvals.find((approval) => approval.approvalId === closeApproval.approvalId).consumedAt !== null, true);
  } finally {
    service.close();
  }
});

test('auto-close requires explicit opt-in, and a completed issue close stays bound to the approved issue', async (t) => {
  const disabled = fixture({ publish: { autoClose: false } });
  try {
    const task = await openPrTask(disabled.service, { issueNumber: 29 });
    assert.throws(() => disabled.service.requestApproval({ taskId: task.taskId, action: 'close_issue', actor: ALICE }), { code: 'auto_close_disabled' });
  } finally { disabled.service.close(); }
  const { service, calls } = fixture();
  try {
    const task = await openPrTask(service, { issueNumber: 31 });
    assert.throws(() => service.requestApproval({ taskId: task.taskId, action: 'close_issue', actor: ALICE }), { code: 'auto_close_disabled' });
    const mergeApproval = service.requestApproval({ taskId: task.taskId, action: 'merge', actor: ALICE });
    let result = await service.executeApproval({ taskId: task.taskId, approvalId: mergeApproval.approvalId, actor: ALICE });
    assert.equal(result.task.state, 'done');
    assert.equal(calls.some(([name]) => name === 'closeIssue'), false);
    const afterMergeClose = service.requestApproval({ taskId: task.taskId, action: 'close_issue', actor: ALICE });
    result = await service.executeApproval({ taskId: task.taskId, approvalId: afterMergeClose.approvalId, actor: ALICE });
    assert.equal(result.task.state, 'closed');
    assert.equal(calls.filter(([name]) => name === 'closeIssue').length, 1);
  } finally { service.close(); }
});

test('fresh gate records no authority from invalid, incomplete, duplicated or unbound evidence', async (t) => {
  const { service } = fixture();
  const runner = service.freshGateRunner;
  const invalid = [
    ['fresh_gate_result_invalid', (valid) => ({ ...valid, isolationRevision: 'other-isolation' })],
    ['fresh_gate_result_invalid', (valid) => ({ ...valid, checks: [], notRun: [] })],
    ['invalid_check_status', (valid) => ({ ...valid, checks: [{ ...valid.checks[0], status: 'not-run' }] })],
    ['fresh_gate_result_invalid', (valid) => ({ ...valid, checks: [{ ...valid.checks[0], evidence: { ...valid.checks[0].evidence, attemptId: 'another-attempt' } }] })],
    ['fresh_gate_isolation_mismatch', (valid) => ({ ...valid, checks: [{ ...valid.checks[0], evidence: { ...valid.checks[0].evidence, isolationRevision: 'stale-isolation' } }] })],
    ['fresh_gate_result_invalid', (valid) => ({ ...valid, checks: [valid.checks[0], { ...valid.checks[0] }] })],
    ['fresh_gate_result_invalid', (valid) => ({ ...valid, checks: [], notRun: ['unit-test', 'unit-test'] })],
    ['fresh_gate_stop_unconfirmed', (valid) => ({ ...valid, stopEvidence: { stopped: false } })],
  ];
  try {
    let issueNumber = 40;
    for (const [code, mutate] of invalid) {
      issueNumber += 1;
      const task = await openPrTask(service, { issueNumber, withGate: false, withReview: false });
      service.freshGateRunner = {
        isolationBackend: runner.isolationBackend,
        async runFreshGate(args) { return mutate(await runner.runFreshGate(args)); },
      };
      await assert.rejects(service.runFreshGate({ taskId: task.taskId, actor: ALICE }), { code });
      assert.equal(service.ledger.listChecks(task.taskId).length, 0);
      assert.equal(service._authoritativeGate(service.getTask(task.taskId)), false);
    }
  } finally { service.close(); }
});

test('authoritative gate requires every allowed command to have a latest passing check', async (t) => {
  const second = { executable: 'C:\\dga-test\\second-test.exe', argv: ['--run'], timeoutMs: 30000 };
  const { service } = fixture({ repositories: [{ ...repo, allowedCommands: ['unit-test', 'second-test'], commands: { ...repo.commands, 'second-test': second } }] });
  try {
    const task = await openPrTask(service, { issueNumber: 50, withGate: false, withReview: false });
    let result = 'partial';
    service.freshGateRunner = {
      isolationBackend: 'test-external-sandbox',
      async runFreshGate({ task: current, attemptId }) {
        const evidence = { attemptId, isolationRevision: current.isolationRevision, real: true };
        const checks = [{ commandId: 'unit-test', status: 'passed', exitCode: 0, evidence }];
        if (result === 'both-passed') checks.push({ commandId: 'second-test', status: 'passed', exitCode: 0, evidence });
        if (result === 'latest-failed') checks.push({ commandId: 'second-test', status: 'failed', exitCode: 1, evidence });
        return {
          candidateSha: current.candidateSha, isolationRevision: current.isolationRevision, checks,
          notRun: result === 'partial' ? ['second-test'] : [], stopEvidence: { stopped: true }, evidence: {},
        };
      },
    };
    const partial = await service.runFreshGate({ taskId: task.taskId, actor: ALICE });
    assert.equal(partial.allPassed, false);
    assert.equal(service.ledger.listChecks(task.taskId).length, 1);
    assert.equal(service._authoritativeGate(service.getTask(task.taskId)), false);

    result = 'both-passed';
    const passed = await service.runFreshGate({ taskId: task.taskId, actor: ALICE });
    assert.equal(passed.allPassed, true);
    assert.equal(service._authoritativeGate(service.getTask(task.taskId)), true);
    service.recordReview({ taskId: task.taskId, candidateSha: CANDIDATE, reviewer: 'reviewer-bob', verdict: 'approved' });
    const approval = service.requestApproval({ taskId: task.taskId, action: 'merge', actor: ALICE });
    assert.equal(approval.action, 'merge');

    result = 'latest-failed';
    const downgraded = await service.runFreshGate({ taskId: task.taskId, actor: ALICE });
    assert.equal(downgraded.allPassed, false);
    assert.equal(service._authoritativeGate(service.getTask(task.taskId)), false);
    await assert.rejects(service.executeApproval({ taskId: task.taskId, approvalId: approval.approvalId, actor: ALICE }), { code: 'fresh_gate_required' });
    assert.equal(service.getTask(task.taskId).approvals.find((item) => item.approvalId === approval.approvalId).consumedAt, null);
    assert.equal(service.getTask(task.taskId).state, 'pr_open');

    result = 'both-passed';
    await service.runFreshGate({ taskId: task.taskId, actor: ALICE });
    assert.equal(service._authoritativeGate(service.getTask(task.taskId)), true);
    const merged = await service.executeApproval({ taskId: task.taskId, approvalId: approval.approvalId, actor: ALICE });
    assert.equal(merged.task.state, 'done');
    assert.equal(merged.task.mergeSha, MERGED);
  } finally { service.close(); }
});

test('configured isolation backend mismatch blocks execution admission without consuming approval', async (t) => {
  const worker = { isolationBackend: 'different-backend', async run() { throw new Error('must not launch'); } };
  const { service } = fixture({}, worker);
  try {
    const task = service.createTask({ repoId: 'demo', issueNumber: 32, title: 'Mismatched isolation', actor: ALICE });
    const approval = service.requestApproval({ taskId: task.taskId, action: 'run', actor: ALICE });
    await assert.rejects(service.executeApproval({ taskId: task.taskId, approvalId: approval.approvalId, actor: ALICE }), { code: 'isolation_backend_mismatch' });
    assert.equal(service.getTask(task.taskId).state, 'awaiting_approval');
    assert.equal(service.getTask(task.taskId).approvals[0].consumedAt, null);
    assert.ok(service.runtimeSnapshot().blockers.includes('isolation_backend_mismatch'));
    assert.equal(service.runtimeSnapshot().workerExecution, 'unavailable');
  } finally { service.close(); }
});
