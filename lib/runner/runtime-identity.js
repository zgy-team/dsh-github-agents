import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { assert, DgaError } from '../domain/errors.js';
import { jcsCanonicalize } from '../security/jcs.js';
import { InstallationFiles } from './installation-files.js';

const HEX_SHA256 = /^[0-9a-f]{64}$/;
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function canonicalPath(value) {
  return process.platform === 'win32' ? value.replaceAll('/', '\\') : value;
}

function resolveInside(root, candidate) {
  const relative = path.relative(root, candidate);
  if (relative === '') return candidate;
  assert(!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`), 'path_outside_root', 'path escapes its declared root');
  return candidate;
}

async function canonicalRoot(root) {
  return realpath(path.resolve(root));
}

async function hashReference(reference, roots) {
  assert(reference && typeof reference === 'object' && !Array.isArray(reference), 'invalid_runtime_manifest', 'file reference must be an object');
  const base = reference.base ?? 'installation';
  assert(base === 'installation' || base === 'manifest' || base === 'controller', 'invalid_runtime_manifest', `unsupported file base ${base}`);
  assert(typeof reference.path === 'string' && reference.path.length > 0, 'invalid_runtime_manifest', 'file path is required');
  const controllerFile = base === 'controller';
  assert(controllerFile ? path.isAbsolute(reference.path) : !path.isAbsolute(reference.path), 'invalid_runtime_manifest', controllerFile ? 'controller file path must be absolute' : 'file path must be relative');
  assert(!reference.path.includes('\0'), 'invalid_runtime_manifest', 'file path cannot contain NUL');
  assert(HEX_SHA256.test(reference.sha256), 'invalid_runtime_manifest', `invalid expected SHA-256 for ${reference.path}`);
  const root = controllerFile ? path.dirname(path.resolve(reference.path)) : roots[base];
  const relativePath = controllerFile ? path.basename(reference.path) : reference.path;
  resolveInside(root, path.resolve(root, relativePath));
  const file = await (controllerFile ? new InstallationFiles(root) : roots.readers[base]).read(relativePath);
  const bytes = file.bytes;
  const actualSha256 = createHash('sha256').update(bytes).digest('hex');
  return {
    base,
    path: canonicalPath(reference.path.split(/[\\/]/).join(path.sep)),
    canonicalPath: base === 'manifest' || base === 'controller' ? canonicalPath(file.canonicalPath) : undefined,
    resolvedPath: file.canonicalPath,
    archive: file.archive ? { path: canonicalPath(file.archive.path), sha256: file.archive.sha256 } : undefined,
    sha256: actualSha256,
    expectedSha256: reference.sha256,
    matches: actualSha256 === reference.sha256,
    bytes,
  };
}

function publicFile(file) {
  const result = { path: file.path, sha256: file.sha256 };
  if (file.archive !== undefined) result.archive = file.archive;
  if (file.canonicalPath !== undefined) result.canonicalPath = file.canonicalPath;
  return result;
}

async function hashReferences(references, roots) {
  assert(Array.isArray(references), 'invalid_runtime_manifest', 'file list must be an array');
  return Promise.all(references.map((reference) => hashReference(reference, roots)));
}

function assertManifest(manifest) {
  assert(manifest && typeof manifest === 'object' && !Array.isArray(manifest), 'invalid_runtime_manifest', 'manifest must be an object');
  assert(manifest.schemaVersion === 1, 'invalid_runtime_manifest', 'schemaVersion must be 1');
  assert(manifest.runtimeMode === 'upstream' || manifest.runtimeMode === 'purge-compatible', 'invalid_runtime_manifest', 'invalid runtime mode');
  assert(typeof manifest.installRoot === 'string' && manifest.installRoot.length > 0, 'invalid_runtime_manifest', 'installRoot is required');
  assert(manifest.launcher && typeof manifest.launcher === 'object', 'invalid_runtime_manifest', 'launcher is required');
  assert(manifest.launcher.contractRevision === 'windows-direct-v2', 'invalid_runtime_manifest', 'unsupported launcher contract');
  assert(manifest.versions && typeof manifest.versions === 'object', 'invalid_runtime_manifest', 'versions are required');
  assert(manifest.versionFiles && typeof manifest.versionFiles === 'object', 'invalid_runtime_manifest', 'versionFiles are required');
  assert(Array.isArray(manifest.purgeMarkers), 'invalid_runtime_manifest', 'purgeMarkers must be an array');
}

async function readPackageVersion(reference, roots) {
  const file = await hashReference(reference, roots);
  const packageJson = JSON.parse(file.bytes.toString('utf8'));
  assert(typeof packageJson.version === 'string', 'invalid_runtime_manifest', `package version missing in ${reference.path}`);
  return { file, version: packageJson.version };
}

export async function loadNativeHelper(manifest, { requireMatches = true } = {}) {
  const reference = manifest.isolation?.nativeHelper;
  if (!reference) return null;
  assert(manifest.isolation.backend === 'windows-user-wfp-firewall-job', 'invalid_runtime_manifest', 'unsupported native isolation backend');
  assert(reference.base === 'controller' && /^[A-Za-z]:[\\/]/.test(reference.path ?? '') && path.extname(reference.path).toLowerCase() === '.exe', 'invalid_runtime_manifest', 'native helper must be a controller-bound absolute .exe path');
  const file = await hashReference(reference, {});
  assert(!requireMatches || file.matches, 'blocked_isolation_integrity', 'native helper differs from the controller manifest');
  return file;
}

export async function collectRuntimeIdentity(manifest, options = {}) {
  assertManifest(manifest);
  const manifestPath = await realpath(path.resolve(options.manifestPath ?? 'runtime.local.json'));
  const roots = {
    installation: await canonicalRoot(manifest.installRoot),
    manifest: await canonicalRoot(options.manifestRoot ?? path.dirname(manifestPath)),
  };
  roots.readers = {
    installation: new InstallationFiles(roots.installation),
    manifest: new InstallationFiles(roots.manifest),
  };
  const launcherExecutable = await hashReference(manifest.launcher.executable, roots);
  const launcherCliEntry = await hashReference(manifest.launcher.cliEntry, roots);
  assert(launcherExecutable.matches && launcherCliEntry.matches, 'blocked_runtime_integrity', 'launcher executable or CLI entry differs from the manifest');
  const nativeHelper = await loadNativeHelper(manifest, { requireMatches: false });

  const [securityFiles, desktop, dsh] = await Promise.all([
    hashReferences(manifest.securityFiles, roots),
    readPackageVersion(manifest.versionFiles.desktop, roots),
    readPackageVersion(manifest.versionFiles.dsh, roots),
  ]);

  const profiles = [];
  for (const profile of manifest.profiles ?? []) {
    assert(SAFE_NAME.test(profile.name), 'invalid_runtime_manifest', `invalid profile name ${profile.name}`);
    const profileManifest = await hashReference(profile.manifest, roots);
    const overlays = await hashReferences(profile.overlays ?? [], roots);
    profiles.push({
      name: profile.name,
      manifest: publicFile(profileManifest),
      overlays: overlays.map(publicFile),
      files: [profileManifest, ...overlays],
    });
  }
  profiles.sort((left, right) => compareText(left.name, right.name));

  const plugins = [];
  for (const plugin of manifest.plugins ?? []) {
    assert(typeof plugin.name === 'string' && plugin.name.length > 0, 'invalid_runtime_manifest', 'plugin name is required');
    const pluginManifest = await hashReference(plugin.manifest, roots);
    plugins.push({ name: plugin.name, version: plugin.version ?? null, manifest: publicFile(pluginManifest), file: pluginManifest });
  }
  plugins.sort((left, right) => compareText(left.name, right.name));

  const patches = [];
  for (const patch of manifest.patches ?? []) {
    assert(SAFE_NAME.test(patch.id), 'invalid_runtime_manifest', `invalid patch id ${patch.id}`);
    const files = await hashReferences(patch.files, roots);
    patches.push({ id: patch.id, files: files.map(publicFile), privateFiles: files });
  }
  patches.sort((left, right) => compareText(left.id, right.id));

  const markerResults = [];
  for (const marker of manifest.purgeMarkers) {
    const file = await hashReference(marker.file, roots);
    const present = file.bytes.toString('utf8').includes(marker.text);
    markerResults.push({ path: file.path, present, matches: file.matches });
  }
  const detectedRuntimeMode = markerResults.length > 0 && markerResults.every((marker) => marker.present)
    ? 'purge-compatible'
    : 'upstream';

  const observedVersions = options.observedVersions;
  assert(observedVersions && typeof observedVersions === 'object', 'runtime_version_probe_required', 'actual runtime versions are required');
  const expectedVersions = manifest.versions;
  const versionMismatches = [];
  const actualVersions = {
    dsh: dsh.version,
    desktop: desktop.version,
    node: observedVersions.node,
    electron: observedVersions.electron,
  };
  for (const [name, actual] of Object.entries(actualVersions)) {
    if (expectedVersions[name] !== actual) versionMismatches.push({ field: name, expected: expectedVersions[name], actual });
  }
  if (observedVersions.cliDsh !== dsh.version) versionMismatches.push({ field: 'cliDsh', expected: dsh.version, actual: observedVersions.cliDsh });
  assert(observedVersions.platform === process.platform && observedVersions.arch === process.arch, 'runtime_platform_mismatch', 'runtime and controller platforms differ');

  const allFiles = [
    launcherExecutable,
    launcherCliEntry,
    ...securityFiles,
    ...(nativeHelper ? [nativeHelper] : []),
    desktop.file,
    dsh.file,
    ...profiles.flatMap((profile) => profile.files),
    ...plugins.map((plugin) => plugin.file),
    ...patches.flatMap((patch) => patch.privateFiles),
  ];
  const mismatches = allFiles.filter((file) => !file.matches).map((file) => ({
    path: file.path,
    expectedSha256: file.expectedSha256,
    actualSha256: file.sha256,
  }));
  if (!nativeHelper) mismatches.push({ field: 'isolation.nativeHelper', path: 'isolation.nativeHelper', expectedSha256: 'required', actualSha256: null });
  mismatches.push(...versionMismatches);

  const identity = {
    schemaVersion: 1,
    runtimeMode: manifest.runtimeMode,
    platform: observedVersions.platform,
    arch: observedVersions.arch,
    osBuild: String(observedVersions.osBuild),
    versions: actualVersions,
    installation: {
      source: manifest.source ?? 'unspecified',
      baselineId: manifest.baselineId ?? 'unreviewed',
      canonicalRoot: canonicalPath(roots.installation),
    },
    launcher: {
      contractRevision: manifest.launcher.contractRevision,
      executable: canonicalPath(launcherExecutable.resolvedPath),
      cliEntry: canonicalPath(launcherCliEntry.resolvedPath),
      executableSha256: launcherExecutable.sha256,
      cliEntrySha256: launcherCliEntry.sha256,
    },
    securityCriticalFiles: securityFiles.map(publicFile),
    isolation: {
      backend: manifest.isolation?.backend ?? null,
      nativeHelper: nativeHelper ? publicFile(nativeHelper) : null,
    },
    profiles: profiles.map(({ files, ...profile }) => profile),
    plugins: plugins.map(({ file, ...plugin }) => plugin),
    patches: patches.map(({ privateFiles, ...patch }) => patch),
  };
  const identityJson = jcsCanonicalize(identity);
  const fingerprint = createHash('sha256').update(identityJson, 'utf8').digest('hex');
  return {
    identity,
    identityJson,
    fingerprint,
    detectedRuntimeMode,
    modeMismatch: detectedRuntimeMode !== manifest.runtimeMode,
    integrityMatches: mismatches.length === 0,
    mismatches,
    purgeMarkers: markerResults.map(({ path: markerPath, present }) => ({ path: markerPath, present })),
  };
}

export async function readRuntimeFile(reference, { manifestPath, installRoot } = {}) {
  const resolvedManifestPath = await realpath(path.resolve(manifestPath ?? 'runtime.local.json'));
  const roots = {
    installation: await canonicalRoot(installRoot),
    manifest: await canonicalRoot(path.dirname(resolvedManifestPath)),
  };
  roots.readers = {
    installation: new InstallationFiles(roots.installation),
    manifest: new InstallationFiles(roots.manifest),
  };
  const file = await hashReference(reference, roots);
  assert(file.matches, 'blocked_runtime_integrity', `runtime file hash mismatch: ${reference.path}`);
  return file;
}

export async function loadRuntimeManifest(manifestPath) {
  const resolved = path.resolve(manifestPath);
  const text = await readFile(resolved, 'utf8');
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch (error) {
    throw new DgaError('invalid_runtime_manifest', 'manifest is not valid JSON', { cause: error.message });
  }
  return { manifest, manifestPath: resolved };
}
