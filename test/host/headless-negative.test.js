import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { RuntimeService } from '../../lib/app/index.js';
import { parseHeadlessOutput } from '../../lib/domain/headless-ndjson.js';
import { WindowsWorkerIsolation } from '../../lib/isolation/windows-worker-isolation.js';
import { loadRuntimeManifest, loadNativeHelper } from '../../lib/runner/runtime-identity.js';
import { provisionWorkerProfile } from '../../lib/worker/profile-provisioner.js';

const manifestPath = process.env.DGA_RUNTIME_MANIFEST;
const enabled = process.platform === 'win32' && manifestPath && process.env.DGA_TEST_ISOLATION === '1';
const runtimeAdmission = enabled ? await new RuntimeService().attest({ manifestPath }) : null;

function assertNoResidue(result) {
  const script = `$u=@(Get-LocalUser -Name $env:DGA_USER -ErrorAction SilentlyContinue | Where-Object { $null -ne $_ }); $r=@(Get-NetFirewallRule -Name ($env:DGA_RULES -split ',' | Where-Object { $_ -notlike 'wfp:*' }) -ErrorAction SilentlyContinue | Where-Object { $null -ne $_ }); [pscustomobject]@{Users=$u.Count;Rules=$r.Count} | ConvertTo-Json -Compress`;
  const query = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    shell: false,
    encoding: 'utf8',
    env: { ...process.env, DGA_USER: result.identity.userName, DGA_RULES: result.network.ruleNames.join(',') },
  });
  assert.equal(query.status, 0, query.stderr);
  assert.deepEqual(JSON.parse(query.stdout), { Users: 0, Rules: 0 });
}

test('real isolated Headless fails closed without credentials and never counts as model completion', {
  skip: !enabled
    ? 'explicit no-credential real Headless probe requires DGA_RUNTIME_MANIFEST and DGA_TEST_ISOLATION=1'
    : runtimeAdmission.attestation.decision === 'blocked'
      ? 'not-run: runtime attestation is blocked; no Headless process or worker is created'
      : false,
  timeout: 120000,
}, async (t) => {
  const artifactRoot = process.env.DGA_ISOLATION_ARTIFACT_ROOT ?? path.join(process.env.ProgramData ?? os.tmpdir(), 'dsh-github-agents', 'headless-negative');
  await mkdir(artifactRoot, { recursive: true });
  const base = await mkdtemp(path.join(artifactRoot, 'run-'));
  const root = path.join(base, 'worker');
  const stateDirectory = path.join(base, 'controller');
  await mkdir(root, { recursive: true });
  await writeFile(path.join(root, 'synthetic-source.txt'), 'synthetic source only; no repository or credentials\n');
  const { manifest } = await loadRuntimeManifest(manifestPath);
  const launcher = await new RuntimeService().createLauncher(manifest);
  const nativeHelper = await loadNativeHelper(manifest);
  assert.ok(nativeHelper, 'runtime manifest must bind a native helper');
  const isolation = await new WindowsWorkerIsolation({
    helperPath: nativeHelper.resolvedPath,
    expectedHelperSha256: nativeHelper.expectedSha256,
  }).initialize();
  const worker = await isolation.prepare({ root, stateDirectory, protectedPaths: [stateDirectory] });
  let result = null;
  let disposal = null;
  let profile = null;
  t.after(async () => {
    try {
      if (isolation.workers.get(worker.workerId)?.running) await worker.stop();
      disposal = await worker.dispose();
      assert.equal(disposal.state, 'disposed', disposal.error ?? undefined);
      assert.deepEqual(disposal.network.activeFilters, []);
      assertNoResidue(disposal);
    } finally {
      await writeFile(path.join(base, 'evidence.json'), `${JSON.stringify({
        synthetic: true,
        realModelInvoked: false,
        modelCompletion: 'not-run',
        scope: 'real Headless no-credential negative only; not D1/D3/D5 or full D7',
        profile,
        result,
        disposal,
        usage: { tokens: 'unknown', cost: 'unknown' },
      }, null, 2)}\n`);
    }
  });
  profile = await provisionWorkerProfile({ manifest, manifestPath, workerRoot: root, profileName: 'dga-dev' });
  assert.equal(profile.name, 'dga-dev');
  assert.equal(profile.files.length, 2);
  result = await launcher.runHeadless({
    profile: 'dga-dev',
    task: 'synthetic no-model negative; do not use tools or call a provider',
    cwd: root,
    environment: { DSH_TELEMETRY_DISABLED: '1' },
    timeoutMs: 60000,
    workerLauncher: worker,
  });
  assert.equal(result.stopEvidence.treeStopped, true);
  assert.equal(result.outputCollected, true);
  assert.equal(result.network.installedBeforeLaunch, true);
  assert.equal(result.helper.exitCode, 0, result.helper.stderr);
  assert.notEqual(result.process.exitCode, 0, `unexpected no-credential success: ${result.stdout}`);
  assert.equal(result.launch.environmentKeys.some((name) => /TOKEN|SECRET|API_KEY|AUTH/i.test(name)), false);
  const diagnosticOutput = `${result.stdout}\n${result.stderr}`;
  assert.doesNotMatch(diagnosticOutput, /permissionPresets|waiting for service/i);
  const events = result.stdout.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  assert.ok(events.length > 0, `no NDJSON failure event: ${result.stderr}`);
  assert.ok(['session', 'error'].includes(events[0].type));
  const failureEvent = events.find((event) => event.type === 'error' || (event.type === 'final' && event.reason?.kind === 'error'));
  const failure = failureEvent?.type === 'error' ? failureEvent : failureEvent?.reason?.error;
  assert.equal(failure?.code, 'MISSING_CREDENTIAL', `no provider/credential failure event: ${result.stderr}`);
  assert.match(failure?.message ?? '', /no API key for provider route/i);
  assert.equal(events.some((event) => event.type === 'final' && event.reason?.kind === 'completed'), false);
  assert.throws(() => parseHeadlessOutput(result.stdout, result), { code: /headless_error_event|missing_final|headless_process_failed|headless_turn_incomplete/ });
});
