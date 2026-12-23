import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { provisionWorkerProfile } from '../../lib/worker/profile-provisioner.js';

const digest = (value) => createHash('sha256').update(value).digest('hex');

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dga-profile-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const installRoot = path.join(root, 'install');
  const manifestRoot = path.join(root, 'manifest');
  const workerRoot = path.join(root, 'worker');
  const profileRoot = path.join(manifestRoot, 'profiles', 'dga-dev');
  await mkdir(installRoot, { recursive: true });
  await mkdir(profileRoot, { recursive: true });
  await mkdir(workerRoot);
  const packageText = '{"dsh":{"profile":{"bundles":["base","headless"]}}}\n';
  const baseText = '- id: base\n';
  const headlessText = '- id: headless\n';
  const profileText = '- id: tool-bash\n  disabled: true\n';
  await writeFile(path.join(profileRoot, 'package.json'), packageText);
  await writeFile(path.join(profileRoot, 'cordis.patch.yml'), profileText);
  await writeFile(path.join(installRoot, 'base.yml'), baseText);
  await writeFile(path.join(installRoot, 'headless.yml'), headlessText);
  const reference = (filePath, base, bytes) => ({ ...(base ? { base } : {}), path: filePath, sha256: digest(bytes) });
  const manifest = {
    installRoot,
    profiles: [{
      name: 'dga-dev',
      manifest: reference('profiles/dga-dev/package.json', 'manifest', packageText),
      overlays: [
        reference('base.yml', undefined, baseText),
        reference('headless.yml', undefined, headlessText),
        reference('profiles/dga-dev/cordis.patch.yml', 'manifest', profileText),
      ],
    }],
  };
  const manifestPath = path.join(manifestRoot, 'runtime.json');
  await writeFile(manifestPath, JSON.stringify(manifest));
  return { manifest, manifestPath, workerRoot, profileRoot, profileText };
}

test('verified profile provisioning writes only the package and final user overlay into private HOME', async (t) => {
  const value = await fixture(t);
  const result = await provisionWorkerProfile({ ...value, profileName: 'dga-dev' });
  const directory = path.join(value.workerRoot, 'home', '.dsh', 'profiles', 'dga-dev');
  assert.equal(await readFile(path.join(directory, 'cordis.patch.yml'), 'utf8'), value.profileText);
  assert.deepEqual(result.files.map((file) => file.path), ['package.json', 'cordis.patch.yml']);
  assert.equal(result.verifiedBundleOverlays.length, 2);
  await assert.rejects(provisionWorkerProfile({ ...value, profileName: 'dga-dev' }), { code: 'EEXIST' });
});

test('profile mutation and an unbound profile fail before any private HOME files are created', async (t) => {
  const value = await fixture(t);
  await assert.rejects(provisionWorkerProfile({ ...value, profileName: 'unknown' }), { code: 'worker_profile_not_verified' });
  await writeFile(path.join(value.profileRoot, 'cordis.patch.yml'), '- id: tool-bash\n  disabled: false\n');
  await assert.rejects(provisionWorkerProfile({ ...value, profileName: 'dga-dev' }), { code: 'blocked_runtime_integrity' });
  await assert.rejects(access(path.join(value.workerRoot, 'home')));
});
