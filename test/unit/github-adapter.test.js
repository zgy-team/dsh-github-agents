import test from 'node:test';
import assert from 'node:assert/strict';
import { GhGitHubAdapter } from '../../lib/github/gh-adapter.js';

const CANDIDATE = 'a'.repeat(40);
const MERGE = 'b'.repeat(40);
const REVERT = 'c'.repeat(40);

test('GitHub adapter uses fixed argv, no shell, no force flags and verifies remote head', async () => {
  const calls = [];
  const exec = async (command, args) => {
    calls.push([command, args]);
    if (args.includes('get-url')) return { stdout: 'https://github.com/owner/repo.git\n', stderr: '', exitCode: 0 };
    if (args.includes('ls-remote') && args[0] === '-C') return { stdout: `${CANDIDATE}\trefs/heads/dga/t-1/fix\n`, stderr: '', exitCode: 0 };
    if (args[0] === 'pr' && args[1] === 'create') return { stdout: 'https://github.com/owner/repo/pull/7\n', stderr: '', exitCode: 0 };
    if (args[0] === 'pr' && args[1] === 'view') return { stdout: JSON.stringify({ number: 7, state: 'MERGED', headRefOid: CANDIDATE, baseRefName: 'dev', mergeCommit: { oid: MERGE } }), stderr: '', exitCode: 0 };
    if (args[0] === 'pr' && args[1] === 'merge') return { stdout: 'merged\n', stderr: '', exitCode: 0 };
    return { stdout: '', stderr: '', exitCode: 0 };
  };
  const adapter = new GhGitHubAdapter({ exec });
  const pushed = await adapter.push({ fullName: 'owner/repo', workspaceDir: '/controller/checkout/demo', branch: 'dga/t-1/fix', candidateSha: CANDIDATE });
  assert.equal(pushed.sha, CANDIDATE);
  const pr = await adapter.createPr({ fullName: 'owner/repo', base: 'dev', head: 'dga/t-1/fix', title: 'Fix', body: 'Body' });
  assert.deepEqual({ number: pr.number, url: pr.url }, { number: 7, url: 'https://github.com/owner/repo/pull/7' });
  const merged = await adapter.merge({ fullName: 'owner/repo', number: 7, method: 'merge', expectedHeadOid: CANDIDATE });
  assert.equal(merged.merged, true);
  assert.equal(merged.sha, MERGE);
  const all = calls.flatMap(([, args]) => args);
  assert.equal(all.includes('--force'), false);
  assert.equal(all.includes('-f'), false);
  assert.equal(all.includes('--admin'), false);
  assert.ok(calls.some(([, args]) => args.includes(`--match-head-commit=${CANDIDATE}`)));
  const pushCall = calls.find(([, args]) => args.includes('push'));
  assert.deepEqual(pushCall, ['git', ['-C', '/controller/checkout/demo', 'push', '--no-verify', 'origin', `${CANDIDATE}:refs/heads/dga/t-1/fix`]]);
});

test('GitHub adapter refuses push receipt mismatch and non-fast-forward is left to git', async () => {
  const exec = async (command, args) => {
    if (args.includes('get-url')) return { stdout: 'git@github.com:owner/repo.git\n', stderr: '', exitCode: 0 };
    if (args[0] === '-C' && args.includes('ls-remote')) return { stdout: `${'d'.repeat(40)}\trefs/heads/dga/t-1/fix\n`, stderr: '', exitCode: 0 };
    return { stdout: '', stderr: '', exitCode: 0 };
  };
  const adapter = new GhGitHubAdapter({ exec });
  await assert.rejects(adapter.push({ fullName: 'owner/repo', workspaceDir: '/controller/demo', branch: 'dga/t-1/fix', candidateSha: CANDIDATE }), { code: 'push_receipt_mismatch' });
  const missing = new GhGitHubAdapter({ exec: async (command, args) => ({
    stdout: args.includes('get-url') ? 'https://github.com/owner/repo.git\n' : '',
    stderr: args.includes('cat-file') ? 'missing object' : '',
    exitCode: args.includes('cat-file') ? 1 : 0,
  }) });
  await assert.rejects(missing.push({ fullName: 'owner/repo', workspaceDir: '/controller/demo', branch: 'main', candidateSha: CANDIDATE }), { code: 'candidate_missing_in_checkout' });
});

test('GitHub adapter refuses to push from a workspace whose origin is a different repository', async () => {
  let pushed = false;
  const adapter = new GhGitHubAdapter({ exec: async (command, args) => {
    if (args.includes('get-url')) return { stdout: 'https://github.com/attacker/other.git\n', stderr: '', exitCode: 0 };
    if (args.includes('push')) pushed = true;
    return { stdout: '', stderr: '', exitCode: 0 };
  } });
  await assert.rejects(adapter.push({ fullName: 'owner/repo', workspaceDir: '/controller/demo', branch: 'dga/t-1/fix', candidateSha: CANDIDATE }), { code: 'push_remote_mismatch' });
  assert.equal(pushed, false);
});

test('rollback creates a controller revert commit in a temporary worktree and a new PR', async () => {
  const calls = [];
  const exec = async (command, args) => {
    calls.push([command, args]);
    if (command === 'git' && args.includes('get-url')) return { stdout: 'https://github.com/owner/repo.git\n', stderr: '', exitCode: 0 };
    if (command === 'git' && args.includes('rev-parse')) return { stdout: `${REVERT}\n`, stderr: '', exitCode: 0 };
    if (command === 'gh' && args[0] === 'pr' && args[1] === 'create') return { stdout: 'https://github.com/owner/repo/pull/9\n', stderr: '', exitCode: 0 };
    return { stdout: '', stderr: '', exitCode: 0 };
  };
  const adapter = new GhGitHubAdapter({ exec });
  const result = await adapter.createRevertPr({ fullName: 'owner/repo', workspaceDir: '/controller/demo', mergeSha: MERGE, baseBranch: 'dev', branch: 'dga/t-1/rollback-bbbbbbbb', title: 'Revert' });
  assert.equal(result.number, 9);
  assert.equal(result.revertSha, REVERT);
  const revertCall = calls.find(([, args]) => args.includes('revert'));
  assert.ok(revertCall[1].includes(MERGE));
  assert.equal(revertCall[1].includes('--force'), false);
  assert.equal(calls.flatMap(([, args]) => args).includes('--force'), false);
  assert.ok(calls.some(([, args]) => args.includes('worktree') && args.includes('remove')));
});

test('rollback uses a mainline parent only when reverting a multi-parent merge commit', async () => {
  const calls = [];
  const exec = async (command, args) => {
    calls.push([command, args]);
    if (command === 'git' && args.includes('get-url')) return { stdout: 'https://github.com/owner/repo.git\n', stderr: '', exitCode: 0 };
    if (command === 'git' && args.includes('rev-list')) return { stdout: `${MERGE} ${CANDIDATE} ${'d'.repeat(40)}\n`, stderr: '', exitCode: 0 };
    if (command === 'git' && args.includes('rev-parse')) return { stdout: `${REVERT}\n`, stderr: '', exitCode: 0 };
    if (command === 'gh' && args[0] === 'pr' && args[1] === 'create') return { stdout: 'https://github.com/owner/repo/pull/10\n', stderr: '', exitCode: 0 };
    return { stdout: '', stderr: '', exitCode: 0 };
  };
  const adapter = new GhGitHubAdapter({ exec });
  const result = await adapter.createRevertPr({ fullName: 'owner/repo', workspaceDir: '/controller/demo', mergeSha: MERGE, baseBranch: 'dev', branch: 'dga/t-1/rollback-cccccccc', title: 'Revert' });
  assert.equal(result.number, 10);
  const revertCall = calls.find(([, args]) => args.includes('revert'));
  assert.ok(revertCall[1].includes('-m'));
  assert.equal(revertCall[1][revertCall[1].indexOf('-m') + 1], '1');
});

test('GitHub adapter submits a commit-bound review through the API without treating -f as a force flag', async () => {
  const calls = [];
  const exec = async (command, args) => {
    calls.push([command, args]);
    if (args[0] === 'api') {
      return { stdout: JSON.stringify({ id: 41, commit_id: CANDIDATE, state: 'APPROVED', body: 'Reviewed', html_url: 'https://github.com/owner/repo/pull/7#pullrequestreview-41', submitted_at: '2026-01-01T00:00:00Z' }), stderr: '', exitCode: 0 };
    }
    return { stdout: '', stderr: '', exitCode: 0 };
  };
  const adapter = new GhGitHubAdapter({ exec });
  const result = await adapter.submitReview({ fullName: 'owner/repo', number: 7, commitOid: CANDIDATE, event: 'APPROVE', body: 'Reviewed' });
  assert.deepEqual({ reviewId: result.reviewId, state: result.state, commitOid: result.commitOid }, { reviewId: 41, state: 'APPROVED', commitOid: CANDIDATE });
  assert.deepEqual(calls, [['gh', ['api', '--method', 'POST', 'repos/owner/repo/pulls/7/reviews',
    '-f', `commit_id=${CANDIDATE}`, '-f', 'event=APPROVE', '-f', 'body=Reviewed']]]);
  await assert.rejects(adapter.submitReview({ fullName: 'owner/repo', number: 7, commitOid: CANDIDATE, event: 'DISMISS' }), { code: 'invalid_review_event' });
});

test('GitHub adapter rejects a review receipt for a different commit', async () => {
  const adapter = new GhGitHubAdapter({ exec: async () => ({ stdout: JSON.stringify({ id: 42, commit_id: '9'.repeat(40), state: 'APPROVED' }), stderr: '', exitCode: 0 }) });
  await assert.rejects(adapter.submitReview({ fullName: 'owner/repo', number: 7, commitOid: CANDIDATE, event: 'REQUEST_CHANGES', body: 'Fix' }), { code: 'review_receipt_invalid' });
});

test('GitHub adapter closes an exact issue and verifies GitHub confirmation', async () => {
  let state = 'OPEN';
  const calls = [];
  const exec = async (command, args) => {
    calls.push([command, args]);
    if (args[0] === 'issue' && args[1] === 'view') {
      return { stdout: JSON.stringify({ number: 12, state, closedAt: state === 'CLOSED' ? '2026-01-02T00:00:00Z' : null }), stderr: '', exitCode: 0 };
    }
    if (args[0] === 'issue' && args[1] === 'close') { state = 'CLOSED'; return { stdout: 'closed\n', stderr: '', exitCode: 0 }; }
    return { stdout: '', stderr: '', exitCode: 0 };
  };
  const adapter = new GhGitHubAdapter({ exec });
  const closed = await adapter.closeIssue({ fullName: 'owner/repo', issueNumber: 12 });
  assert.deepEqual({ closed: closed.closed, alreadyClosed: closed.alreadyClosed, state: closed.state }, { closed: true, alreadyClosed: false, state: 'CLOSED' });
  assert.deepEqual(calls.find(([, args]) => args.includes('close')), ['gh', ['issue', 'close', '12', '--repo=owner/repo', '--reason', 'completed']]);
  const repeated = await adapter.closeIssue({ fullName: 'owner/repo', issueNumber: 12 });
  assert.equal(repeated.alreadyClosed, true);
  assert.equal(calls.filter(([, args]) => args.includes('close')).length, 1);
});

test('GitHub adapter refuses unconfirmed or unexpected issue close state', async () => {
  const unconfirmed = new GhGitHubAdapter({ exec: async (command, args) => ({ stdout: JSON.stringify({ number: 12, state: args.includes('view') ? 'OPEN' : 'CLOSED' }), stderr: '', exitCode: 0 }) });
  await assert.rejects(unconfirmed.closeIssue({ fullName: 'owner/repo', issueNumber: 12 }), { code: 'issue_close_unconfirmed' });
  const wrong = new GhGitHubAdapter({ exec: async () => ({ stdout: JSON.stringify({ number: 99, state: 'OPEN' }), stderr: '', exitCode: 0 }) });
  await assert.rejects(wrong.closeIssue({ fullName: 'owner/repo', issueNumber: 12 }), { code: 'issue_receipt_invalid' });
});


test('GitHub adapter lists bounded open issues with fixed argv and validates the response', async () => {
  const calls = [];
  const payload = [{ number: 12, title: 'Intake', body: 'Untrusted body', url: 'https://github.com/owner/repo/issues/12', state: 'OPEN', author: { login: 'octocat' }, labels: [], createdAt: '2026-12-22T00:00:00Z', updatedAt: '2026-12-22T00:00:00Z' }];
  const adapter = new GhGitHubAdapter({ exec: async (command, args, options) => {
    calls.push([command, args, options]);
    return { stdout: JSON.stringify(payload), stderr: '', exitCode: 0 };
  } });
  assert.deepEqual(await adapter.listIssues({ fullName: 'owner/repo', limit: 25 }), payload);
  assert.deepEqual(calls, [['gh', ['issue', 'list', '--repo=owner/repo', '--state=open', '--limit=25', '--json', 'number,title,body,url,state,author,labels,createdAt,updatedAt'], { timeout: 30000 }]]);
  await assert.rejects(adapter.listIssues({ fullName: 'owner/repo', limit: 101 }), { code: 'invalid_issue_limit' });
  payload[0].state = 'CLOSED';
  await assert.rejects(adapter.listIssues({ fullName: 'owner/repo' }), { code: 'github_response_invalid' });
});
