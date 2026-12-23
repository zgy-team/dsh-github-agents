import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { apply, createRuntimeControl } from '../../lib/adapters/dsh/index.js';

function context() {
  const services = new Map();
  const disposers = [];
  return {
    services,
    disposers,
    provide(name, value) { services.set(name, value); },
    get(name) { return name === 'connection' ? this.connection : services.get(name); },
    inject(names, callback) { this.pendingInjection = callback; },
    effect(callback) {
      disposers.push(callback());
    },
  };
}

test('DSH adapter exposes runtime inspection, local controller and fail-closed availability', async () => {
  const ctx = context();
  const attested = [];
  apply(ctx, { manifestPath: 'runtime.local.json', dbPath: ':memory:' }, {
    runtimeService: { attest: async (input) => { attested.push(input); return { attestation: { decision: 'unknown', reasons: ['probe_d1_not-run'] } }; } },
  });
  const control = ctx.services.get('dgaRuntime');
  assert.ok(control);
  const status = control.status();
  assert.equal(status.name, 'dga-runtime-control');
  assert.equal(status.loaded, true);
  assert.equal(status.configured, true);
  assert.equal(status.runtimeAdmission, 'not-attested');
  assert.equal(status.capabilities.runtimeAttestation, 'available');
  assert.equal(status.capabilities.workerExecution, 'unavailable');
  assert.equal(status.capabilities.githubWrites, 'unavailable');
  assert.equal(status.capabilities.githubReviews, 'unavailable');
  assert.equal(status.capabilities.githubClose, 'unavailable');
  assert.equal(status.internalApproval, 'unavailable');
  assert.equal(status.internalSandbox, 'unavailable');
  assert.equal(status.controller.persistence, 'in-memory');
  assert.equal(status.controller.enabled, false);
  assert.equal(status.controller.trusted, false);
  assert.equal(status.controller.workers, 'unavailable');
  assert.equal(status.controller.scheduler, 'manual');
  assert.equal(status.controller.approvedWrites, 'human-approval-required');
  for (const blocker of ['config_disabled', 'no_accepted_runtime_fingerprint', 'external_isolation_not_configured', 'runtime_admission_not_trusted']) assert.ok(status.controller.blockers.includes(blocker));
  assert.ok(!status.controller.blockers.includes('worker_adapter_not_implemented'));
  const controller = ctx.services.get('dgaController');
  assert.ok(controller);
  assert.equal(typeof controller.dispose, 'function');
  assert.equal(control.start, undefined);
  assert.equal(control.run, undefined);
  assert.equal(ctx.disposers.length, 1);
  await ctx.disposers[0]();
  assert.deepEqual(attested, [{ manifestPath: 'runtime.local.json', configPath: null, evidencePath: null }]);
  assert.equal(control.status().runtimeAdmission, 'unknown');
  assert.equal(control.status().capabilities.workerExecution, 'unavailable');
});

test('adapter waits for the connection injection and persists before the panel connects', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'dga-dsh-connection-'));
  const previous = process.env.DGA_DATA_DIR;
  const ctx = context();
  const routes = [];
  try {
    process.env.DGA_DATA_DIR = directory;
    apply(ctx, {});
    assert.equal(ctx.services.get('dgaRuntime').status().controller.persistence, 'sqlite');
    assert.equal(routes.length, 0);
    assert.equal(typeof ctx.pendingInjection, 'function');
    ctx.connection = { fetch: { register(route) { routes.push(route); return () => {}; } } };
    ctx.pendingInjection(ctx);
    assert.equal(routes.length, 1);
    assert.equal(routes[0].path, '/api/dga');
    const response = await routes[0].fetch(new Request('http://localhost/api/dga'));
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.dashboard.persistence, 'sqlite');
    assert.equal(body.dashboard.config.config.enabled, false);
    assert.equal(typeof ctx.services.get('dgaController').syncIssueIntake, 'function');
  } finally {
    for (const dispose of ctx.disposers.reverse()) await dispose?.();
    if (previous === undefined) delete process.env.DGA_DATA_DIR; else process.env.DGA_DATA_DIR = previous;
    await rm(directory, { recursive: true, force: true });
  }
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
