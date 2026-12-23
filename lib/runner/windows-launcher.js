import { createHash } from 'node:crypto';
import { spawn as nodeSpawn } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { assert, DgaError } from '../domain/errors.js';
import { InstallationFiles } from './installation-files.js';
import { jcsCanonicalize } from '../security/jcs.js';
import { PRIVATE_WORKER_ENVIRONMENT_NAMES } from '../security/windows-environment.js';

const INHERITED_ENVIRONMENT = [
  'COMSPEC',
  'NUMBER_OF_PROCESSORS',
  'OS',
  'PATH',
  'PATHEXT',
  'PROCESSOR_ARCHITECTURE',
  'PROCESSOR_IDENTIFIER',
  'PROCESSOR_LEVEL',
  'PROCESSOR_REVISION',
  'SYSTEMDRIVE',
  'SYSTEMROOT',
  'WINDIR',
];
const SAFE_PROFILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const VERSION_PROBE = 'process.stdout.write(JSON.stringify({node:process.versions.node,electron:process.versions.electron,platform:process.platform,arch:process.arch}))';

function digest(value) {
  return createHash('sha256').update(Buffer.isBuffer(value) ? value : jcsCanonicalize(value)).digest('hex');
}

function quoteEnvValue(value) {
  assert(!String(value).includes('\0'), 'invalid_environment', 'environment values cannot contain NUL');
  return String(value);
}

export function minimalEnvironment(overrides = {}, source = process.env) {
  const environment = {};
  for (const name of INHERITED_ENVIRONMENT) {
    const actualName = Object.keys(source).find((key) => key.toUpperCase() === name);
    if (actualName && source[actualName] !== undefined) environment[name] = quoteEnvValue(source[actualName]);
  }
  for (const [name, value] of Object.entries(overrides)) {
    assert(/^[A-Za-z_][A-Za-z0-9_]*$/.test(name), 'invalid_environment', `invalid environment name ${name}`);
    environment[name] = quoteEnvValue(value);
  }
  environment.ELECTRON_RUN_AS_NODE = '1';
  return environment;
}

function ensureInside(root, candidate) {
  const relative = path.relative(root, candidate);
  assert(relative && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`), 'invalid_launcher_manifest', 'launcher path escapes installRoot');
}

async function validateExecutableReference(root, reference, files) {
  assert(reference && (reference.base === undefined || reference.base === 'installation'), 'invalid_launcher_manifest', 'launcher files must be installation-relative');
  assert(typeof reference.path === 'string' && !path.isAbsolute(reference.path), 'invalid_launcher_manifest', 'launcher path must be relative');
  assert(/^[0-9a-f]{64}$/.test(reference.sha256), 'invalid_launcher_manifest', 'launcher SHA-256 is required');
  const file = await files.read(reference.path);
  const actual = digest(file.bytes);
  assert(actual === reference.sha256, 'blocked_runtime_integrity', `launcher file hash mismatch: ${reference.path}`);
  return file.canonicalPath;
}

export class WindowsDirectLauncher {
  constructor(options) {
    assert(process.platform === 'win32', 'unsupported_platform', 'WindowsDirectLauncher requires Windows');
    this.executable = options.executable;
    this.cliEntry = options.cliEntry;
    this.installRoot = options.installRoot;
    this.runtimeMode = options.runtimeMode;
    this.allowedProfiles = new Set(options.allowedProfiles ?? []);
    this.spawnImpl = options.spawnImpl ?? nodeSpawn;
    this.now = options.now ?? (() => new Date());
    this.maxOutputBytes = options.maxOutputBytes ?? 1024 * 1024;
    assert(path.extname(this.executable).toLowerCase() === '.exe', 'unsafe_launcher', 'only a verified executable can be launched directly');
    assert(path.extname(this.cliEntry).toLowerCase() === '.js', 'unsafe_launcher', 'a verified JavaScript CLI entry is required');
    assert(this.runtimeMode === 'upstream' || this.runtimeMode === 'purge-compatible', 'invalid_launcher_manifest', 'an explicit runtime mode is required');
  }

  static async fromManifest(manifest, options = {}) {
    assert(options.runtimeMode === undefined || options.runtimeMode === manifest.runtimeMode, 'invalid_launcher_manifest', 'runtime mode must come from the verified manifest');
    const installRoot = await realpath(path.resolve(manifest.installRoot));
    const files = new InstallationFiles(installRoot);
    const executable = await validateExecutableReference(installRoot, manifest.launcher.executable, files);
    const cliEntry = await validateExecutableReference(installRoot, manifest.launcher.cliEntry, files);
    return new WindowsDirectLauncher({
      executable,
      cliEntry,
      installRoot,
      allowedProfiles: (manifest.profiles ?? []).map((profile) => profile.name),
      ...options,
      runtimeMode: manifest.runtimeMode,
    });
  }

  get baseArgv() {
    return ['--expose-internals', this.cliEntry];
  }

  assertProfile(profile) {
    assert(SAFE_PROFILE.test(profile), 'argv_injection_rejected', 'invalid profile name');
    assert(this.allowedProfiles.has(profile), 'profile_not_approved', `profile is not present in the verified manifest: ${profile}`);
  }

  async version() {
    return this.runVerified([...this.baseArgv, '--version'], { operation: 'version' });
  }

  async runtimeVersions() {
    const result = await this.runVerified(['-e', VERSION_PROBE], { operation: 'runtime-versions' });
    assert(result.exitCode === 0, 'runtime_version_probe_failed', 'Electron version probe failed', { result });
    let versions;
    try {
      versions = JSON.parse(result.stdout);
    } catch {
      throw new DgaError('runtime_version_probe_failed', 'Electron version probe returned invalid JSON');
    }
    return versions;
  }

  async headlessHelp(profile = 'headless') {
    this.assertProfile(profile);
    return this.runVerified([...this.baseArgv, '--profile', profile, '--help'], { operation: 'headless-help' });
  }

  async dumpDefaultConfig(profile, { dshHome } = {}) {
    this.assertProfile(profile);
    assert(typeof dshHome === 'string' && path.isAbsolute(dshHome), 'invalid_profile_home', 'an explicit private DSH_HOME is required');
    return this.runVerified([...this.baseArgv, '--profile', profile, '--dump-default-config'], { operation: 'dump-default-config', env: { DSH_HOME: dshHome, DSH_TELEMETRY_DISABLED: '1' } });
  }

  async dumpConfig(profile, { dshHome }) {
    this.assertProfile(profile);
    assert(typeof dshHome === 'string' && path.isAbsolute(dshHome), 'invalid_profile_home', 'an explicit private DSH_HOME is required');
    return this.runVerified([...this.baseArgv, '--profile', profile, '--dump-config'], { operation: 'dump-config', env: { DSH_HOME: dshHome, DSH_TELEMETRY_DISABLED: '1' } });
  }

  async runHeadless({ profile, task, cwd, environment = {}, timeoutMs = 900000, signal, workerLauncher }) {
    this.assertProfile(profile);
    assert(typeof task === 'string' && task.trim().length > 0, 'invalid_task', 'headless task must be non-empty');
    assert(workerLauncher && typeof workerLauncher.run === 'function', 'external_isolation_required', 'headless requires a prepared external worker launcher');
    const argv = [
      ...this.baseArgv,
      '--profile', profile,
      ...(this.runtimeMode === 'upstream'
        ? ['--permission-mode', 'workspace-write', '--approval-policy', 'never']
        : []),
      '--json',
      '-',
    ];
    assert(Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 86400000, 'invalid_worker_request', 'timeoutMs must be between 1 and 86400000');
    assert(Object.keys(environment).every((name) => !PRIVATE_WORKER_ENVIRONMENT_NAMES.includes(name.toUpperCase())), 'reserved_worker_environment', 'private worker paths and identity are controlled by the external isolation boundary');
    const env = minimalEnvironment(environment);
    return workerLauncher.run({
      executable: this.executable,
      argv,
      cwd,
      env,
      input: task,
      timeoutMs,
      signal,
    });
  }

  async runVerified(argv, { cwd = this.installRoot, env = {}, timeoutMs = 30000, operation = 'verified', signal } = {}) {
    const environment = minimalEnvironment(env);
    const startedAt = this.now().toISOString();
    const summary = {
      operation,
      executable: this.executable,
      argv: [...argv],
      argvSha256: digest([this.executable, ...argv]),
      cwd,
      startedAt,
      shell: false,
    };
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = this.spawnImpl(this.executable, argv, {
          cwd,
          env: environment,
          shell: false,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (error) {
        reject(new DgaError('process_spawn_failed', `could not start verified executable: ${error.code ?? error.message}`));
        return;
      }
      let stdout = '';
      let stderr = '';
      let settled = false;
      let timedOut = false;
      let aborted = false;
      let overflow = false;
      const append = (current, chunk) => {
        const next = current + chunk.toString('utf8');
        if (Buffer.byteLength(next) > this.maxOutputBytes) {
          overflow = true;
          child.kill();
          return current;
        }
        return next;
      };
      child.stdout.on('data', (chunk) => { stdout = append(stdout, chunk); });
      child.stderr.on('data', (chunk) => { stderr = append(stderr, chunk); });
      child.on('error', (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new DgaError('process_spawn_failed', `verified process failed: ${error.code ?? error.message}`));
      });
      const finish = (exitCode, exitSignal) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve({
          ...summary,
          pid: child.pid ?? null,
          endedAt: this.now().toISOString(),
          stdout,
          stderr,
          exitCode,
          signal: exitSignal,
          timedOut,
          aborted,
          outputTruncated: overflow,
          stopEvidence: { kind: 'verified-utility-process', exitObserved: true },
        });
      };
      const onAbort = () => {
        aborted = true;
        child.kill();
      };
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill();
      }, timeoutMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      child.on('close', finish);
    });
  }
}
