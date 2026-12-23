import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const cli = path.join(root, 'bin', 'dga.mjs');
const runtimeManifest = path.join(root, 'runtime.local.json');

function run(args) {
  return spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8', windowsHide: true });
}

test('standalone CLI builds admission from --manifest and wires the real worker port', {
  skip: process.platform !== 'win32' || !existsSync(runtimeManifest) ? 'requires Windows and a local runtime.local.json manifest' : false,
}, async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'dga-cli-wiring-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configPath = path.join(directory, 'config.json');
  const config = {
    schemaVersion: 1, enabled: true,
    repositories: [{
      id: 'demo', fullName: 'owner/repo', baseBranch: 'dev', workspaceDir: directory,
      allowedCommands: [], commands: {}, filePolicy: { deny: [], maxChangedFiles: 10, maxBytes: 1000000 },
    }],
    runtime: { mode: 'purge-compatible', acceptedFingerprints: [] },
    isolation: { backend: 'windows-user-wfp-firewall-job' },
  };
  await writeFile(configPath, JSON.stringify(config));
  const db = path.join(directory, 'controller.sqlite');
  const common = ['--db', db, '--config', configPath, '--manifest', runtimeManifest];

  const created = run(['task', 'create', ...common, '--repo', 'demo', '--issue', '99', '--title', 'CLI wiring probe', '--actor', 'alice']);
  assert.equal(created.status, 0, created.stderr);
  const taskId = JSON.parse(created.stdout).taskId;
  const approvalResult = run(['task', 'request-approval', ...common, '--task', taskId, '--action', 'run', '--actor', 'alice']);
  assert.equal(approvalResult.status, 0, approvalResult.stderr);
  const approval = JSON.parse(approvalResult.stdout);
  assert.match(approval.runtimeFingerprint, /^[a-f0-9]{64}$/);
  assert.equal(approval.runtimeMode, 'purge-compatible');

  const dashboard = run(['task', 'dashboard', ...common]);
  assert.equal(dashboard.status, 0, dashboard.stderr);
  const snapshot = JSON.parse(dashboard.stdout);
  assert.equal(snapshot.runtime.admission.fingerprint, approval.runtimeFingerprint);
  assert.notEqual(snapshot.runtime.admission.decision, 'not-attested');
  assert.ok(!snapshot.runtime.blockers.includes('worker_unavailable'), JSON.stringify(snapshot.runtime.blockers));

  // The manifest alone must not authorize execution. This fixture deliberately
  // has no accepted fingerprint and no D1-D7/isolation evidence, so the real
  // worker path must reject with runtime_not_trusted rather than falling back
  // to worker_unavailable.
  if (snapshot.runtime.admission.decision !== 'trusted') {
    const executed = run(['task', 'execute', ...common, '--task', taskId, '--approval', approval.approvalId, '--actor', 'alice']);
    assert.notEqual(executed.status, 0);
    assert.match(executed.stderr, /runtime_not_trusted/);
    assert.doesNotMatch(executed.stderr, /worker_unavailable/);
  }
});
