import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectRuntimeIdentity } from '../../lib/runner/runtime-identity.js';

const fixtureRoot = fileURLToPath(new URL('../../.attic/unit/', import.meta.url));
const observedVersions = {
  node: 'v24.21.0', electron: '44.7.0', cliDsh: '0.2.2-rc.5',
  platform: process.platform, arch: process.arch, osBuild: '26100',
};

async function fixture(t) {
  await mkdir(fixtureRoot, { recursive: true });
  const root = await mkdtemp(path.join(fixtureRoot, 'runtime-identity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const installRoot = path.join(root, 'install');
  await mkdir(installRoot);
  const files = {
    executable: 'desktop.exe',
    cliEntry: 'cli.js',
    desktop: 'desktop.json',
    dsh: 'dsh.json',
    critical: 'critical.txt',
    profile: 'profiles/dga-dev/cordis.patch.yml',
    overlay: 'base.yml',
    plugin: 'plugins/headless/package.json',
  };
  for (const file of Object.values(files)) await mkdir(path.dirname(path.join(installRoot, file)), { recursive: true });
  await writeFile(path.join(installRoot, files.executable), 'executable');
  await writeFile(path.join(installRoot, files.cliEntry), 'cli');
  await writeFile(path.join(installRoot, files.desktop), JSON.stringify({ version: '0.2.2-rc.5' }));
  await writeFile(path.join(installRoot, files.dsh), JSON.stringify({ version: '0.2.2-rc.5' }));
  await writeFile(path.join(installRoot, files.critical), 'dsh-purge critical');
  await writeFile(path.join(installRoot, files.profile), '- id: tool-web\n  disabled: true\n');
  await writeFile(path.join(installRoot, files.overlay), '- insert: []\n');
  await writeFile(path.join(installRoot, files.plugin), JSON.stringify({ name: 'headless', version: '0.2.2-rc.5' }));
  const helperPath = path.join(root, 'dga-worker-native.exe');
  await writeFile(helperPath, 'synthetic native helper');
  const reference = (file, base) => ({
    ...(base ? { base } : {}),
    path: file,
    sha256: createHash('sha256').update(requireBytes(installRoot, file)).digest('hex'),
  });
  const manifest = {
    schemaVersion: 1,
    runtimeMode: 'purge-compatible',
    installRoot: await realpath(installRoot),
    baselineId: 'synthetic-reviewed-fixture',
    versions: { dsh: '0.2.2-rc.5', desktop: '0.2.2-rc.5', node: 'v24.21.0', electron: '44.7.0' },
    launcher: { contractRevision: 'windows-direct-v2', executable: reference(files.executable), cliEntry: reference(files.cliEntry) },
    versionFiles: { desktop: reference(files.desktop), dsh: reference(files.dsh) },
    securityFiles: [reference(files.critical)],
    isolation: {
      backend: 'windows-user-wfp-firewall-job',
      nativeHelper: { base: 'controller', path: helperPath, sha256: createHash('sha256').update('synthetic native helper').digest('hex') },
    },
    profiles: [{ name: 'dga-dev', manifest: reference(files.profile), overlays: [reference(files.overlay)] }],
    plugins: [{ name: 'headless', version: '0.2.2-rc.5', manifest: reference(files.plugin) }],
    patches: [{ id: 'dsh-purge', files: [reference(files.critical)] }],
    purgeMarkers: [{ file: reference(files.critical), text: 'dsh-purge' }],
  };
  const manifestPath = path.join(root, 'runtime.json');
  await writeFile(manifestPath, JSON.stringify(manifest));
  return { root, installRoot, manifest, manifestPath, files, helperPath };
}

function requireBytes(root, file) {
  return readFileSync(path.join(root, file));
}

function collect(value) {
  return collectRuntimeIdentity(value.manifest, { manifestPath: value.manifestPath, observedVersions });
}

test('identity keeps a complete stable JCS body and SHA-256 fingerprint', async (t) => {
  const value = await fixture(t);
  const first = await collect(value);
  const second = await collect(value);
  assert.equal(first.fingerprint, second.fingerprint);
  assert.equal(first.identityJson, second.identityJson);
  assert.deepEqual(JSON.parse(first.identityJson), first.identity);
  assert.ok(first.identityJson.startsWith('{"arch":'));
  assert.equal(first.fingerprint, createHash('sha256').update(first.identityJson).digest('hex'));
  assert.equal(first.integrityMatches, true);
  assert.equal(first.modeMismatch, false);
  assert.equal(first.runtimeMode, undefined);
  assert.equal(first.identity.runtimeMode, 'purge-compatible');
  assert.equal(first.identity.launcher.contractRevision, 'windows-direct-v2');
  assert.equal(first.identity.profiles[0].name, 'dga-dev');
  assert.equal(first.identity.plugins[0].name, 'headless');
  assert.equal(first.identity.patches[0].id, 'dsh-purge');
  assert.equal(first.identityJson.includes('attestedAt'), false);
  assert.equal(first.identityJson.includes('probeResults'), false);
});

test('a real critical file replacement changes identity and blocks integrity', async (t) => {
  const value = await fixture(t);
  const before = await collect(value);
  await writeFile(path.join(value.installRoot, value.files.critical), 'dsh-purge modified');
  const after = await collect(value);
  assert.notEqual(after.fingerprint, before.fingerprint);
  assert.equal(after.integrityMatches, false);
  assert.equal(after.mismatches.length, 2);
  assert.ok(after.mismatches.every((mismatch) => mismatch.path === value.files.critical));
});

test('unknown patch, profile mutation and runtime version changes produce new fingerprints', async (t) => {
  const value = await fixture(t);
  const baseline = await collect(value);
  await writeFile(path.join(value.installRoot, 'extra-patch.txt'), 'unknown');
  value.manifest.patches.push({
    id: 'unknown-patch',
    files: [{ path: 'extra-patch.txt', sha256: createHash('sha256').update('unknown').digest('hex') }],
  });
  const unknown = await collect(value);
  assert.notEqual(unknown.fingerprint, baseline.fingerprint);
  assert.equal(unknown.integrityMatches, true);
  await writeFile(path.join(value.installRoot, value.files.profile), '- id: tool-web\n  disabled: false\n');
  const profile = await collect(value);
  assert.notEqual(profile.fingerprint, unknown.fingerprint);
  assert.equal(profile.integrityMatches, false);
  const versionManifest = structuredClone(value.manifest);
  versionManifest.versions.node = 'v24.22.0';
  const version = await collect({ ...value, manifest: versionManifest });
  assert.equal(version.integrityMatches, false);
  assert.ok(version.mismatches.some((mismatch) => mismatch.field === 'node'));
});

test('purge markers cannot be declared as upstream or satisfy a mismatched config', async (t) => {
  const value = await fixture(t);
  value.manifest.runtimeMode = 'upstream';
  const collected = await collect(value);
  assert.equal(collected.detectedRuntimeMode, 'purge-compatible');
  assert.equal(collected.modeMismatch, true);
  value.manifest.purgeMarkers[0].text = 'not-present';
  const notDetected = await collect(value);
  assert.equal(notDetected.modeMismatch, false);
  assert.equal(notDetected.integrityMatches, true);
  assert.equal(notDetected.detectedRuntimeMode, 'upstream');
});

test('native helper mutation changes identity and fails integrity', async (t) => {
  const value = await fixture(t);
  const before = await collect(value);
  assert.equal(before.identity.isolation.nativeHelper.sha256, createHash('sha256').update('synthetic native helper').digest('hex'));
  await writeFile(value.helperPath, 'replaced helper');
  const after = await collect(value);
  assert.notEqual(after.fingerprint, before.fingerprint);
  assert.equal(after.integrityMatches, false);
  assert.equal(after.mismatches[0].path, value.helperPath);
});

test('a symlinked security file cannot escape its declared root', async (t) => {
  const value = await fixture(t);
  const link = path.join(value.installRoot, 'escape');
  await symlink(value.root, link, 'junction');
  value.manifest.securityFiles[0].path = 'escape/outside.txt';
  await writeFile(path.join(value.root, 'outside.txt'), 'synthetic');
  await assert.rejects(() => collect(value), { code: 'path_outside_root' });
});
