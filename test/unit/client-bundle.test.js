import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

test('client bundle registers through the DSH module loader and exposes a slot-only panel', () => {
  const source = readFileSync(new URL('../../lib/client.js', import.meta.url), 'utf8');
  let registration;
  const sandbox = {
    window: { __ModuleLoader__: { load: (value) => { registration = value; } } },
    document: { baseURI: 'http://127.0.0.1:33196/' },
    sessionStorage: { getItem: () => null, setItem: () => {} },
    localStorage: { getItem: () => null, setItem: () => {} },
    fetch: async () => { throw new Error('not called during registration'); },
    URL, setInterval, clearInterval, console,
  };
  vm.runInNewContext(source, sandbox, { filename: 'lib/client.js' });
  assert.equal(registration.id, '@zgy-team/dsh-github-agents');
  assert.equal(typeof registration.factory, 'function');
  const fakeReact = { useState: (v) => [v, () => {}], useEffect: () => {}, useCallback: (f) => f, createElement: (type, props, ...children) => ({ type, props, children }) };
  const exports = registration.factory((name) => { if (name === 'react') return fakeReact; throw new Error(`unexpected module ${name}`); });
  assert.deepEqual(Array.from(exports.inject), ['slots']);
  const yielded = [];
  const provided = {};
  const ctx = {
    slots: {
      inject(name, fn) { const value = fn(); if (value && typeof value.next === 'function') value.next(); },
      register(options, component) { provided[options.name] = { options, component }; return () => {}; },
    },
    provide() {},
  };
  exports.apply(ctx);
  assert.equal(typeof provided.main.component, 'function');
  assert.equal(provided.main.options.key, 'dga-github-agents');
  assert.equal(provided['sidebar.panellist'].options.id, 'dga-github-agents');
  // The top-level component can run its initial render without throwing.
  const originalUseState = fakeReact.useState;
  let calls = 0;
  fakeReact.useState = (v) => { calls += 1; if (calls === 1) return [null, () => {}]; return originalUseState(v); };
  const rendered = provided.main.component({});
  assert.equal(rendered.type, 'div');
  fakeReact.useState = originalUseState;
});


test('client renders the Issue review queue without enabling automatic replies', async () => {
  const source = readFileSync(new URL('../../lib/client.js', import.meta.url), 'utf8');
  let registration;
  const updates = [];
  const sandbox = {
    window: { __ModuleLoader__: { load: (value) => { registration = value; } } },
    document: { baseURI: 'http://127.0.0.1:33196/' }, sessionStorage: { getItem: () => null, setItem: () => {} },
    localStorage: { getItem: () => 'maintainer-alice', setItem: () => {} },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ csrfToken: 'test-csrf', result: dashboard.issueIntake.lastPoll, dashboard }) }),
    URL, setInterval, clearInterval, console,
  };
  vm.runInNewContext(source, sandbox, { filename: 'lib/client.js' });
  const dashboard = {
    runtime: { capabilities: {} }, config: { config: { scheduler: {} } }, tasks: [], counts: {}, repositories: [],
    issueIntake: { enabled: true, mode: 'review', pending: 1, automaticReplies: 'unavailable', lastPoll: { at: '2026-12-23T00:00:00Z', discovered: 0, updated: 0, unchanged: 0, errors: [{ repoId: 'demo', code: 'github_command_failed', message: 'TLS handshake timeout' }] } },
    issueInbox: [{ repoId: 'demo', issueNumber: 7, title: 'Real issue in review', body: 'Untrusted issue body', url: 'https://github.com/owner/repo/issues/7', author: 'octocat', reviewStatus: 'pending', firstSeenAt: '2026-12-22T00:00:00Z' }],
    pendingApprovals: [], recentEvents: [],
  };
  const fakeReact = {
    useState: (() => { let call = 0; return (initial) => { call += 1; const index = call; const value = typeof initial === 'function' ? initial() : initial; return [index === 1 ? dashboard : index === 5 ? 'inbox' : value, (next) => updates.push({ call: index, next })]; }; })(),
    useEffect: () => {}, useCallback: (fn) => fn,
    createElement: (type, props, ...children) => typeof type === 'function'
      ? type({ ...props, children: children.length <= 1 ? children[0] : children })
      : { type, props, children },
  };
  const exports = registration.factory((name) => { if (name === 'react') return fakeReact; throw new Error(`unexpected module ${name}`); });
  const provided = {};
  exports.apply({ slots: {
    inject(name, fn) { const value = fn(); if (value && typeof value.next === 'function') value.next(); },
    register(options, component) { provided[options.name] = { options, component }; return () => {}; },
  } });
  const rendered = provided.main.component({});
  const text = (node) => Array.isArray(node) ? node.map(text).join(' ') : node && typeof node === 'object' ? text(node.children) : String(node ?? '');
  const output = text(rendered);
  assert.match(output, /Issue 自动收件与人工审核/);
  assert.match(output, /Real issue in review/);
  assert.match(output, /接受为任务/);
  assert.match(output, /自动回复 unavailable/);
  assert.match(output, /不自动运行模型、发评论或审批 GitHub 写入/);
  assert.match(output, /demo · github_command_failed：TLS handshake timeout/);
  const findButton = (node) => {
    if (!node || typeof node !== 'object') return null;
    if (Array.isArray(node)) { for (const child of node) { const found = findButton(child); if (found) return found; } return null; }
    if (node.type === 'button' && text(node).includes('立即同步')) return node;
    for (const child of node.children ?? []) { const found = findButton(child); if (found) return found; }
    return null;
  };
  await findButton(rendered).props.onClick();
  const errors = updates.filter((update) => update.call === 2).map((update) => update.next);
  const notices = updates.filter((update) => update.call === 3).map((update) => update.next);
  assert.match(errors.at(-1), /Issue 同步有 1 个错误/);
  assert.match(errors.at(-1), /TLS handshake timeout/);
  assert.equal(notices.includes('Issue 同步完成'), false);
});
