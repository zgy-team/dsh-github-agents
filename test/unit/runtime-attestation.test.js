import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRuntimeAttestation } from '../../lib/domain/runtime-attestation.js';

function collected(mode = 'purge-compatible') {
  return {
    identity: {
      runtimeMode: mode,
      installation: { baselineId: 'fixture' },
    },
    identityJson: '{"runtimeMode":"purge-compatible"}',
    fingerprint: 'a'.repeat(64),
    detectedRuntimeMode: mode,
    modeMismatch: false,
    integrityMatches: true,
  };
}

function passedProbes() {
  return Object.fromEntries(['D0', 'D1', 'D2', 'D3', 'D4', 'D5', 'D7'].map((id) => [id, { status: 'passed' }]));
}

test('accepted fingerprint does not bypass missing probes or isolation', () => {
  const result = buildRuntimeAttestation({
    collected: collected(),
    acceptedFingerprints: ['a'.repeat(64)],
    attestedAt: '2026-12-03T00:00:00.000Z',
  });
  assert.equal(result.decision, 'unknown');
  assert.equal(result.internalControlAssurance.approval, 'unavailable');
  assert.equal(result.internalControlAssurance.selfReportedEnforcement, 'untrusted');
  assert.equal(result.probes.D1.status, 'not-run');
  assert.equal(result.usage.cost, 'unknown');
});

test('attestation becomes trusted only with accepted identity and all required evidence', () => {
  const result = buildRuntimeAttestation({
    collected: collected(),
    acceptedFingerprints: ['a'.repeat(64)],
    probeResults: passedProbes(),
    isolationReport: { status: 'passed', revision: 'fixture-isolation-v1' },
    isolationRevision: 'fixture-isolation-v1',
    attestedAt: '2026-12-03T00:00:00.000Z',
  });
  assert.equal(result.decision, 'trusted');
  assert.equal(result.isolationRevision, 'fixture-isolation-v1');
});

test('mode mismatch, unknown critical patch and failed external isolation are blocked', () => {
  for (const change of [
    (value) => { value.modeMismatch = true; value.detectedRuntimeMode = 'purge-compatible'; },
    (value) => { value.integrityMatches = false; },
  ]) {
    const value = collected('upstream');
    change(value);
    const result = buildRuntimeAttestation({
      collected: value,
      acceptedFingerprints: [value.fingerprint],
      probeResults: passedProbes(),
      isolationReport: { status: 'passed' },
      attestedAt: '2026-12-03T00:00:00.000Z',
    });
    assert.equal(result.decision, 'blocked');
  }
  const result = buildRuntimeAttestation({
    collected: collected(),
    acceptedFingerprints: ['a'.repeat(64)],
    probeResults: passedProbes(),
    isolationReport: { status: 'failed' },
    attestedAt: '2026-12-03T00:00:00.000Z',
  });
  assert.equal(result.decision, 'blocked');
});

test('dynamic evidence and timestamps do not enter static identity JSON', () => {
  const first = buildRuntimeAttestation({ collected: collected(), attestedAt: '2026-12-03T00:00:00.000Z' });
  const second = buildRuntimeAttestation({ collected: collected(), attestedAt: '2026-12-04T00:00:00.000Z', probeResults: passedProbes() });
  assert.equal(first.fingerprint, second.fingerprint);
  assert.equal(first.runtimeIdentityJson, second.runtimeIdentityJson);
  assert.equal(first.runtimeIdentityJson.includes('attestedAt'), false);
});
