import test from 'node:test';
import assert from 'node:assert/strict';
import { apply, createRuntimeControl } from '../../lib/adapters/dsh/index.js';

function context() {
  const services = new Map();
  const disposers = [];
  return {
    services,
    disposers,
    provide(name, value) { services.set(name, value); },
    effect(callback) {
      disposers.push(callback());
    },
  };
}

test('DSH adapter exposes only bounded runtime inspection and attestation', () => {
  const ctx = context();
  apply(ctx, { manifestPath: 'runtime.local.json' });
  const control = ctx.services.get('dgaRuntime');
  assert.ok(control);
  assert.deepEqual(control.status(), {
    name: 'dga-runtime-control',
    loaded: true,
    configured: true,
    runtimeAdmission: 'not-attested',
    capabilities: {
      runtimeAttestation: 'available',
      workerExecution: 'unavailable',
      githubWrites: 'unavailable',
    },
    internalApproval: 'unavailable',
    internalSandbox: 'unavailable',
  });
  assert.equal(control.start, undefined);
  assert.equal(control.run, undefined);
  assert.equal(ctx.disposers.length, 1);
});

test('adapter delegates to the same RuntimeService and retains its fail-closed result', async () => {
  const attestation = { decision: 'blocked', reasons: ['blocked_runtime_mode_mismatch'] };
  const calls = [];
  const control = createRuntimeControl({
    manifestPath: 'runtime.local.json',
    configPath: 'config.json',
    evidencePath: 'evidence.json',
    runtimeService: { attest: async (input) => { calls.push(input); return { attestation }; } },
  });
  const result = await control.attest();
  assert.equal(result.attestation, attestation);
  assert.deepEqual(calls, [{ manifestPath: 'runtime.local.json', configPath: 'config.json', evidencePath: 'evidence.json' }]);
  assert.equal(control.status().runtimeAdmission, 'blocked');
  assert.equal(control.status().capabilities.workerExecution, 'unavailable');
  await control.dispose();
});

test('attestation requires a controller-supplied manifest, not a prompt or an arbitrary path', async () => {
  const control = createRuntimeControl();
  assert.equal(control.status().configured, false);
  await assert.rejects(control.attest(), { code: 'runtime_manifest_required' });
  assert.equal(control.attest.length, 0);
});

test('dispose rejects new calls and waits for an in-flight attestation', async () => {
  let finish;
  const control = createRuntimeControl({
    manifestPath: 'runtime.local.json',
    runtimeService: { attest: () => new Promise((resolve) => { finish = resolve; }) },
  });
  const attesting = control.attest();
  let disposed = false;
  const disposing = control.dispose().then(() => { disposed = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(disposed, false);
  assert.equal(control.status().loaded, false);
  await assert.rejects(control.attest(), { code: 'plugin_disposed' });
  finish({ attestation: { decision: 'unknown' } });
  assert.equal((await attesting).attestation.decision, 'unknown');
  await disposing;
  assert.equal(disposed, true);
});
