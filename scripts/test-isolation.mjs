import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { jcsCanonicalize } from '../lib/security/jcs.js';

const startedAt = new Date();
const artifactBase = process.env.DGA_ISOLATION_ARTIFACT_ROOT ?? path.join(process.env.ProgramData ?? os.tmpdir(), 'dsh-github-agents', 'isolation-tests');
await mkdir(artifactBase, { recursive: true });
const runDirectory = await mkdtemp(path.join(artifactBase, 'run-'));
const workersDirectory = path.join(runDirectory, 'w');
const binaryDirectory = path.join(runDirectory, 'bin');
await mkdir(workersDirectory, { recursive: true });
await mkdir(binaryDirectory, { recursive: true });
const helperPath = path.join(binaryDirectory, 'dga-worker-native.exe');
const fixturePath = path.join(binaryDirectory, 'dga-probe-fixture.exe');
await Promise.all([
  cp(path.resolve('native/windows/bin/dga-worker-native.exe'), helperPath),
  cp(path.resolve('native/windows/bin/dga-probe-fixture.exe'), fixturePath),
]);
const helperSha256 = createHash('sha256').update(await readFile(helperPath)).digest('hex');
const argv = ['--test', '--test-reporter=spec', 'test/isolation/windows.test.js'];
const result = spawnSync(process.execPath, argv, {
  shell: false,
  encoding: 'utf8',
  maxBuffer: 4 * 1024 * 1024,
  env: { ...process.env, DGA_TEST_ISOLATION: '1', DGA_TEST_ISOLATION_HELPER: helperPath, DGA_TEST_ISOLATION_HELPER_SHA256: helperSha256, DGA_TEST_ISOLATION_FIXTURE: fixturePath, DGA_ISOLATION_ARTIFACT_ROOT: runDirectory, NO_COLOR: '1', FORCE_COLOR: '0' },
});
if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
await writeFile(path.join(runDirectory, 'test.log'), result.stdout ?? '');
await writeFile(path.join(runDirectory, 'test-stderr.log'), result.stderr ?? '');

function count(label) {
  const match = result.stdout?.match(new RegExp(`^ℹ ${label} (\\d+)$`, 'm'));
  return match ? Number(match[1]) : null;
}

const tests = {
  tests: count('tests'),
  passed: count('pass'),
  failed: count('fail'),
  cancelled: count('cancelled'),
  skipped: count('skipped'),
};
const records = [];
for (const entry of await readdir(workersDirectory, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  try {
    records.push(JSON.parse(await readFile(path.join(workersDirectory, entry.name, 'outcome.json'), 'utf8')));
  } catch {
    records.push({ testName: entry.name, evidenceUnavailable: true });
  }
}
const workerScenarios = [
  'independent non-admin identity',
  'external ACL denies protected read/write',
  'argv quoting preserves metacharacters as data',
  'loopback network is denied by the external per-user rule',
  'external IPv4 network is denied by the external per-user rule',
  'worker cannot open the controller process with terminate access',
  'background descendant is terminated when the parent exits',
  'controller cancellation terminates parent, child and grandchild',
  'fixed commandId runs through the same real isolated worker',
  'native watchdog terminates the tree',
  'helper termination closes the job and recovery preserves explicit evidence',
];
const utilityScenarios = ['synthetic .cmd direct spawn retains the confirmed EINVAL regression'];
const requiredScenarios = [...workerScenarios, ...utilityScenarios];
const missingScenarios = workerScenarios.filter((expected) => !records.some((record) => record.testName?.includes(expected)));
for (const expected of utilityScenarios) {
  if (!result.stdout?.includes(`✔ ${expected}`)) missingScenarios.push(expected);
}
const incompleteWorkers = records.filter((record) => record.evidenceUnavailable || record.disposal?.state !== 'disposed' || record.disposal.network.activeFilters.length !== 0 || !record.helperSha256).map((record) => record.testName);
const countsPassed = result.status === 0 && !result.error && tests.tests > 0 && tests.failed === 0 && tests.cancelled === 0 && tests.skipped === 0 && tests.passed === tests.tests;
const helpers = [...new Set(records.map((record) => record.helperSha256).filter(Boolean))].sort();
const workerRevisions = records.map((record, index) => ({ index, testName: record.testName, isolationRevision: record.isolationRevision ?? null })).filter((record) => record.isolationRevision);
const revisionBody = jcsCanonicalize({ contract: 'windows-isolation-suite-v2', helperSha256: helpers, workerRevisions });
const isolationPassed = countsPassed && missingScenarios.length === 0 && incompleteWorkers.length === 0 && helpers.length === 1;
const isolationRevision = `windows-isolation-suite-v2:${createHash('sha256').update(revisionBody).digest('hex')}`;
const notRun = (reason) => ({ status: 'not-run', evidence: reason });
const evidence = {
  schemaVersion: 1,
  kind: 'm0-synthetic-windows-isolation',
  runtimeMode: 'purge-compatible',
  synthetic: true,
  realModelInvoked: false,
  realHeadless: false,
  sourceOnlyExport: 'not-run',
  startedAt: startedAt.toISOString(),
  endedAt: new Date().toISOString(),
  command: { executable: process.execPath, argv, shell: false },
  process: { exitCode: result.status, signal: result.signal, error: result.error?.message ?? null },
  tests,
  requiredScenarios,
  missingScenarios,
  incompleteWorkers,
  probeSuiteRevision: 'd0-d7-m0-synthetic-isolation-v2',
  expiresAt: null,
  isolation: {
    status: isolationPassed ? 'passed' : 'failed',
    backend: 'windows-user-wfp-firewall-job',
    revision: isolationRevision,
    helperSha256: helpers,
    workerRevisions,
    scope: 'independent OS user, private HOME, declared protected-path ACLs, IPv4 loopback and non-loopback denial, process visibility and real Job Object tree termination',
    evidence: { log: 'test.log', workers: 'w/*/outcome.json' },
    limitations: [
      'Only explicitly declared protectedPaths were tested; arbitrary world-readable paths are not proven invisible.',
      'The real network probes cover IPv4 loopback and a non-loopback TEST-NET-1 address, not IPv6, every protocol or an approved model proxy.',
      'No real DSH task, model credential route, source-only export or production repository was exercised in this synthetic suite.',
    ],
  },
  probes: {
    D0: notRun('RuntimeService replaces this with its real CLI and integrity probe.'),
    D1: notRun('Real isolated DSH boundary and credential tests require a separately approved model run and source-only workspace.'),
    D2: notRun('This synthetic suite does not exercise controller-owned clone, source-only export or candidate collection.'),
    D3: notRun('Synthetic process-tree probes passed only when isolation.status is passed; no real DSH tool descendants were run.'),
    D4: notRun('Session lifecycle, persistence and recovery have not been verified.'),
    D5: notRun('No real model route, credential fallback or paid model invocation was run.'),
    D6: notRun('This synthetic suite does not exercise SQLite WAL, concurrency, backup or migration.'),
    D7: notRun('Fixed argv and synthetic lifecycle probes do not constitute a real Headless NDJSON session.'),
  },
  usage: { tokens: 'unknown', cost: 'unknown' },
};
const evidencePath = path.join(runDirectory, 'evidence.json');
await writeFile(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`);
process.stdout.write(`DGA_ISOLATION_EVIDENCE=${evidencePath}\n`);
process.exitCode = result.status === 0 && isolationPassed ? 0 : 1;
if (result.error) process.stderr.write(`${result.error.message}\n`);
