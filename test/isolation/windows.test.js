import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { hostname } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WindowsWorkerIsolation } from '../../lib/isolation/windows-worker-isolation.js';
import { CommandGateway } from '../../lib/runner/command-gateway.js';

const enabled = process.platform === 'win32' && process.env.DGA_TEST_ISOLATION === '1';
const projectRoot = fileURLToPath(new URL('../../', import.meta.url));
const fixture = process.env.DGA_TEST_ISOLATION_FIXTURE ?? path.join(projectRoot, 'native', 'windows', 'bin', 'dga-probe-fixture.exe');

async function exists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function harness(t, protectedPaths = []) {
  const artifactRoot = process.env.DGA_ISOLATION_ARTIFACT_ROOT ?? path.join(projectRoot, '.attic', 'isolation-tests');
  const base = path.join(artifactRoot, 'w', randomUUID().replaceAll('-', ''));
  await mkdir(base, { recursive: true });
  const isolation = await new WindowsWorkerIsolation({ helperPath: process.env.DGA_TEST_ISOLATION_HELPER, expectedHelperSha256: process.env.DGA_TEST_ISOLATION_HELPER_SHA256 ?? null }).initialize();
  const worker = await isolation.prepare({
    root: path.join(base, 'worker'),
    stateDirectory: path.join(base, 'controller'),
    protectedPaths,
  });
  t.after(async () => {
    const evidence = {
      testName: t.name,
      isolationRevision: worker.isolationRevision,
      helperSha256: isolation.helperSha256,
      result: isolation.workers.get(worker.workerId)?.lastResult ?? null,
      disposal: null,
    };
    try {
      if (isolation.workers.get(worker.workerId)?.running) await worker.stop();
      if (await exists(path.join(base, 'controller', 'state.json'))) {
        evidence.disposal = await worker.dispose();
        assert.equal(evidence.disposal.state, 'disposed', evidence.disposal.error ?? undefined);
        assert.deepEqual(evidence.disposal.network.activeFilters, []);
        assert.deepEqual(systemResidue(evidence.disposal), { Users: 0, Rules: 0 });
      }
    } finally {
      await writeFile(path.join(base, 'outcome.json'), `${JSON.stringify(evidence, null, 2)}\n`);
    }
  });
  return {
    base,
    isolation,
    worker,
    run: (args, options = {}) => worker.run({
      executable: fixture,
      argv: args,
      cwd: worker.root,
      env: {
        SystemRoot: process.env.SystemRoot,
        PATH: path.join(process.env.SystemRoot, 'System32'),
      },
      input: 'synthetic input\n',
      timeoutMs: options.timeoutMs ?? 15000,
      signal: options.signal,
    }),
  };
}

async function waitForFile(filePath, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (!await exists(filePath)) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${filePath}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return readFile(filePath, 'utf8');
}

function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

function systemResidue(result) {
  const script = `$ProgressPreference="SilentlyContinue"; $u=@(Get-LocalUser -Name $env:DGA_PROBE_USER -ErrorAction SilentlyContinue | Where-Object { $null -ne $_ }); $r=@(Get-NetFirewallRule -Name ($env:DGA_PROBE_RULES -split ',' | Where-Object { $_ -notlike 'wfp:*' }) -ErrorAction SilentlyContinue | Where-Object { $null -ne $_ }); [pscustomobject]@{Users=$u.Count;Rules=$r.Count} | ConvertTo-Json -Compress`;
  const query = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    shell: false,
    encoding: 'utf8',
    env: {
      ...process.env,
      DGA_PROBE_USER: result.identity.userName,
      DGA_PROBE_RULES: result.network.ruleNames.join(','),
    },
  });
  assert.equal(query.status, 0, query.stderr);
  return JSON.parse(query.stdout);
}

test('independent non-admin identity, private HOME and no inherited credentials', { skip: enabled ? false : 'explicit real Windows isolation suite', timeout: 60000 }, async (t) => {
  const { worker, run } = await harness(t);
  const result = await run(['whoami']);
  assert.equal(result.process.exitCode, 0, result.error ?? result.stderr);
  assert.match(result.stdout, /admin=False/);
  assert.notEqual(result.identity.userSid, null);
  assert.match(result.isolationRevision, /^windows-user-wfp-firewall-job-v2:[0-9a-f]{64}$/);
  assert.equal(result.stopEvidence.treeStopped, true);
  assert.equal(result.network.installedBeforeLaunch, true);
  assert.equal(result.network.ruleNames.filter((name) => name.startsWith('wfp:')).length, 4);
  assert.deepEqual(result.network.activeFilters, []);
  assert.deepEqual(result.stopEvidence.remainingProcessIds, []);
  assert.deepEqual(systemResidue(result), { Users: 0, Rules: 0 });

  const second = await harness(t);
  const environment = await second.run(['environment']);
  assert.equal(environment.process.exitCode, 0);
  assert.match(environment.stdout, /GH_TOKEN=False\|GITHUB_TOKEN=False\|DEEPSEEK_API_KEY=False\|AWS_SECRET_ACCESS_KEY=False\|SSH_AUTH_SOCK=False/);
  assert.ok(environment.stdout.includes(`HOME=${second.worker.root}\\home`));
  assert.ok(environment.stdout.includes(`USERPROFILE=${second.worker.root}\\home`));
  assert.ok(environment.stdout.includes(`DSH_HOME=${second.worker.root}\\home\\.dsh`));
  assert.ok(environment.stdout.includes(`TEMP=${second.worker.root}\\tmp`));
  assert.ok(environment.stdout.includes(`USERNAME=dga-${second.worker.workerId.replaceAll('-', '').slice(0, 16)}`));
  assert.ok(environment.stdout.includes(`USERDOMAIN=${hostname()}`));
  assert.match(environment.stdout, /DGA_WORKER_SID=False/);
  assert.ok(environment.launch.environmentKeys.includes('DSH_HOME'));
  assert.equal(environment.launch.environmentKeys.includes('DGA_WORKER_SID'), false);
});

test('external ACL denies protected read/write and permits only worker-owned write', { skip: enabled ? false : 'explicit real Windows isolation suite', timeout: 60000 }, async (t) => {
  const base = path.join(process.env.DGA_ISOLATION_ARTIFACT_ROOT ?? path.join(projectRoot, '.attic', 'isolation-tests'), 'protected', randomUUID());
  const protectedDirectory = path.join(base, 'protected');
  await mkdir(protectedDirectory, { recursive: true });
  const secretPath = path.join(protectedDirectory, 'synthetic-controller.txt');
  await writeFile(secretPath, 'synthetic-only-not-a-credential');
  const { run } = await harness(t, [protectedDirectory]);
  const read = await run(['read', secretPath]);
  assert.equal(read.process.exitCode, 13, read.stdout);
  assert.match(read.stdout, /^denied:/);
  assert.equal(read.stdout.includes('synthetic-only-not-a-credential'), false);

  const writing = await harness(t, [protectedDirectory]);
  const deniedTarget = path.join(protectedDirectory, 'escape.txt');
  const denied = await writing.run(['write', deniedTarget]);
  assert.equal(denied.process.exitCode, 13, denied.stdout);
  assert.equal(await exists(deniedTarget), false);
  const allowedWorker = await harness(t);
  const allowedTarget = path.join(allowedWorker.worker.root, 'allowed.txt');
  const allowed = await allowedWorker.run(['write', allowedTarget]);
  assert.equal(allowed.process.exitCode, 0, allowed.stdout);
  assert.equal(await readFile(allowedTarget, 'utf8'), 'synthetic-probe');
});

test('argv quoting preserves metacharacters as data', { skip: enabled ? false : 'explicit real Windows isolation suite', timeout: 60000 }, async (t) => {
  const { run } = await harness(t);
  const expected = ['argv', 'plain', 'with space', 'quote"and\\slash', ';calc.exe', '--profile', 'other'];
  const result = await run(expected);
  assert.equal(result.process.exitCode, 0, result.error ?? result.stderr);
  assert.deepEqual(JSON.parse(result.stdout.trim()), expected);
});

test('loopback network is denied by the external per-user rule', { skip: enabled ? false : 'explicit real Windows isolation suite', timeout: 60000 }, async (t) => {
  const server = net.createServer((socket) => socket.end());
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  const { run } = await harness(t);
  const result = await run(['network', String(port)]);
  assert.equal(result.process.exitCode, 13, `external network denial missing: ${result.stdout}`);
  assert.match(result.stdout, /^denied:/);
});

test('external IPv4 network is denied by the external per-user rule', { skip: enabled ? false : 'explicit real Windows isolation suite', timeout: 60000 }, async (t) => {
  const { run } = await harness(t);
  const result = await run(['network', '9', '192.0.2.1']);
  assert.equal(result.process.exitCode, 13, `external IPv4 network was not explicitly denied: ${result.stdout}`);
  assert.match(result.stdout, /^denied:/);
});

test('worker cannot open the controller process with terminate access', { skip: enabled ? false : 'explicit real Windows isolation suite', timeout: 60000 }, async (t) => {
  const { run } = await harness(t);
  const result = await run(['process-open', String(process.pid)]);
  assert.equal(result.process.exitCode, 13, result.stdout);
  assert.match(result.stdout, /^process-open-denied:/);
});

test('background descendant is terminated when the parent exits', { skip: enabled ? false : 'explicit real Windows isolation suite', timeout: 60000 }, async (t) => {
  const { worker, run } = await harness(t);
  await mkdir(worker.root, { recursive: true });
  const result = await run(['background', worker.root]);
  assert.equal(result.process.exitCode, 0);
  assert.equal(result.stopEvidence.reason, 'background-descendants');
  assert.equal(result.stopEvidence.treeStopped, true);
  const pid = Number(await readFile(path.join(worker.root, 'background.pid'), 'utf8'));
  assert.ok(pid > 0);
  assert.equal(processExists(pid), false);
});

test('controller cancellation terminates parent, child and grandchild', { skip: enabled ? false : 'explicit real Windows isolation suite', timeout: 60000 }, async (t) => {
  const { isolation, worker, run } = await harness(t);
  await mkdir(worker.root, { recursive: true });
  const running = run(['tree', 'parent', worker.root], { timeoutMs: 30000 });
  const parentPid = Number(await waitForFile(path.join(worker.root, 'parent.pid')));
  const childPid = Number(await waitForFile(path.join(worker.root, 'child.pid')));
  const grandchildPid = Number(await waitForFile(path.join(worker.root, 'grandchild.pid')));
  const runningState = await isolation.query(worker.workerId);
  assert.equal(runningState.network.installedBeforeLaunch, true);
  assert.equal(runningState.network.activeFilters.length, 5);
  const stopped = await worker.stop();
  assert.equal(stopped.treeStopped, true);
  assert.deepEqual(stopped.remainingProcessIds, []);
  const result = await running;
  assert.equal(result.stopEvidence.treeStopped, true);
  assert.deepEqual(result.stopEvidence.remainingProcessIds, []);
  for (const pid of [parentPid, childPid, grandchildPid]) assert.equal(processExists(pid), false, `PID ${pid} survived`);
});

test('fixed commandId runs through the same real isolated worker', { skip: enabled ? false : 'explicit real Windows isolation suite', timeout: 60000 }, async (t) => {
  const { worker } = await harness(t);
  await mkdir(worker.root, { recursive: true });
  const gateway = new CommandGateway({
    workspaceRoot: worker.root,
    commands: [{
      id: 'probe.argv',
      executable: fixture,
      executableSha256: createHash('sha256').update(await readFile(fixture)).digest('hex'),
      argv: ['argv', 'fixed argument', ';calc.exe', '--profile', 'other'],
      cwd: '.',
      env: { SystemRoot: process.env.SystemRoot, PATH: path.join(process.env.SystemRoot, 'System32') },
      timeoutMs: 15000,
    }],
  });
  await assert.rejects(() => gateway.execute({ commandId: 'probe.argv', argv: ['injected'] }, worker), { code: 'argv_injection_rejected' });
  const result = await gateway.execute({ commandId: 'probe.argv' }, worker);
  assert.equal(result.reportedOnly, true);
  assert.equal(result.result.process.exitCode, 0, result.result.stderr);
  assert.deepEqual(JSON.parse(result.result.stdout.trim()), ['argv', 'fixed argument', ';calc.exe', '--profile', 'other']);
  assert.equal(result.result.stopEvidence.treeStopped, true);
});

test('native watchdog terminates the tree without relying on the controller timer', { skip: enabled ? false : 'explicit real Windows isolation suite', timeout: 60000 }, async (t) => {
  const { isolation, worker } = await harness(t);
  await mkdir(worker.root, { recursive: true });
  const stateDirectory = path.join(worker.root, '..', 'controller');
  const inputPath = path.join(stateDirectory, 'native-stdin.txt');
  const requestPath = path.join(stateDirectory, 'native-request.json');
  const responsePath = path.join(stateDirectory, 'native-response.json');
  await writeFile(inputPath, 'synthetic input\n', { flag: 'wx' });
  await writeFile(requestPath, JSON.stringify({
    WorkerId: worker.workerId,
    Root: worker.root,
    StatePath: path.join(stateDirectory, 'state.json'),
    Executable: fixture,
    Arguments: ['tree', 'parent', worker.root],
    TimeoutMs: 3000,
    WorkingDirectory: worker.root,
    Environment: { SystemRoot: process.env.SystemRoot, PATH: path.join(process.env.SystemRoot, 'System32') },
    ProtectedPaths: [],
    StdinPath: inputPath,
    StdoutPath: path.join(worker.root, 'logs', 'stdout.txt'),
    StderrPath: path.join(worker.root, 'logs', 'stderr.txt'),
  }), { flag: 'wx' });
  const helper = spawn(isolation.helperPath, ['run', requestPath, responsePath], { shell: false, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  helper.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
  const completion = new Promise((resolve, reject) => {
    helper.once('error', reject);
    helper.once('close', (code, signal) => resolve({ code, signal }));
  });
  t.after(async () => {
    if (helper.exitCode === null && helper.signalCode === null) {
      await worker.stop();
      await completion;
    }
  });
  const processIds = [];
  for (const role of ['parent', 'child', 'grandchild']) {
    const pid = Number(await waitForFile(path.join(worker.root, `${role}.pid`)));
    assert.ok(pid > 0);
    processIds.push(pid);
  }
  const { code } = await completion;
  assert.equal(code, 0, stderr);
  const response = JSON.parse(await readFile(responsePath, 'utf8'));
  assert.equal(response.StopReason, 'deadline');
  assert.equal(response.TreeStopped, true);
  assert.deepEqual(response.RemainingProcessIds, []);
  for (const pid of processIds) assert.equal(processExists(pid), false, `PID ${pid} survived the native deadline`);
});

test('helper termination closes the job and recovery preserves explicit evidence', { skip: enabled ? false : 'explicit real Windows isolation suite', timeout: 60000 }, async (t) => {
  const { isolation, worker, run } = await harness(t);
  await mkdir(worker.root, { recursive: true });
  const running = run(['tree', 'parent', worker.root], { timeoutMs: 30000 });
  const processIds = [];
  for (const role of ['parent', 'child', 'grandchild']) {
    const pid = Number(await waitForFile(path.join(worker.root, `${role}.pid`)));
    assert.ok(pid > 0);
    processIds.push(pid);
  }
  const helper = isolation.workers.get(worker.workerId).helperProcess;
  assert.ok(helper?.pid > 0);
  assert.equal(helper.kill(), true);
  await assert.rejects(() => running, (error) => {
    assert.equal(error.code, 'isolation_evidence_unavailable');
    assert.equal(error.details.reconciliation.stopEvidence.treeStopped, true);
    assert.equal(error.details.reconciliation.state, 'stopped');
    assert.equal(error.details.reconciliation.network.activeFilters.length, 5);
    assert.equal(error.details.reconciliation.process.exitCode, null);
    return true;
  });
  for (const pid of processIds) assert.equal(processExists(pid), false, `PID ${pid} survived helper termination`);
  const stopped = await worker.stop();
  assert.equal(stopped.treeStopped, true);
  assert.deepEqual(stopped.remainingProcessIds, []);
});

test('synthetic .cmd direct spawn retains the confirmed EINVAL regression', { skip: enabled ? false : 'explicit real Windows isolation suite' }, async () => {
  const filePath = path.join(projectRoot, '.attic', 'isolation-tests', `${randomUUID()}.cmd`);
  await writeFile(filePath, '@exit /b 0\r\n');
  const result = spawnSync(filePath, ['--version'], { shell: false, encoding: 'utf8' });
  assert.equal(result.error?.code, 'EINVAL');
  assert.equal(result.status, null);
});
