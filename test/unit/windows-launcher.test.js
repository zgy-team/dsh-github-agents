import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { WindowsDirectLauncher } from '../../lib/runner/windows-launcher.js';

async function manifestFixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'dga-launcher-'));
  const installRoot = path.join(root, 'install');
  await mkdir(installRoot);
  const executable = path.join(installRoot, 'runtime.exe');
  const cliEntry = path.join(installRoot, 'cli.js');
  await writeFile(executable, 'fixture');
  await writeFile(cliEntry, 'export {};');
  const reference = async (filePath) => ({ path: path.basename(filePath), sha256: createHash('sha256').update(await import('node:fs/promises').then(({ readFile }) => readFile(filePath))).digest('hex') });
  const manifest = {
    installRoot,
    runtimeMode: 'upstream',
    launcher: { executable: await reference(executable), cliEntry: await reference(cliEntry) },
    profiles: [{ name: 'headless' }, { name: 'dga-dev' }],
  };
  return { manifest, executable, cliEntry, installRoot };
}

function fakeSpawn(calls, output = '0.0.0\n') {
  return (executable, argv, options) => {
    calls.push({ executable, argv, options });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 1234;
    child.kill = () => true;
    process.nextTick(() => {
      child.stdout.emit('data', Buffer.from(output));
      child.emit('close', 0, null);
    });
    return child;
  };
}

test('verified launcher uses fixed argv, shell:false and no inherited credentials', { skip: process.platform !== 'win32' }, async (t) => {
  const fixture = await manifestFixture(t);
  const calls = [];
  const launcher = await WindowsDirectLauncher.fromManifest(fixture.manifest, { spawnImpl: fakeSpawn(calls) });
  const result = await launcher.version();
  const { minimalEnvironment } = await import('../../lib/runner/windows-launcher.js');
  const isolatedEnvironment = minimalEnvironment({}, { GH_TOKEN: 'synthetic-not-a-real-token', PATH: 'C:\\Windows\\System32', SystemRoot: 'C:\\Windows' });
  assert.equal(isolatedEnvironment.GH_TOKEN, undefined);
  assert.equal(isolatedEnvironment.PATH, 'C:\\Windows\\System32');
  assert.equal(result.exitCode, 0);
  assert.deepEqual(calls[0].argv, ['--expose-internals', fixture.cliEntry, '--version']);
  assert.equal(calls[0].options.shell, false);
  assert.equal(calls[0].options.env.GH_TOKEN, undefined);
  assert.equal(calls[0].options.env.ELECTRON_RUN_AS_NODE, '1');
});

test('headless refuses to start without external isolation', { skip: process.platform !== 'win32' }, async (t) => {
  const fixture = await manifestFixture(t);
  const launcher = await WindowsDirectLauncher.fromManifest(fixture.manifest, { spawnImpl: fakeSpawn([]) });
  await assert.rejects(() => launcher.runHeadless({ profile: 'dga-dev', task: 'synthetic task', cwd: fixture.installRoot }), { code: 'external_isolation_required' });
});

test('headless task is stdin only and profile/argv injection is rejected', { skip: process.platform !== 'win32' }, async (t) => {
  const fixture = await manifestFixture(t);
  const launcher = await WindowsDirectLauncher.fromManifest(fixture.manifest, { spawnImpl: fakeSpawn([]) });
  let request;
  const task = 'synthetic"; calc.exe; --profile other';
  await launcher.runHeadless({
    profile: 'dga-dev',
    task,
    cwd: fixture.installRoot,
    workerLauncher: { run: async (value) => { request = value; return { exitCode: 0 }; } },
  });
  assert.equal(request.launchDigest, undefined);
  await assert.rejects(() => launcher.runHeadless({ profile: 'dga-dev', task, cwd: fixture.installRoot, environment: { dsh_home: 'C:\\controller' }, workerLauncher: { run: async () => ({}) } }), { code: 'reserved_worker_environment' });
  assert.equal(request.input, task);
  assert.equal(request.argv.includes(task), false);
  assert.deepEqual(request.argv.slice(-6), ['--permission-mode', 'workspace-write', '--approval-policy', 'never', '--json', '-']);
  await assert.rejects(() => launcher.runHeadless({ profile: 'dga-dev --help', task, cwd: fixture.installRoot, workerLauncher: { run: async () => ({}) } }), { code: 'argv_injection_rejected' });
  await assert.rejects(() => launcher.runHeadless({ profile: 'unknown', task, cwd: fixture.installRoot, workerLauncher: { run: async () => ({}) } }), { code: 'profile_not_approved' });
});

test('purge-compatible Headless does not require internal permission services', { skip: process.platform !== 'win32' }, async (t) => {
  const fixture = await manifestFixture(t);
  fixture.manifest.runtimeMode = 'purge-compatible';
  const launcher = await WindowsDirectLauncher.fromManifest(fixture.manifest, { spawnImpl: fakeSpawn([]) });
  let request;
  await launcher.runHeadless({
    profile: 'dga-dev', task: 'synthetic task', cwd: fixture.installRoot,
    workerLauncher: { run: async (value) => { request = value; return { exitCode: 0 }; } },
  });
  assert.equal(launcher.runtimeMode, 'purge-compatible');
  assert.deepEqual(request.argv, [...launcher.baseArgv, '--profile', 'dga-dev', '--json', '-']);
  assert.equal(request.argv.includes('--permission-mode'), false);
  assert.equal(request.argv.includes('--approval-policy'), false);
  await assert.rejects(() => WindowsDirectLauncher.fromManifest(fixture.manifest, { runtimeMode: 'upstream' }), { code: 'invalid_launcher_manifest' });
});

test('launcher rejects a missing or unsupported runtime mode', { skip: process.platform !== 'win32' }, async (t) => {
  const fixture = await manifestFixture(t);
  delete fixture.manifest.runtimeMode;
  await assert.rejects(() => WindowsDirectLauncher.fromManifest(fixture.manifest), { code: 'invalid_launcher_manifest' });
  fixture.manifest.runtimeMode = 'full-access';
  await assert.rejects(() => WindowsDirectLauncher.fromManifest(fixture.manifest), { code: 'invalid_launcher_manifest' });
});
