import { RuntimeService } from '../../app/index.js';
import { assert } from '../../domain/errors.js';

export const name = 'dga-runtime-control';

export function createRuntimeControl({ manifestPath = '', configPath = null, evidencePath = null, runtimeService = new RuntimeService() } = {}) {
  let active = true;
  let decision = 'not-attested';
  const pending = new Set();

  function status() {
    return {
      name,
      loaded: active,
      configured: Boolean(manifestPath),
      runtimeAdmission: decision,
      capabilities: {
        runtimeAttestation: 'available',
        workerExecution: 'unavailable',
        githubWrites: 'unavailable',
      },
      internalApproval: 'unavailable',
      internalSandbox: 'unavailable',
    };
  }

  async function attest() {
    assert(active, 'plugin_disposed', 'the DSH runtime control has been disposed');
    assert(typeof manifestPath === 'string' && manifestPath.length > 0, 'runtime_manifest_required', 'a trusted runtime manifest must be configured by the controller');
    const operation = runtimeService.attest({ manifestPath, configPath, evidencePath });
    pending.add(operation);
    try {
      const result = await operation;
      decision = result.attestation.decision;
      return result;
    } finally {
      pending.delete(operation);
    }
  }

  return {
    status,
    attest,
    async dispose() {
      active = false;
      await Promise.allSettled([...pending]);
    },
  };
}

export function apply(ctx, config = {}) {
  const control = createRuntimeControl(config);
  ctx.provide('dgaRuntime', control);
  ctx.effect(() => () => control.dispose(), name);
}

export default { name, apply };
