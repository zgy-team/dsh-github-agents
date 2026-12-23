import { mkdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { assert } from '../domain/errors.js';
import { readRuntimeFile } from '../runner/runtime-identity.js';

const SAFE_PROFILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export async function provisionWorkerProfile({ manifest, manifestPath, workerRoot, profileName }) {
  assert(SAFE_PROFILE.test(profileName ?? ''), 'invalid_worker_profile', 'worker profile name is invalid');
  const profile = manifest.profiles?.find((item) => item.name === profileName);
  assert(profile, 'worker_profile_not_verified', `runtime manifest does not bind profile ${profileName}`);
  assert(profile.manifest && Array.isArray(profile.overlays) && profile.overlays.length > 0, 'invalid_worker_profile', 'verified profile manifest and overlays are required');
  const overlay = profile.overlays.at(-1);
  assert(path.basename(profile.manifest.path) === 'package.json' && path.basename(overlay.path) === 'cordis.patch.yml', 'invalid_worker_profile', 'profile must provide a package manifest and a final user overlay');
  const options = { manifestPath, installRoot: manifest.installRoot };
  const packageFile = await readRuntimeFile(profile.manifest, options);
  const overlays = [];
  for (const reference of profile.overlays) overlays.push(await readRuntimeFile(reference, options));
  const overlayFile = overlays.at(-1);
  const root = await realpath(path.resolve(workerRoot));
  const directory = path.join(root, 'home', '.dsh', 'profiles', profileName);
  const relative = path.relative(root, directory);
  assert(relative && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`), 'invalid_worker_profile', 'worker profile escapes its private HOME');
  assert(directory.length <= 240, 'isolation_path_too_long', 'worker profile path exceeds the verified native path limit');
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, 'package.json'), packageFile.bytes, { flag: 'wx' });
  await writeFile(path.join(directory, 'cordis.patch.yml'), overlayFile.bytes, { flag: 'wx' });
  return {
    name: profileName,
    files: [
      { path: 'package.json', sha256: packageFile.sha256 },
      { path: 'cordis.patch.yml', sha256: overlayFile.sha256 },
    ],
    verifiedBundleOverlays: overlays.slice(0, -1).map((file) => ({ path: file.path, sha256: file.sha256 })),
  };
}
