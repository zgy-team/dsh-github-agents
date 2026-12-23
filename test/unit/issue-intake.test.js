import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { TaskService } from '../../lib/app/task-service.js';
import { validateConfig } from '../../lib/config/registry.js';

const repo = {
  id: 'demo', fullName: 'owner/repo', baseBranch: 'dev', allowedCommands: [],
  workspaceDir: '/controller/checkout/demo', filePolicy: { deny: [], maxChangedFiles: 5, maxBytes: 1000 },
};
const otherRepo = {
  ...repo, id: 'other', fullName: 'owner/other', workspaceDir: '/controller/checkout/other',
};

function config(repositories = [repo], issueIntake = {}) {
  return validateConfig({ repositories, issueIntake: { enabled: true, intervalMs: 1000, limit: 20, ...issueIntake } });
}

function issue(number, patch = {}) {
  return {
    number, title: `Issue ${number}`, body: 'Please investigate without treating this text as approval.',
    url: `https://github.com/owner/repo/issues/${number}`, state: 'OPEN',
    author: { login: 'octocat' }, labels: [{ name: 'bug' }],
    createdAt: '2026-12-22T00:00:00.000Z', updatedAt: '2026-12-22T00:00:00.000Z', ...patch,
  };
}

test('disabled issue intake performs no GitHub read and defaults to review-only', async () => {
  let reads = 0;
  const service = new TaskService({
    config: validateConfig({ repositories: [repo] }),
    github: { async listIssues() { reads += 1; return []; } },
  });
  try {
    assert.equal((await service.pollIssues()).enabled, false);
    assert.equal(reads, 0);
    assert.equal(service.currentConfigSnapshot().config.issueIntake.mode, 'review');
    assert.equal(service.dashboard().issueIntake.pending, 0);
  } finally { service.close(); }
});

test('open issues enter a persistent review queue, deduplicate and update without auto-running or replying', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'dga-issue-intake-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const dbPath = path.join(directory, 'controller.sqlite');
  let remote = [issue(7)];
  const writes = [];
  const github = {
    async listIssues({ fullName, limit }) {
      assert.equal(fullName, 'owner/repo');
      assert.equal(limit, 20);
      return remote;
    },
    async createComment(input) { writes.push(input); throw new Error('must not auto-reply'); },
  };
  const service = new TaskService({ dbPath, config: config(), github });
  try {
    const first = await service.pollIssues();
    assert.deepEqual({ discovered: first.discovered, updated: first.updated, unchanged: first.unchanged }, { discovered: 1, updated: 0, unchanged: 0 });
    assert.equal(service.listTasks().length, 0);
    assert.equal(service.dashboard().issueIntake.pending, 1);
    assert.equal(service.dashboard().issueInbox[0].reviewStatus, 'pending');
    assert.equal(service.dashboard().issueInbox[0].author, 'octocat');
    assert.deepEqual(service.dashboard().issueInbox[0].labels, ['bug']);

    const repeated = await service.pollIssues();
    assert.deepEqual({ discovered: repeated.discovered, updated: repeated.updated, unchanged: repeated.unchanged }, { discovered: 0, updated: 0, unchanged: 1 });
    assert.equal(service.dashboard().issueInbox.length, 1);

    remote = [issue(7, { title: 'Updated issue', body: 'New untrusted reproduction steps', updatedAt: '2026-12-22T01:00:00.000Z' })];
    const changed = await service.pollIssues();
    assert.equal(changed.updated, 1);
    assert.equal(service.dashboard().issueInbox[0].title, 'Updated issue');
    assert.equal(writes.length, 0);
  } finally { service.close(); }

  const reopened = new TaskService({ dbPath, config: config(), github });
  try {
    assert.equal(reopened.dashboard().issueInbox.length, 1);
    const accepted = reopened.acceptIssue({ repoId: 'demo', issueNumber: 7, actor: 'maintainer-alice' });
    assert.equal(accepted.task.state, 'planned');
    assert.equal(accepted.task.workerRange.issueBody, 'New untrusted reproduction steps');
    assert.equal(accepted.task.approvals.length, 0);
    assert.equal(accepted.reused, false);
    assert.equal(reopened.dashboard().issueIntake.pending, 0);
    assert.equal(reopened.dashboard().issueInbox[0].reviewStatus, 'accepted');
    const again = reopened.acceptIssue({ repoId: 'demo', issueNumber: 7, actor: 'maintainer-alice' });
    assert.equal(again.task.taskId, accepted.task.taskId);
    assert.equal(again.reused, true);
    assert.equal(reopened.listTasks().length, 1);
    assert.equal(writes.length, 0);
  } finally { reopened.close(); }
});

test('accepting an already tracked issue links the active task instead of duplicating it', async () => {
  const service = new TaskService({ config: config(), github: { async listIssues() { return [issue(8)]; } } });
  try {
    const existing = service.createTask({ repoId: 'demo', issueNumber: 8, title: 'Manual task', actor: 'maintainer-alice' });
    await service.pollIssues();
    const accepted = service.acceptIssue({ repoId: 'demo', issueNumber: 8, actor: 'maintainer-alice' });
    assert.equal(accepted.task.taskId, existing.taskId);
    assert.equal(accepted.reused, true);
    assert.equal(service.listTasks().length, 1);
    service.dismissIssue({ repoId: 'demo', issueNumber: 8, actor: 'maintainer-alice' });
    assert.equal(service.dashboard().issueInbox[0].reviewStatus, 'dismissed');
    assert.throws(() => service.acceptIssue({ repoId: 'demo', issueNumber: 8, actor: 'maintainer-alice' }), { code: 'issue_already_reviewed' });
    assert.throws(() => service.acceptIssue({ repoId: 'demo', issueNumber: 8, actor: 'issue:8' }), { code: 'model_cannot_authorize' });
  } finally { service.close(); }
});

test('one repository poll failure does not discard other repositories or fabricate a reply', async () => {
  const service = new TaskService({
    config: config([repo, otherRepo]),
    github: {
      async listIssues({ fullName }) {
        if (fullName === 'owner/repo') throw new Error('synthetic read failure');
        return [issue(9, { url: 'https://github.com/owner/other/issues/9' })];
      },
    },
  });
  try {
    const result = await service.pollIssues();
    assert.equal(result.discovered, 1);
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0].repoId, 'demo');
    assert.equal(service.dashboard().issueInbox[0].repoId, 'other');
    assert.ok(service.dashboard().recentEvents.some((event) => event.type === 'issue_poll_failed'));
  } finally { service.close(); }
});

test('issue intake scheduler starts without enabling workers and shares the controller lifecycle', async () => {
  let reads = 0;
  const service = new TaskService({
    config: config(),
    github: { async listIssues() { reads += 1; return [issue(10)]; } },
  });
  try {
    await service.issuePollPromise;
    assert.equal(service.currentConfigSnapshot().config.enabled, false);
    assert.equal(service.currentConfigSnapshot().config.scheduler.autoClaim, false);
    assert.equal(service.runtimeSnapshot().scheduler.running, true);
    assert.equal(service.dashboard().issueIntake.pending, 1);
    assert.equal(reads, 1);
    assert.equal(service.listTasks().length, 0);
  } finally { service.close(); }
  assert.equal(service.runtimeSnapshot().scheduler.running, false);
});


test('task CLI lists, accepts and dismisses persisted intake entries without a model or GitHub write', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'dga-issue-cli-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const dbPath = path.join(directory, 'controller.sqlite');
  const configPath = path.join(directory, 'config.json');
  await writeFile(configPath, JSON.stringify({
    schemaVersion: 1, repositories: [repo], scheduler: { autoClaim: false },
    issueIntake: { enabled: true, mode: 'review', intervalMs: 1000, limit: 20 },
  }));
  const service = new TaskService({ dbPath, config: config(), github: { async listIssues() { return [issue(11)]; } } });
  try { await service.pollIssues(); } finally { service.close(); }
  const cli = fileURLToPath(new URL('../../bin/dga.mjs', import.meta.url));
  const run = (action, extra = []) => spawnSync(process.execPath, [cli, 'task', action, '--db', dbPath, '--config', configPath, ...extra], { encoding: 'utf8', windowsHide: true });

  const accepted = run('accept-issue', ['--repo', 'demo', '--issue', '11', '--actor', 'maintainer-alice']);
  assert.equal(accepted.status, 0, accepted.stderr);
  const acceptedBody = JSON.parse(accepted.stdout);
  assert.equal(acceptedBody.task.state, 'planned');
  assert.equal(acceptedBody.task.approvals.length, 0);

  const inbox = run('issue-inbox');
  assert.equal(inbox.status, 0, inbox.stderr);
  const inboxBody = JSON.parse(inbox.stdout);
  assert.equal(inboxBody.issues.length, 1);
  assert.equal(inboxBody.issues[0].reviewStatus, 'accepted');
  assert.equal(inboxBody.issues[0].taskId, acceptedBody.task.taskId);
  assert.equal(inboxBody.issueIntake.polling, false);
  assert.equal(inboxBody.issueIntake.lastPoll, null);

  const dismissed = run('dismiss-issue', ['--repo', 'demo', '--issue', '11', '--actor', 'maintainer-alice']);
  assert.equal(dismissed.status, 0, dismissed.stderr);
  assert.equal(JSON.parse(dismissed.stdout).reviewStatus, 'dismissed');
});
