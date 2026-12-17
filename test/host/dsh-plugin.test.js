import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { RuntimeService } from '../../lib/app/index.js';
import { loadRuntimeManifest } from '../../lib/runner/runtime-identity.js';
import { InstallationFiles } from '../../lib/runner/installation-files.js';

const manifestPath = process.env.DGA_RUNTIME_MANIFEST;
const profileHome = process.env.DGA_TEST_PROFILE_HOME;

async function fixture() {
  const { manifest } = await loadRuntimeManifest(manifestPath);
  const launcher = await new RuntimeService().createLauncher(manifest);
  const files = new InstallationFiles(manifest.installRoot);
  const modulesRoot = manifest.launcher.cliEntry.path.split('/@deepseek-ai/')[0];
  async function entry(name) {
    const root = `${modulesRoot}/@deepseek-ai/${name}`;
    const pkg = JSON.parse((await files.read(`${root}/package.json`)).bytes);
    return pathToFileURL((await files.read(`${root}/${pkg.main ?? 'lib/index.js'}`)).canonicalPath).href;
  }
  return {
    manifest,
    launcher,
    cordis: await entry('cordis'),
    appBoot: await entry('dsh-app-boot'),
    cmdline: await entry('dsh-cmdline'),
    launchEnvironment: await entry('dsh-launch-environment'),
    profileBoot: pathToFileURL((await files.read(`${modulesRoot}/@deepseek-ai/dsh/lib/profile-boot.js`)).canonicalPath).href,
    installAnchor: (await files.read(`${modulesRoot}/@deepseek-ai/dsh/package.json`)).canonicalPath,
  };
}

function result(output) {
  const line = output.split(/\r?\n/).find((row) => row.startsWith('DGA_RESULT='));
  assert.ok(line, `missing host result: ${output}`);
  return JSON.parse(line.slice('DGA_RESULT='.length));
}

function privateEnvironment(home, extra = {}) {
  return {
    DSH_HOME: home,
    DSH_TELEMETRY_DISABLED: '1',
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    DGA_RUNTIME_MANIFEST: manifestPath,
    ...extra,
  };
}

test('real Cordis injects the plugin, obtains a fail-closed attestation and disposes it', {
  skip: process.platform !== 'win32' || !manifestPath ? 'set DGA_RUNTIME_MANIFEST to a verified local installation manifest' : false,
  timeout: 120000,
}, async (t) => {
  const { launcher, cordis } = await fixture();
  const script = `
    const { Context } = await import(process.env.DGA_TEST_CORDIS);
    const plugin = (await import(process.env.DGA_TEST_PLUGIN)).default;
    const ctx = new Context();
    await ctx.plugin(plugin, { manifestPath: process.env.DGA_RUNTIME_MANIFEST });
    const control = ctx.get('dgaRuntime');
    if (!control?.status().loaded) throw new Error('dgaRuntime was not injected');
    const { attestation } = await control.attest();
    if (attestation.decision === 'trusted') throw new Error('unaccepted runtime was trusted');
    await ctx.fiber.dispose();
    const released = ctx.get('dgaRuntime') === undefined;
    let rejected = false;
    try { await control.attest(); } catch (error) { rejected = error.code === 'plugin_disposed'; }
    if (!released || !rejected || control.status().loaded) throw new Error('plugin disposal did not release the control');
    process.stdout.write('DGA_RESULT=' + JSON.stringify({ injected: true, decision: attestation.decision, released, rejected }) + '\\n');
  `;
  const tempRoot = path.resolve('.attic/host-tests');
  await mkdir(tempRoot, { recursive: true });
  const home = await mkdtemp(path.join(tempRoot, 'cordis-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const execution = await launcher.runVerified(['--expose-internals', '--input-type=module', '-e', script], {
    env: privateEnvironment(home, {
      DGA_TEST_CORDIS: cordis,
      DGA_TEST_PLUGIN: pathToFileURL(path.resolve('index.js')).href,
    }),
    operation: 'real-cordis-plugin-lifecycle',
    timeoutMs: 60000,
  });
  assert.equal(execution.exitCode, 0, execution.stderr);
  const evidence = result(execution.stdout);
  assert.equal(evidence.injected, true);
  assert.equal(evidence.released, true);
  assert.equal(evidence.rejected, true);
  assert.notEqual(evidence.decision, 'trusted');
});

test('real DSH profile loads the installed bundle and releases its service without a model session', {
  skip: process.platform !== 'win32' || !manifestPath || !profileHome ? 'set DGA_RUNTIME_MANIFEST and the isolated DGA_TEST_PROFILE_HOME after installation' : false,
  timeout: 120000,
}, async () => {
  const { launcher, appBoot, cmdline, launchEnvironment, profileBoot, installAnchor } = await fixture();
  const home = path.resolve(profileHome);
  const script = `
    const { boot, createRuntimeResolution, PluginPackages, readProfilePatches } = await import(process.env.DGA_TEST_APP_BOOT);
    const { provideCmdline } = await import(process.env.DGA_TEST_CMDLINE);
    const { createLaunchEnvironmentSnapshot, DSH_LAUNCH_ENVIRONMENT_KEY } = await import(process.env.DGA_TEST_LAUNCH_ENVIRONMENT);
    const { prepareProfile } = await import(process.env.DGA_TEST_PROFILE_BOOT);
    const home = process.env.DSH_HOME;
    const dir = home + '/profiles/dga-install-test';
    const installAnchor = process.env.DGA_INSTALL_ANCHOR;
    const profile = prepareProfile('dga-install-test');
    if (profile.skippedBundles.length) throw new Error(JSON.stringify(profile.skippedBundles));
    const resolution = await createRuntimeResolution({ installAnchor, profile, home });
    const context = {
      name: 'dga-install-test', dir, patchPath: profile.patchPath, installAnchor,
      startedBundles: profile.layers.map(layer => layer.packageName), cwd: home, home,
      overlayPaths: [], telemetryDisabledEnv: '1',
    };
    const readyListeners = new Set();
    const ready = {
      onReady(listener) {
        readyListeners.add(listener);
        return () => readyListeners.delete(listener);
      },
    };
    const ctx = await boot('dga-install-test', dir + '/cordis.yml', readProfilePatches('dga-install-test', context, profile), async hostCtx => {
      hostCtx.provide('profileContext', context);
      hostCtx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, createLaunchEnvironmentSnapshot([{ source: 'process', values: process.env }]));
      await hostCtx.plugin(PluginPackages, { resolution });
      provideCmdline(hostCtx, {
        args: [],
        exit: code => { throw new Error('unexpected application exit: ' + code); },
        ready,
      });
    });
    for (const listener of [...readyListeners]) listener();
    const hmrReady = await ctx.get('hmr')?.applicationReady;
    if (hmrReady !== true) throw new Error('profile HMR did not observe application readiness');
    const control = ctx.get('dgaRuntime');
    if (!control?.status().loaded) throw new Error('installed dgaRuntime was not injected');
    const { attestation } = await control.attest();
    if (attestation.decision === 'trusted') throw new Error('unaccepted runtime was trusted');
    await ctx.fiber.dispose();
    const released = ctx.get('dgaRuntime') === undefined;
    if (!released || control.status().loaded) throw new Error('installed plugin disposal failed');
    process.stdout.write('DGA_RESULT=' + JSON.stringify({ injected: true, decision: attestation.decision, hmrReady, released, bundles: profile.layers.map(layer => layer.packageName) }) + '\\n');
  `;
  const execution = await launcher.runVerified(['--expose-internals', '--input-type=module', '-e', script], {
    env: privateEnvironment(home, {
      DGA_TEST_APP_BOOT: appBoot,
      DGA_TEST_CMDLINE: cmdline,
      DGA_TEST_LAUNCH_ENVIRONMENT: launchEnvironment,
      DGA_TEST_PROFILE_BOOT: profileBoot,
      DGA_INSTALL_ANCHOR: installAnchor,
    }),
    operation: 'real-dsh-installed-plugin-lifecycle',
    timeoutMs: 90000,
  });
  await writeFile(path.join(home, '..', 'host-profile-result.json'), JSON.stringify(execution, null, 2));
  assert.equal(execution.exitCode, 0, execution.stderr);
  const evidence = result(execution.stdout);
  assert.equal(evidence.injected, true);
  assert.equal(evidence.hmrReady, true);
  assert.equal(evidence.released, true);
  assert.ok(evidence.bundles.includes('@zgy-team/dsh-github-agents'));
  assert.notEqual(evidence.decision, 'trusted');
});
