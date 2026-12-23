import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, open, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { InstallationFiles } from '../../lib/runner/installation-files.js';
import { collectRuntimeIdentity } from '../../lib/runner/runtime-identity.js';
import { WindowsDirectLauncher } from '../../lib/runner/windows-launcher.js';

const fixtureRoot = fileURLToPath(new URL('../../.attic/unit/', import.meta.url));

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function makeAsar(files, mutate = null) {
  const header = { files: {} };
  const contents = [];
  let offset = 0;
  for (const [name, value] of Object.entries(files)) {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
    let directory = header;
    const segments = name.split('/');
    for (const segment of segments.slice(0, -1)) {
      directory.files[segment] ??= { files: {} };
      directory = directory.files[segment];
    }
    directory.files[segments.at(-1)] = {
      size: bytes.length,
      offset: String(offset),
      integrity: {
        algorithm: 'SHA256',
        hash: digest(bytes),
        blockSize: 4,
        blocks: Array.from({ length: Math.ceil(bytes.length / 4) }, (_, index) => digest(bytes.subarray(index * 4, index * 4 + 4))),
      },
    };
    contents.push(bytes);
    offset += bytes.length;
  }
  mutate?.(header);
  const json = Buffer.from(JSON.stringify(header));
  const archiveHeader = Buffer.alloc(8 + Math.ceil(json.length / 4) * 4);
  archiveHeader.writeUInt32LE(archiveHeader.length - 4, 0);
  archiveHeader.writeUInt32LE(json.length, 4);
  json.copy(archiveHeader, 8);
  const size = Buffer.alloc(8);
  size.writeUInt32LE(4, 0);
  size.writeUInt32LE(archiveHeader.length, 4);
  return Buffer.concat([size, archiveHeader, ...contents]);
}

async function fixture(t) {
  await mkdir(fixtureRoot, { recursive: true });
  const root = await mkdtemp(path.join(fixtureRoot, 'installation-files-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const installRoot = path.join(root, 'install');
  await mkdir(path.join(installRoot, 'resources'), { recursive: true });
  const files = {
    'package.json': '{"version":"1.2.3"}',
    'dsh/package.json': '{"version":"1.2.3"}',
    'dsh/cli.js': 'synthetic CLI',
    'dsh/critical.txt': 'dsh-purge synthetic',
  };
  const archive = makeAsar(files);
  await writeFile(path.join(installRoot, 'resources', 'app.asar'), archive);
  await writeFile(path.join(installRoot, 'desktop.exe'), 'synthetic executable');
  const reference = (name) => ({ path: `resources/app.asar/${name}`, sha256: digest(files[name]) });
  const helperPath = path.join(root, 'synthetic-helper.exe');
  await writeFile(helperPath, 'synthetic helper');
  const manifest = {
    schemaVersion: 1,
    runtimeMode: 'purge-compatible',
    installRoot,
    baselineId: 'synthetic-asar',
    versions: { dsh: '1.2.3', desktop: '1.2.3', node: 'v24.21.0', electron: '44.7.0' },
    launcher: {
      contractRevision: 'windows-direct-v2',
      executable: { path: 'desktop.exe', sha256: digest('synthetic executable') },
      cliEntry: reference('dsh/cli.js'),
    },
    versionFiles: { desktop: reference('package.json'), dsh: reference('dsh/package.json') },
    securityFiles: [reference('dsh/critical.txt')],
    isolation: {
      backend: 'windows-user-wfp-firewall-job',
      nativeHelper: { base: 'controller', path: helperPath, sha256: digest('synthetic helper') },
    },
    profiles: [], plugins: [], patches: [], purgeMarkers: [{ file: reference('dsh/critical.txt'), text: 'dsh-purge' }],
  };
  const manifestPath = path.join(root, 'runtime.json');
  await writeFile(manifestPath, JSON.stringify(manifest));
  return { root, installRoot, files, archive, manifest, manifestPath };
}

function collect(value) {
  return collectRuntimeIdentity(value.manifest, {
    manifestPath: value.manifestPath,
    observedVersions: { node: 'v24.21.0', electron: '44.7.0', cliDsh: '1.2.3', platform: process.platform, arch: process.arch, osBuild: '26100' },
  });
}

test('ASAR files match independent content, block and archive hashes', { skip: process.platform !== 'win32' }, async (t) => {
  const value = await fixture(t);
  const reader = new InstallationFiles(value.installRoot);
  const file = await reader.read('resources/app.asar/dsh/cli.js');
  assert.equal(file.bytes.toString(), value.files['dsh/cli.js']);
  assert.equal(file.canonicalPath, path.join(value.installRoot, 'resources', 'app.asar', 'dsh', 'cli.js'));
  assert.equal(file.archive.sha256, digest(value.archive));
  const identity = await collect(value);
  assert.equal(identity.integrityMatches, true);
  assert.equal(identity.modeMismatch, false);
  assert.equal(identity.identity.securityCriticalFiles[0].archive.sha256, digest(value.archive));
  const changed = makeAsar({ ...value.files, 'extra.txt': 'archive metadata is also bound' });
  await writeFile(path.join(value.installRoot, 'resources', 'app.asar'), changed);
  const next = await collect(value);
  assert.equal(next.integrityMatches, true);
  assert.notEqual(next.fingerprint, identity.fingerprint);
  assert.equal(next.identity.securityCriticalFiles[0].archive.sha256, digest(changed));
});

test('ASAR block corruption, archive links and escaping unpacked links fail closed', { skip: process.platform !== 'win32' }, async (t) => {
  const value = await fixture(t);
  const reader = new InstallationFiles(value.installRoot);
  const corrupt = Buffer.from(value.archive);
  corrupt[corrupt.length - 1] ^= 1;
  await writeFile(path.join(value.installRoot, 'resources', 'app.asar'), corrupt);
  await assert.rejects(() => reader.read('resources/app.asar/dsh/critical.txt'), { code: 'blocked_archive_integrity' });
  await writeFile(path.join(value.installRoot, 'resources', 'app.asar'), makeAsar(value.files, (header) => {
    header.files.dsh.files['cli.js'] = { link: '/dsh/critical.txt' };
  }));
  await assert.rejects(() => new InstallationFiles(value.installRoot).read('resources/app.asar/dsh/cli.js'), { code: 'unsafe_asar_path' });
  const outside = path.join(value.root, 'outside');
  await mkdir(outside);
  await writeFile(path.join(outside, 'escaped.txt'), 'synthetic outside');
  await writeFile(path.join(value.installRoot, 'resources', 'app.asar'), makeAsar({ 'escaped.txt': 'synthetic outside' }, (header) => {
    header.files['escaped.txt'].unpacked = true;
    delete header.files['escaped.txt'].offset;
  }));
  await symlink(outside, path.join(value.installRoot, 'resources', 'app.asar.unpacked'), 'junction');
  await assert.rejects(() => new InstallationFiles(value.installRoot).read('resources/app.asar/escaped.txt'), { code: 'path_outside_root' });
});

test('archive reads support an unwrapped physical filesystem for the Electron host', { skip: process.platform !== 'win32' }, async (t) => {
  const value = await fixture(t);
  const calls = [];
  const fileSystem = {
    realpath: async (candidate) => {
      calls.push(['realpath', candidate]);
      return realpath(candidate);
    },
    open: async (candidate, flags) => {
      calls.push(['open', candidate, flags]);
      return open(candidate, flags);
    },
  };
  const reader = new InstallationFiles(value.installRoot, { fileSystem });
  const file = await reader.read('resources/app.asar/dsh/cli.js');
  assert.equal(file.bytes.toString(), value.files['dsh/cli.js']);
  assert.deepEqual(calls.map(([name]) => name), ['realpath', 'open']);
  assert.equal(calls[0][1], path.join(value.installRoot, 'resources', 'app.asar'));
  assert.equal(process.noAsar, undefined);
});

test('launcher independently verifies an ASAR CLI and keeps fixed argv', { skip: process.platform !== 'win32' }, async (t) => {
  const value = await fixture(t);
  let invocation;
  const launcher = await WindowsDirectLauncher.fromManifest(value.manifest, {
    spawnImpl: (executable, argv, options) => {
      invocation = { executable, argv, options };
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => true;
      process.nextTick(() => {
        child.stdout.emit('data', Buffer.from('1.2.3\n'));
        child.emit('close', 0, null);
      });
      return child;
    },
  });
  const result = await launcher.version();
  assert.equal(result.exitCode, 0);
  assert.deepEqual(invocation.argv, ['--expose-internals', path.join(value.installRoot, 'resources', 'app.asar', 'dsh', 'cli.js'), '--version']);
  assert.equal(invocation.options.shell, false);
  const manifest = structuredClone(value.manifest);
  manifest.launcher.cliEntry.sha256 = '0'.repeat(64);
  await assert.rejects(() => WindowsDirectLauncher.fromManifest(manifest), { code: 'blocked_runtime_integrity' });
});
