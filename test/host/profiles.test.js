import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RuntimeService } from '../../lib/app/index.js';
import { loadRuntimeManifest } from '../../lib/runner/runtime-identity.js';

const manifestPath = process.env.DGA_RUNTIME_MANIFEST;
const projectRoot = fileURLToPath(new URL('../../', import.meta.url));

function rows(text) {
  return new Map(text.split(/^- id: /m).slice(1).map((part) => {
    const newline = part.indexOf('\n');
    return [part.slice(0, newline).trim(), part.slice(newline + 1)];
  }));
}

function disabledIds(text) {
  return [...rows(text)].filter(([, body]) => /^ {2}disabled: true$/m.test(body)).map(([id]) => id);
}

test('real DSH composes the verified minimal profiles in a fresh private DSH_HOME', {
  skip: process.platform !== 'win32' || !manifestPath ? 'set DGA_RUNTIME_MANIFEST to a verified local installation manifest' : false,
  timeout: 120000,
}, async (t) => {
  const inheritedDshHome = process.env.DSH_HOME;
  const { manifest } = await loadRuntimeManifest(manifestPath);
  const launcher = await new RuntimeService().createLauncher(manifest);
  const home = path.join(projectRoot, '.attic', 'host-tests', `profiles-${Date.now()}-${process.pid}`);
  await mkdir(home, { recursive: true });
  t.after(() => {
    assert.equal(process.env.DSH_HOME, inheritedDshHome, 'the controller environment must not be changed');
  });
  const baseline = await launcher.dumpDefaultConfig('headless', { dshHome: home });
  assert.equal(baseline.exitCode, 0, baseline.stderr);
  assert.equal(baseline.timedOut, false);
  await writeFile(path.join(home, 'headless-default.yml'), baseline.stdout);
  const evidence = {
    realModelInvoked: false,
    realHeadlessTask: false,
    privateDshHome: home,
    defaultConfig: { exitCode: baseline.exitCode, output: 'headless-default.yml' },
    profiles: {},
  };
  for (const name of ['dga-dev', 'dga-review']) {
    const profileHome = path.join(home, 'profiles', name);
    await mkdir(profileHome, { recursive: true });
    for (const fileName of ['package.json', 'cordis.patch.yml']) {
      await copyFile(path.join(projectRoot, 'profiles', name, fileName), path.join(profileHome, fileName));
    }
    const result = await launcher.dumpConfig(name, { dshHome: home });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.timedOut, false);
    await writeFile(path.join(home, `${name}.yml`), result.stdout);
    const patch = await readFile(path.join(projectRoot, 'profiles', name, 'cordis.patch.yml'), 'utf8');
    const effective = rows(result.stdout);
    for (const id of disabledIds(patch)) assert.match(effective.get(id) ?? '', /^ {2}disabled: true$/m, `${name}:${id} was not disabled by the real loader`);
    if (name === 'dga-review') {
      assert.match(effective.get('tool-fs'), /^ {2}disabled: true$/m);
      assert.match(effective.get('tool-fs-search'), /^ {2}disabled: true$/m);
    } else {
      assert.doesNotMatch(effective.get('tool-fs'), /^ {2}disabled: true$/m);
      assert.doesNotMatch(effective.get('tool-fs-search'), /^ {2}disabled: true$/m);
    }
    evidence.profiles[name] = { exitCode: result.exitCode, output: `${name}.yml`, composedRows: effective.size };
  }
  await writeFile(path.join(home, 'evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`);
});
