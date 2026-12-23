import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assert, DgaError } from '../domain/errors.js';
import { jcsCanonicalize } from '../security/jcs.js';
import { WORKER_LAUNCH_CONTRACT_REVISION, workerLaunchDigest } from '../security/launch-digest.js';
import { privateWorkerEnvironment } from '../security/windows-environment.js';

const DEFAULT_HELPER = fileURLToPath(new URL('../../native/windows/bin/dga-worker-native.exe', import.meta.url));
const MAX_HELPER_OUTPUT = 1024 * 1024;
const MAX_CHILD_OUTPUT = 16 * 1024 * 1024;

async function exists(filePath) {
  try {
    await stat(filePath);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function readBounded(filePath, maxBytes, canonicalRoot) {
  let before;
  try {
    before = await lstat(filePath, { bigint: true });
  } catch (error) {
    if (error.code === 'ENOENT') return { text: '', truncated: false };
    throw error;
  }
  assert(before.isFile() && !before.isSymbolicLink() && before.nlink === 1n, 'unsafe_worker_artifact', 'worker output must be a regular single-link file');
  const canonical = await realpath(filePath);
  const relative = path.relative(canonicalRoot, canonical);
  assert(relative && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`), 'unsafe_worker_artifact', 'worker output escapes the worker root');
  const handle = await open(filePath, 'r');
  try {
    const info = await handle.stat({ bigint: true });
    assert(info.isFile() && info.nlink === 1n && info.dev === before.dev && info.ino === before.ino, 'unsafe_worker_artifact', 'worker output changed during collection');
    const maximum = BigInt(maxBytes);
    const buffer = Buffer.alloc(Number(info.size < maximum ? info.size : maximum));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return { text: buffer.subarray(0, bytesRead).toString('utf8'), truncated: info.size > maximum };
  } finally {
    await handle.close();
  }
}

function capture(stream, onChunk) {
  let value = '';
  let truncated = false;
  stream.on('data', (chunk) => {
    if (Buffer.byteLength(value) >= MAX_HELPER_OUTPUT) {
      truncated = true;
      return;
    }
    value += chunk.toString('utf8');
    if (Buffer.byteLength(value) > MAX_HELPER_OUTPUT) {
      value = value.slice(0, MAX_HELPER_OUTPUT);
      truncated = true;
    }
    onChunk?.(chunk);
  });
  return () => ({ value, truncated });
}

function mapState(state) {
  return {
    workerId: state.WorkerId,
    state: state.State,
    backend: 'windows-user-wfp-firewall-job',
    isolationRevision: state.IsolationRevision,
    identity: {
      userName: state.UserName ?? null,
      userSid: state.UserSid ?? null,
      independentOsIdentity: Boolean(state.UserSid),
    },
    privateHome: true,
    process: {
      pid: state.ProcessId || null,
      startedAt: state.StartedAt ?? null,
      endedAt: state.EndedAt ?? null,
      exitCode: state.ExitCode ?? null,
    },
    network: {
      policy: state.NetworkPolicy ?? 'deny',
      ruleNames: state.NetworkRuleNames ?? [],
      activeFilters: state.ActiveNetworkFilters ?? [],
      installedBeforeLaunch: Array.isArray(state.NetworkRuleNames) && state.NetworkRuleNames.length === 6 && state.StartedAt != null,
    },
    stopEvidence: {
      treeStopped: state.TreeStopped === true,
      descendantsAtExit: state.DescendantsAtExit ?? [],
      remainingProcessIds: state.RemainingProcessIds ?? [],
      reason: state.StopReason ?? null,
    },
    error: state.Error ?? null,
  };
}

async function nativeResponse(responsePath, invocation) {
  try {
    return JSON.parse(await readFile(responsePath, 'utf8'));
  } catch (error) {
    throw new DgaError('isolation_evidence_unavailable', 'native helper returned no valid evidence', {
      helperExitCode: invocation.exitCode,
      helperSignal: invocation.signal,
      stderr: invocation.stderr.value,
      stdoutTruncated: invocation.stdout.truncated,
      stderrTruncated: invocation.stderr.truncated,
      cause: error.message,
    });
  }
}

export class WindowsWorkerIsolation {
  constructor({ helperPath = DEFAULT_HELPER, expectedHelperSha256 = null, spawnImpl = spawn, now = () => new Date() } = {}) {
    assert(process.platform === 'win32', 'unsupported_platform', 'WindowsWorkerIsolation requires Windows');
    assert(expectedHelperSha256 === null || /^[0-9a-f]{64}$/.test(expectedHelperSha256), 'invalid_isolation_manifest', 'expected native helper SHA-256 must be lowercase hexadecimal');
    this.helperPath = helperPath;
    this.expectedHelperSha256 = expectedHelperSha256;
    this.spawnImpl = spawnImpl;
    this.now = now;
    this.workers = new Map();
  }

  async initialize() {
    this.helperSha256 = await this._verifyHelper();
    return this;
  }

  async _verifyHelper() {
    const canonical = await realpath(path.resolve(this.helperPath));
    assert(path.extname(canonical).toLowerCase() === '.exe', 'unsafe_isolation_helper', 'native isolation helper must be an executable');
    if (this.canonicalHelperPath) assert(canonical === this.canonicalHelperPath, 'blocked_isolation_integrity', 'native helper path changed after verification');
    const sha256 = createHash('sha256').update(await readFile(canonical)).digest('hex');
    if (this.helperSha256) assert(sha256 === this.helperSha256, 'blocked_isolation_integrity', 'native helper changed after verification');
    if (this.expectedHelperSha256) assert(sha256 === this.expectedHelperSha256, 'blocked_isolation_integrity', 'native helper differs from the runtime manifest');
    this.helperPath = canonical;
    this.canonicalHelperPath = canonical;
    return sha256;
  }

  async prepare(spec = {}) {
    assert(this.helperSha256, 'isolation_not_initialized', 'initialize() must verify the native helper before prepare()');
    const workerId = spec.workerId ?? randomUUID();
    assert(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(workerId), 'invalid_worker_id', 'workerId must be a UUID');
    const root = path.resolve(spec.root);
    const stateDirectory = path.resolve(spec.stateDirectory);
    assert(path.isAbsolute(root) && path.isAbsolute(stateDirectory), 'invalid_isolation_path', 'absolute isolation paths are required');
    assert(root !== path.parse(root).root, 'invalid_isolation_path', 'worker root cannot be a drive root');
    assert(root.length <= 200, 'isolation_path_too_long', 'worker root exceeds the verified native path limit');
    assert(stateDirectory.length <= 160, 'isolation_path_too_long', 'controller state directory exceeds the verified native path limit');
    const relativeState = path.relative(root, stateDirectory);
    assert(relativeState.startsWith('..') || path.isAbsolute(relativeState), 'invalid_isolation_path', 'controller state must be outside the worker root');
    await mkdir(stateDirectory, { recursive: true });
    const protectedPaths = (spec.protectedPaths ?? []).map((entry) => path.resolve(entry));
    assert(protectedPaths.every((entry) => entry.length <= 240), 'isolation_path_too_long', 'protected path exceeds the verified native path limit');
    const revisionBody = jcsCanonicalize({
      schemaVersion: 1,
      backend: 'windows-user-wfp-firewall-job',
      helperSha256: this.helperSha256,
      launchContractRevision: WORKER_LAUNCH_CONTRACT_REVISION,
      network: 'deny',
      privateHome: true,
      processTreeKill: true,
      protectedPaths,
    });
    const isolationRevision = `windows-user-wfp-firewall-job-v2:${createHash('sha256').update(revisionBody).digest('hex')}`;
    const worker = {
      workerId,
      root,
      stateDirectory,
      statePath: path.join(stateDirectory, 'state.json'),
      protectedPaths,
      isolationRevision,
      running: false,
      finished: false,
      lastResult: null,
    };
    this.workers.set(workerId, worker);
    return {
      workerId,
      root,
      isolationRevision,
      run: (request) => this.run(workerId, request),
      stop: () => this.stop(workerId),
      dispose: () => this.dispose(workerId),
    };
  }

  async run(workerId, request) {
    const worker = this.workers.get(workerId);
    assert(worker, 'unknown_worker', 'worker is not prepared');
    assert(!worker.running && !worker.finished, 'worker_already_started', 'a disposable worker can only start once');
    assert(request && typeof request === 'object', 'invalid_worker_request', 'worker request is required');
    assert(path.extname(request.executable).toLowerCase() === '.exe', 'unsafe_launcher', 'worker executable must be an .exe');
    await this._verifyHelper();
    assert(Array.isArray(request.argv) && request.argv.every((argument) => typeof argument === 'string' && !argument.includes('\0')), 'invalid_worker_request', 'argv must be a string array without NUL');
    assert(Number.isInteger(request.timeoutMs) && request.timeoutMs > 0 && request.timeoutMs <= 86400000, 'invalid_worker_request', 'timeoutMs must be between 1 and 86400000');
    assert(request.env && typeof request.env === 'object' && !Array.isArray(request.env), 'invalid_worker_request', 'an explicit environment is required');
    for (const [name, value] of Object.entries(request.env)) {
      assert(/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && typeof value === 'string' && !value.includes('\0'), 'invalid_worker_request', 'environment entries must be safe strings');
    }
    const executable = path.resolve(request.executable);
    const cwd = path.resolve(request.cwd);
    const environment = privateWorkerEnvironment(worker, request.env, os.hostname());
    const launchDigest = workerLaunchDigest({ executable, argv: request.argv, cwd, env: environment, timeoutMs: request.timeoutMs });
    assert(!request.launchDigest || request.launchDigest === launchDigest, 'invalid_worker_request', 'launchDigest does not match the fixed launch contract');
    worker.running = true;
    const inputPath = path.join(worker.stateDirectory, 'stdin.txt');
    const requestPath = path.join(worker.stateDirectory, 'request.json');
    const responsePath = path.join(worker.stateDirectory, 'response.json');
    await writeFile(inputPath, request.input ?? '', { encoding: 'utf8', flag: 'wx' });
    const nativeRequest = {
      WorkerId: worker.workerId,
      Root: worker.root,
      StatePath: worker.statePath,
      Executable: path.resolve(request.executable),
      Arguments: request.argv,
      TimeoutMs: request.timeoutMs + 5000,
      WorkingDirectory: path.resolve(request.cwd),
      Environment: environment,
      ProtectedPaths: worker.protectedPaths,
      StdinPath: inputPath,
      StdoutPath: path.join(worker.root, 'logs', 'stdout.txt'),
      StderrPath: path.join(worker.root, 'logs', 'stderr.txt'),
    };
    await writeFile(requestPath, JSON.stringify(nativeRequest), { encoding: 'utf8', flag: 'wx' });
    worker.startedAt = this.now().toISOString();
    let timedOut = false;
    let aborted = false;
    let stopPromise = null;
    let helper;
    const stopOnce = () => {
      stopPromise ??= this.stop(workerId).catch((error) => {
        helper?.kill();
        return { error: error.message };
      });
      return stopPromise;
    };
    const completed = new Promise((resolve, reject) => {
      try {
        helper = this.spawnImpl(this.helperPath, ['run', requestPath, responsePath], {
          shell: false,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        worker.helperProcess = helper;
        worker.helperPid = helper.pid ?? null;
      } catch (error) {
        reject(error);
        return;
      }
      const stdout = capture(helper.stdout);
      const stderr = capture(helper.stderr);
      helper.on('error', reject);
      helper.on('close', (exitCode, signal) => {
        worker.helperExitCode = exitCode;
        worker.helperSignal = signal;
        worker.helperStdout = stdout();
        worker.helperStderr = stderr();
        resolve();
      });
    });
    const timer = setTimeout(() => {
      timedOut = true;
      void stopOnce();
    }, request.timeoutMs);
    const onAbort = () => {
      aborted = true;
      void stopOnce();
    };
    request.signal?.addEventListener('abort', onAbort, { once: true });
    if (request.signal?.aborted) onAbort();
    try {
      await completed;
      let response;
      try {
        response = JSON.parse(await readFile(responsePath, 'utf8'));
      } catch (error) {
        worker.finished = true;
        const reconciliation = await this.query(workerId).catch((queryError) => ({ state: 'reconcile', error: queryError.message }));
        throw new DgaError('isolation_evidence_unavailable', 'native helper returned no valid evidence; reconcile the preserved worker state', {
          workerId,
          statePath: worker.statePath,
          helper: { pid: worker.helperPid, exitCode: worker.helperExitCode, signal: worker.helperSignal, stderr: worker.helperStderr?.value ?? '' },
          reconciliation,
          cause: error.message,
        });
      }
      let stdout = { text: '', truncated: false };
      let stderr = { text: '', truncated: false };
      let outputCollected = false;
      if (response.TreeStopped === true && await exists(worker.root)) {
        const canonicalRoot = await realpath(worker.root);
        [stdout, stderr] = await Promise.all([
          readBounded(path.join(worker.root, 'logs', 'stdout.txt'), MAX_CHILD_OUTPUT, canonicalRoot),
          readBounded(path.join(worker.root, 'logs', 'stderr.txt'), MAX_CHILD_OUTPUT, canonicalRoot),
        ]);
        outputCollected = true;
      }
      const result = {
        ...mapState(response),
        isolationRevision: worker.isolationRevision,
        nativeIsolationRevision: response.IsolationRevision,
        helper: {
          executable: this.helperPath,
          sha256: this.helperSha256,
          exitCode: worker.helperExitCode,
          signal: worker.helperSignal,
          stdoutTruncated: worker.helperStdout.truncated,
          stderrTruncated: worker.helperStderr.truncated,
          stderr: worker.helperStderr.value,
        },
        launch: {
          executable: nativeRequest.Executable,
          argv: [...nativeRequest.Arguments],
          launchDigest,
          cwd: nativeRequest.WorkingDirectory,
          environmentKeys: Object.keys(nativeRequest.Environment).sort(),
          timeoutMs: request.timeoutMs,
          startedAt: worker.startedAt,
          shell: false,
        },
        stdout: stdout.text,
        stderr: stderr.text,
        outputCollected,
        outputTruncated: stdout.truncated || stderr.truncated,
        timedOut,
        aborted,
      };
      worker.lastResult = result;
      worker.finished = true;
      return result;
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener('abort', onAbort);
      worker.running = false;
      await stopPromise;
    }
  }

  async stop(workerId) {
    const worker = this.workers.get(workerId);
    assert(worker, 'unknown_worker', 'worker is not prepared');
    if (worker.lastResult?.stopEvidence.treeStopped) return worker.lastResult.stopEvidence;
    const deadline = Date.now() + 10000;
    while (!await exists(worker.statePath)) {
      if (worker.finished || Date.now() >= deadline) throw new DgaError('isolation_state_unavailable', 'worker state was not created; reconciliation is required');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const responsePath = path.join(worker.stateDirectory, `stop-${randomUUID()}.json`);
    let result;
    try {
      result = await this.invoke('stop', worker.statePath, responsePath);
      if (result.exitCode !== 0) throw new DgaError('isolation_stop_failed', 'native stop failed', { result });
      const response = await nativeResponse(responsePath, result);
      assert(!worker.running || response.StartedAt != null, 'isolation_stop_pending', 'worker is still preparing; helper termination is required');
      return mapState(response).stopEvidence;
    } catch (error) {
      if (!worker.running || !worker.helperProcess) throw error;
      if (worker.helperExitCode === undefined && worker.helperSignal === undefined) {
        const closed = new Promise((resolve) => worker.helperProcess.once('close', resolve));
        worker.helperProcess.kill();
        await closed;
      }
      const reconciliation = await this.query(workerId);
      if (!reconciliation.stopEvidence.treeStopped) throw new DgaError('isolation_stop_failed', 'worker tree remains after helper termination', { reconciliation, cause: error.message });
      return reconciliation.stopEvidence;
    }
  }

  async query(workerId) {
    const worker = this.workers.get(workerId);
    assert(worker, 'unknown_worker', 'worker is not prepared');
    const responsePath = path.join(worker.stateDirectory, `query-${randomUUID()}.json`);
    const helperStopped = worker.helperExitCode !== undefined || worker.helperSignal !== undefined;
    const result = await this.invoke('query', worker.statePath, responsePath, helperStopped ? ['helper-stopped'] : []);
    const response = await nativeResponse(responsePath, result);
    return { ...mapState(response), helperExitCode: result.exitCode };
  }

  async dispose(workerId) {
    const worker = this.workers.get(workerId);
    assert(worker, 'unknown_worker', 'worker is not prepared');
    assert(!worker.running, 'worker_running', 'stop the worker before disposal');
    const responsePath = path.join(worker.stateDirectory, `dispose-${randomUUID()}.json`);
    const result = await this.invoke('dispose', worker.statePath, responsePath);
    const response = await nativeResponse(responsePath, result);
    if (result.exitCode !== 0 || response.State !== 'disposed') throw new DgaError('isolation_dispose_failed', 'native disposal failed', { response });
    this.workers.delete(workerId);
    return mapState(response);
  }

  async invoke(operation, inputPath, responsePath, extraArguments = []) {
    await this._verifyHelper();
    return new Promise((resolve, reject) => {
      const child = this.spawnImpl(this.helperPath, [operation, inputPath, responsePath, ...extraArguments], {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const stdout = capture(child.stdout);
      const stderr = capture(child.stderr);
      const timer = setTimeout(() => {
        child.kill();
        reject(new DgaError('isolation_helper_timeout', `native ${operation} did not finish within 10000 ms`));
      }, 10000);
      child.on('error', (error) => { clearTimeout(timer); reject(error); });
      child.on('close', (exitCode, signal) => {
        clearTimeout(timer);
        resolve({ exitCode, signal, stdout: stdout(), stderr: stderr() });
      });
    });
  }
}
