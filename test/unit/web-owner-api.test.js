import test from 'node:test';
import assert from 'node:assert/strict';
import { TaskService } from '../../lib/app/task-service.js';
import { validateConfig } from '../../lib/config/registry.js';
import { createDgaFetchHandler, registerDgaRoutes, DGA_API_PATH } from '../../lib/adapters/web/http.js';

const repo = { id: 'demo', fullName: 'owner/repo', baseBranch: 'dev', allowedCommands: [], workspaceDir: '/controller/checkout/demo', filePolicy: { deny: [], maxChangedFiles: 5, maxBytes: 1000 } };

function post(body, headers = {}) {
  return new Request('http://127.0.0.1:33196/api/dga', { method: 'POST', headers: { 'content-type': 'application/json', 'x-dga-csrf': 'nonce-test', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
}

test('owner API requires CSRF nonce, JSON content type and returns shared dashboard state', async (t) => {
  const service = new TaskService({ config: validateConfig({ repositories: [repo] }), pageNonce: 'nonce-test' });
  t.after(() => service.close());
  const handler = createDgaFetchHandler(service);
  const got = await handler(new Request('http://127.0.0.1:33196/api/dga'));
  assert.equal(got.status, 200);
  const bootstrap = await got.json();
  assert.equal(bootstrap.csrfToken, 'nonce-test');
  assert.equal(bootstrap.dashboard.runtime.workerExecution, 'unavailable');
  assert.equal(bootstrap.dashboard.runtime.capabilities.autoMerge, 'unavailable');
  assert.equal((await handler(post({ command: 'create_task' }, { 'x-dga-csrf': 'wrong' }))).status, 403);
  assert.equal((await handler(post({ command: 'create_task' }, { 'content-type': 'text/plain' }))).status, 403);
  assert.equal((await handler(post('{bad json'))).status, 403);
  const created = await handler(post({ command: 'create_task', repoId: 'demo', issueNumber: 1, title: 'Via panel', actor: 'maintainer-alice' }));
  assert.equal(created.status, 200);
  const result = await created.json();
  assert.equal(result.ok, true);
  assert.equal(result.result.state, 'planned');
  assert.equal(result.dashboard.tasks.length, 1);
  const denied = await handler(post({ command: 'request_approval', taskId: result.result.taskId, action: 'run', actor: 'assistant:model' }));
  assert.equal(denied.status, 400);
  assert.equal((await denied.json()).error, 'model_cannot_authorize');
  const unknown = await handler(post({ command: 'shell', args: 'whoami' }));
  assert.equal(unknown.status, 400);
  assert.equal((await unknown.json()).error, 'unknown_command');
});

test('owner API rejects oversized bodies and registers only through real connection.fetch', async (t) => {
  const service = new TaskService({ pageNonce: 'nonce-test' });
  t.after(() => service.close());
  const handler = createDgaFetchHandler(service);
  const huge = await handler(post({ command: 'create_task', body: 'x'.repeat(300 * 1024) }));
  assert.equal(huge.status, 400);
  assert.equal((await huge.json()).error, 'request_too_large');
  const routes = [];
  const ctx = { get: (name) => name === 'connection' ? { fetch: { register: (route) => { routes.push(route); return () => {}; } } } : undefined, effect: (fn) => fn() };
  assert.equal(registerDgaRoutes(ctx, service), true);
  assert.equal(routes.length, 1);
  assert.equal(routes[0].path, DGA_API_PATH);
  assert.deepEqual(routes[0].methods, ['GET', 'POST']);
  assert.equal(registerDgaRoutes({ get: () => undefined, effect: () => {} }, service), false);
});


test('owner API synchronizes issues and performs human review through the shared service', async (t) => {
  const service = new TaskService({
    config: validateConfig({ repositories: [repo], issueIntake: { enabled: true } }),
    github: { async listIssues() { return [
      { number: 1, title: 'Review me', body: 'Issue text is not approval', url: 'https://github.com/owner/repo/issues/1', state: 'OPEN', author: { login: 'octocat' }, labels: [] },
      { number: 2, title: 'Dismiss me', body: '', url: 'https://github.com/owner/repo/issues/2', state: 'OPEN', author: { login: 'octocat' }, labels: [] },
    ]; } },
    pageNonce: 'nonce-test',
  });
  t.after(() => service.close());
  await service.issuePollPromise;
  const handler = createDgaFetchHandler(service);
  const synced = await handler(post({ command: 'sync_issues', actor: 'maintainer-alice' }));
  assert.equal(synced.status, 200);
  const syncedBody = await synced.json();
  assert.equal(syncedBody.result.unchanged, 2);
  assert.equal(syncedBody.dashboard.issueIntake.pending, 2);
  const accepted = await handler(post({ command: 'accept_issue', repoId: 'demo', issueNumber: 1, actor: 'maintainer-alice' }));
  assert.equal(accepted.status, 200);
  const acceptedBody = await accepted.json();
  assert.equal(acceptedBody.result.task.state, 'planned');
  assert.equal(acceptedBody.result.task.approvals.length, 0);
  assert.equal(acceptedBody.dashboard.issueIntake.pending, 1);
  const dismissed = await handler(post({ command: 'dismiss_issue', repoId: 'demo', issueNumber: 2, actor: 'maintainer-alice' }));
  assert.equal(dismissed.status, 200);
  assert.equal((await dismissed.json()).dashboard.issueIntake.pending, 0);
  const denied = await handler(post({ command: 'accept_issue', repoId: 'demo', issueNumber: 2, actor: 'issue:2' }));
  assert.equal(denied.status, 400);
  assert.equal((await denied.json()).error, 'model_cannot_authorize');
});
