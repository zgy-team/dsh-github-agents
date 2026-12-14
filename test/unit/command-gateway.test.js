import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CommandGateway } from '../../lib/runner/command-gateway.js';
import { jcsCanonicalize } from '../../lib/security/jcs.js';

async function fixture(t, overrides = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'dga-command-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const executable = path.join(root, 'fixture.exe');
  await writeFile(executable, 'synthetic executable, not a real command');
  const executableSha256 = createHash('sha256').update(await readFile(executable)).digest('hex');
  const definition = {
    id: 'test.fixed',
    executable,
    executableSha256,
    argv: ['--fixed', 'with space', ';not-a-shell'],
    cwd: '.',
    env: { SystemRoot: 'C:\\Windows', FIXED_VALUE: 'synthetic-not-a-credential' },
    timeoutMs: 15000,
    ...overrides,
  };
  const calls = [];
  const workerLauncher = {
    root,
    isolationRevision: 'synthetic-adapter-only',
    run: async (request) => {
      calls.push(request);
      return { process: { exitCode: 0 }, stopEvidence: { treeStopped: true }, launch: { launchDigest: 'a'.repeat(64) } };
    },
  };
  return { root, executable, executableSha256, definition, calls, workerLauncher };
}

test('gateway binds a fixed command and hashes its executable before each execution', { skip: process.platform !== 'win32' }, async (t) => {
  const { definition, calls, workerLauncher, executable, executableSha256 } = await fixture(t, { allowStdin: true });
  let verified = 0;
  const gateway = new CommandGateway({ workspaceRoot: workerLauncher.root, commands: [definition], verifyExecutable: async (actual, expected) => {
    verified += 1;
    assert.equal(actual, executable);
    assert.equal(expected, executableSha256);
    return true;
  } });
  const output = await gateway.execute({ commandId: 'test.fixed', input: 'synthetic stdin' }, workerLauncher);
  assert.equal(output.reportedOnly, true);
  assert.match(output.commandDigest, /^[0-9a-f]{64}$/);
  assert.equal(verified, 1);
  assert.deepEqual(calls[0].argv, definition.argv);
  assert.equal(calls[0].cwd, workerLauncher.root);
  assert.equal(calls[0].timeoutMs, 15000);
  assert.deepEqual(calls[0].env, definition.env);
  assert.equal(calls[0].launchDigest, undefined);
  assert.equal(output.commandDigest, createHash('sha256').update(jcsCanonicalize({ commandId: definition.id, executableSha256, launchDigest: 'a'.repeat(64) }), 'utf8').digest('hex'));
  await gateway.execute({ commandId: 'test.fixed' }, workerLauncher);
  assert.equal(verified, 2);
});

test('unknown commands and arbitrary argv, shell, cwd, env or timeout are rejected', { skip: process.platform !== 'win32' }, async (t) => {
  const { definition, calls, workerLauncher } = await fixture(t);
  const gateway = new CommandGateway({ workspaceRoot: workerLauncher.root, commands: [definition] });
  for (const request of [
    { commandId: 'unknown' },
    { commandId: 'test.fixed', argv: ['calc.exe'] },
    { commandId: 'test.fixed', shell: 'calc.exe' },
    { commandId: 'test.fixed', cwd: '..' },
    { commandId: 'test.fixed', env: { GH_TOKEN: 'synthetic' } },
    { commandId: 'test.fixed', timeoutMs: 1 },
  ]) {
    await assert.rejects(() => gateway.execute(request, workerLauncher), { code: /command_not_approved|argv_injection_rejected/ });
  }
  await assert.rejects(() => gateway.execute({ commandId: 'test.fixed', input: 'not allowed' }, workerLauncher), { code: 'stdin_not_allowed' });
  assert.equal(calls.length, 0);
});

test('registry rejects escaping cwd, unsafe environment and unhashed executables', { skip: process.platform !== 'win32' }, async (t) => {
  const { definition, root } = await fixture(t);
  for (const overrides of [
    { cwd: '../outside' },
    { executableSha256: 'not-a-hash' },
    { executable: 'C:\\fixture.cmd' },
    { env: { Path: 'one', PATH: 'two' } },
    { env: { HOME: 'C:\\controller' } },
    { env: { dsh_home: 'C:\\controller' } },
    { env: { 'BAD=NAME': 'value' } },
    { timeoutMs: 0 },
  ]) {
    assert.throws(() => new CommandGateway({ workspaceRoot: root, commands: [{ ...definition, ...overrides }] }), { code: /invalid_command_registry|unsafe_launcher/ });
  }
});

test('integrity mismatch and an unprepared worker fail closed', { skip: process.platform !== 'win32' }, async (t) => {
  const { definition, executable, workerLauncher } = await fixture(t);
  const gateway = new CommandGateway({ workspaceRoot: workerLauncher.root, commands: [definition] });
  await assert.rejects(() => gateway.execute({ commandId: 'test.fixed' }, { run: async () => ({}) }), { code: 'external_isolation_required' });
  await writeFile(executable, 'changed');
  await assert.rejects(() => gateway.execute({ commandId: 'test.fixed' }, workerLauncher), { code: 'command_integrity_mismatch' });
});
