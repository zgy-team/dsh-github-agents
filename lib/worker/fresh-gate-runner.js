import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { assert, DgaError } from '../domain/errors.js';
import { WindowsWorkerIsolation } from '../isolation/windows-worker-isolation.js';
import { loadNativeHelper, loadRuntimeManifest } from '../runner/runtime-identity.js';
import { GitWorkspace } from './git-workspace.js';

function bounded(text, max = 65536) {
  const value = typeof text === 'string' ? text : String(text ?? '');
  return value.length > max ? `${value.slice(0, max)}\n[truncated]` : value;
}

function commandList(repo) {
  const ids = [...new Set(repo.allowedCommands ?? [])];
  assert(ids.length > 0, 'commands_not_configured', 'the repository has no allowed gate commands');
  for (const id of ids) assert(repo.commands?.[id], 'commands_not_configured', `no executable definition is configured for allowed command: ${id}`);
  return ids;
}

/**
 * Authoritative fresh-gate executor. It never trusts a worker self-report: the
 * trusted controller exports the frozen candidate and runs each configured
 * command in a brand-new externally isolated OS identity, collecting native
 * stop evidence and process exit status for every check.
 */
export class WindowsFreshGateRunner {
  constructor({ configProvider, isolation = null, git = null,
    stateDirectory = path.join(process.env.DGA_DATA_DIR || path.join(os.homedir(), '.dsh', 'github-agents'), 'gates'),
    platform = process.platform, clock = () => Date.now(), manifestPath = null } = {}) {
    assert(typeof configProvider === 'function', 'config_provider_required', 'the controller configuration provider is required');
    this.configProvider = configProvider;
    this.manifestPath = manifestPath;
    this.isolation = isolation;
    this.git = git ?? new GitWorkspace();
    this.stateDirectory = stateDirectory;
    this.platform = platform;
    this.clock = clock;
    this.isolationBackend = isolation?.backend ?? 'windows-user-wfp-firewall-job';
  }
  async _isolation() {
    if (!this.isolation) {
      assert(this.platform === 'win32', 'unsupported_platform', 'Windows fresh-gate checks require Windows');
      assert(this.manifestPath, 'runtime_manifest_required', 'fresh gate requires the controller runtime manifest');
      const { manifest } = await loadRuntimeManifest(this.manifestPath);
      const helper = await loadNativeHelper(manifest);
      assert(helper, 'isolation_helper_required', 'the runtime manifest must bind the native isolation helper');
      this.isolation = new WindowsWorkerIsolation({ helperPath: helper.resolvedPath, expectedHelperSha256: helper.expectedSha256 });
      await this.isolation.initialize();
    }
    return this.isolation;
  }
  async runFreshGate({ task, signal, attemptId = `gate-${task.taskId}-${randomUUID().slice(0, 8)}` }) {
    assert(task && task.taskId, 'task_required', 'fresh gate requires a task');
    assert(/^[a-f0-9]{40}$/.test(task.candidateSha ?? ''), 'candidate_sha_required', 'fresh gate requires a frozen candidate SHA');
    const config = this.configProvider();
    assert(config.enabled === true, 'config_disabled', 'plugin execution is disabled in configuration');
    assert(config.publish?.freshGateRequired === true, 'fresh_gate_required', 'authoritative fresh gate must remain required');
    const repo = config.repositories.find((r) => r.id === task.repoId);
    assert(repo, 'repository_not_configured', 'repository is no longer configured');
    const commandIds = commandList(repo);
    const isolation = await this._isolation();
    assert(this.isolationBackend === config.isolation.backend, 'isolation_backend_mismatch', 'fresh-gate isolation backend does not match configuration');
    await mkdir(this.stateDirectory, { recursive: true });
    const gateRoot = await mkdtemp(path.join(this.stateDirectory, 'gate-'));
    const budgetMs = Math.min(config.runner.timeoutMs, config.budget.maxRunMs);
    const startedAt = this.clock();
    const checks = [];
    const workers = [];
    const notRun = [];
    let cleanupError = null;
    try {
      for (let index = 0; index < commandIds.length; index += 1) {
        const commandId = commandIds[index];
        if (signal?.aborted) {
          const error = new DgaError(signal.reason === 'cancelled' ? 'task_cancelled' : 'worker_timeout', 'fresh gate was aborted');
          error.stopEvidence = { stopped: workers.every((w) => w.treeStopped === true), workers };
          error.evidence = { attemptId, checks };
          throw error;
        }
        const definition = repo.commands[commandId];
        const remaining = budgetMs - (this.clock() - startedAt);
        if (remaining <= 0) {
          checks.push({ commandId, status: 'failed', exitCode: null, evidence: { attemptId, errorCode: 'fresh_gate_timeout', message: 'fresh-gate total wall-clock budget was exhausted before this command' } });
          notRun.push(...commandIds.slice(index + 1));
          break;
        }
        const timeoutMs = Math.min(definition.timeoutMs ?? 120000, remaining);
        const workerRoot = path.join(gateRoot, `w-${index}`);
        const workerState = path.join(gateRoot, `s-${index}`);
        const source = path.join(workerRoot, 'candidate');
        await mkdir(workerRoot, { recursive: true });
        await mkdir(workerState, { recursive: true });
        await this.git.exportCandidate({ workspaceDir: repo.workspaceDir, candidateSha: task.candidateSha, destination: source });
        let prepared = null;
        let execution = null;
        let failure = null;
        try {
          prepared = await isolation.prepare({ root: workerRoot, stateDirectory: workerState, protectedPaths: [repo.workspaceDir] });
          execution = await prepared.run({ executable: definition.executable, argv: [...definition.argv], cwd: source, timeoutMs, env: {}, signal });
          assert(execution && typeof execution === 'object', 'fresh_gate_error', 'gate worker returned no execution evidence');
        } catch (error) {
          failure = error;
        }
        const stopEvidence = execution?.stopEvidence ?? null;
        let disposeFailure = null;
        if (prepared) {
          try { await prepared.dispose(); } catch (error) { disposeFailure = error; }
        }
        const workerRecord = {
          commandId, workerId: prepared?.workerId ?? null,
          treeStopped: stopEvidence?.treeStopped === true,
          remainingProcessIds: stopEvidence?.remainingProcessIds ?? null,
          descendantsAtExit: stopEvidence?.descendantsAtExit ?? null,
          reason: stopEvidence?.reason ?? null,
          isolationRevision: execution?.isolationRevision ?? prepared?.isolationRevision ?? null,
        };
        workers.push(workerRecord);
        if (disposeFailure) {
          cleanupError = disposeFailure;
          checks.push({ commandId, status: 'failed', exitCode: null, evidence: { attemptId, errorCode: 'fresh_gate_cleanup_failed', message: bounded(String(disposeFailure.message ?? disposeFailure), 2000) } });
          notRun.push(...commandIds.slice(index + 1));
          break;
        }
        if (failure) {
          const code = failure.code ?? 'fresh_gate_error';
          const attempted = prepared !== null;
          checks.push({ commandId, status: 'failed', exitCode: null, evidence: { attemptId, errorCode: code, message: bounded(String(failure.message ?? failure), 2000), worker: workerRecord } });
          // A launch failure means the process tree never ran; other native
          // failures are recorded without claiming a pass.
          notRun.push(...commandIds.slice(index + 1));
          if (!attempted || ['unsupported_platform', 'task_cancelled', 'worker_timeout'].includes(code)) break;
          break;
        }
        const evidence = {
          attemptId, commandId, workerId: workerRecord.workerId, state: execution.state, exitCode: execution.process?.exitCode ?? null,
          timedOut: execution.timedOut === true, aborted: execution.aborted === true,
          isolationRevision: execution.isolationRevision ?? null, identity: execution.identity ?? null,
          launch: execution.launch ? {
            executable: execution.launch.executable, argv: execution.launch.argv, cwd: execution.launch.cwd,
            launchDigest: execution.launch.launchDigest, shell: execution.launch.shell,
          } : null,
          stopEvidence, stdout: bounded(execution.stdout), stderr: bounded(execution.stderr),
          outputTruncated: execution.outputTruncated === true, worker: workerRecord,
        };
        const passed = workerRecord.treeStopped === true && execution.state === 'stopped' && execution.process?.exitCode === 0
          && !execution.timedOut && !execution.aborted && !signal?.aborted;
        checks.push({ commandId, status: passed ? 'passed' : 'failed', exitCode: execution.process?.exitCode ?? null, evidence });
        if (!passed) {
          if (signal?.aborted) {
            const error = new DgaError(signal.reason === 'cancelled' ? 'task_cancelled' : 'worker_timeout', 'fresh gate was aborted');
            error.stopEvidence = { stopped: workers.every((w) => w.treeStopped === true), workers };
            error.evidence = { attemptId, checks };
            throw error;
          }
          notRun.push(...commandIds.slice(index + 1));
          break;
        }
      }
    } finally {
      if (!cleanupError) {
        try { await rm(gateRoot, { recursive: true, force: true }); } catch (error) { cleanupError = error; }
      }
    }
    const stopEvidence = {
      stopped: workers.every((w) => w.treeStopped === true), treeStopped: workers.every((w) => w.treeStopped === true), workers,
    };
    const evidence = { attemptId, candidateSha: task.candidateSha, isolationRevision: task.isolationRevision ?? workers.at(-1)?.isolationRevision ?? null, checks, notRun, stopEvidence, cleanup: { disposed: !cleanupError, cleanupError: cleanupError ? bounded(String(cleanupError.message ?? cleanupError), 500) : null } };
    if (cleanupError) {
      const error = new DgaError('fresh_gate_cleanup_failed', `fresh-gate cleanup failed; no checks are authoritative: ${evidence.cleanup.cleanupError}`);
      error.stopEvidence = stopEvidence;
      error.evidence = evidence;
      throw error;
    }
    return { candidateSha: task.candidateSha, checks, notRun, stopEvidence, evidence };
  }
}
