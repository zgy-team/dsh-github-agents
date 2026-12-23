import { RuntimeService } from '../../app/index.js';
import { assert } from '../../domain/errors.js';
import { TaskService } from '../../app/task-service.js';
import { GhGitHubAdapter } from '../../github/gh-adapter.js';
import { WindowsHeadlessWorkerRunner } from '../../worker/windows-worker-runner.js';
import { WindowsFreshGateRunner } from '../../worker/fresh-gate-runner.js';
import { validateConfig, loadConfigFile } from '../../config/registry.js';
import { registerDgaRoutes } from '../web/http.js';
import os from 'node:os';
import path from 'node:path';

export const name = 'dga-runtime-control';

export function createRuntimeControl({ manifestPath = '', configPath = null, evidencePath = null, runtimeService = new RuntimeService(), taskService = null } = {}) {
  let active = true;
  let decision = 'not-attested';
  let lastAttestation = null;
  let service = taskService;
  const pending = new Set();

  function status() {
    const base = {
      name,
      loaded: active,
      configured: Boolean(manifestPath),
      runtimeAdmission: decision,
      capabilities: {
        runtimeAttestation: 'available',
        workerExecution: 'unavailable',
        freshGate: 'unavailable',
        githubWrites: 'unavailable',
        githubReviews: 'unavailable',
        githubClose: 'unavailable',
      },
      internalApproval: 'unavailable',
      internalSandbox: 'unavailable',
    };
    if (service) {
      const snapshot = service.currentConfigSnapshot();
      const runtime = service.runtimeSnapshot();
      base.capabilities.workerExecution = runtime.workerExecution === 'available' ? 'available-after-approval' : 'unavailable';
      base.capabilities.freshGate = runtime.freshGate === 'available' ? 'available-after-maintainer-trigger' : 'unavailable';
      base.capabilities.githubWrites = runtime.capabilities.githubWrites;
      base.capabilities.githubReviews = runtime.capabilities.githubReviews;
      base.capabilities.githubClose = runtime.capabilities.autoClose;
      base.controller = {
        persistence: service.ledger.dbPath === ':memory:' ? 'in-memory' : 'sqlite',
        enabled: snapshot.config.enabled,
        blockers: runtime.blockers,
        trusted: runtime.trusted,
        workers: runtime.workerExecution,
        freshGate: runtime.freshGate,
        scheduler: snapshot.config.scheduler.autoClaim ? (service.schedulerTimer ? 'running' : 'stopped') : 'manual',
        issueIntake: service.issueIntakeSnapshot(),
        approvedWrites: 'human-approval-required',
      };
    }
    return base;
  }

  async function attest() {
    assert(active, 'plugin_disposed', 'the DSH runtime control has been disposed');
    assert(typeof manifestPath === 'string' && manifestPath.length > 0, 'runtime_manifest_required', 'a trusted runtime manifest must be configured by the controller');
    const operation = runtimeService.attest({ manifestPath, configPath, evidencePath });
    pending.add(operation);
    try {
      const result = await operation;
      decision = result.attestation.decision;
      lastAttestation = result.attestation;
      return result;
    } finally {
      pending.delete(operation);
    }
  }

  return {
    status,
    attest,
    admission() {
      return { decision, fingerprint: lastAttestation?.fingerprint ?? null, isolationRevision: lastAttestation?.isolationRevision ?? 'unassigned', reasons: lastAttestation?.reasons ?? [] };
    },
    get taskService() { return service; },
    attachTaskService(value) { service = value; },
    async dispose() {
      active = false;
      await Promise.allSettled([...pending]);
      if (typeof service?.dispose === 'function') await service.dispose();
      else service?.close();
    },
  };
}

export function apply(ctx, config = {}, { runtimeService = new RuntimeService() } = {}) {
  const control = createRuntimeControl({ manifestPath: config.manifestPath ?? '', configPath: config.configPath ?? null, evidencePath: config.evidencePath ?? null, runtimeService });
  let controllerConfig = validateConfig({});
  if (config.controllerConfigPath) {
    try { controllerConfig = loadConfigFile(config.controllerConfigPath); }
    catch (error) { ctx.logger?.warn?.(`dga: configuration rejected, staying disabled: ${error.message}`); }
  }
  const dbPath = config.dbPath ?? path.join(process.env.DGA_DATA_DIR || path.join(os.homedir(), '.dsh', 'github-agents'), 'controller.sqlite');
  const service = new TaskService({
    dbPath, config: controllerConfig, github: new GhGitHubAdapter(), runtimeAdmission: control,
    workerRunner: config.manifestPath && process.platform === 'win32'
      ? new WindowsHeadlessWorkerRunner({
        runtimeAdmission: control, runtimeService, configProvider: () => service.currentConfigSnapshot().config,
        manifestPath: config.manifestPath, evidencePath: config.evidencePath ?? null, rpcConfigPath: config.configPath ?? null,
      })
      : null,
    freshGateRunner: config.manifestPath && process.platform === 'win32'
      ? new WindowsFreshGateRunner({ configProvider: () => service.currentConfigSnapshot().config, manifestPath: config.manifestPath })
      : null,
  });
  control.attachTaskService(service);
  ctx.provide('dgaController', service);
  ctx.provide('dgaRuntime', control);
  ctx.inject(['connection'], (connectionContext) => { registerDgaRoutes(connectionContext, service); });
  // M0 admission is refreshed from the controller-supplied manifest on every
  // plugin start. This is a local integrity/probe check only; it never accepts
  // a new fingerprint or turns missing evidence into trusted.
  if (config.manifestPath) {
    void control.attest().catch((error) => {
      ctx.logger?.warn?.(`dga: startup runtime attestation did not pass: ${error.code ?? 'error'}: ${error.message}`);
    });
  }
  ctx.effect(() => () => control.dispose(), name);
}

export default { name, apply };
