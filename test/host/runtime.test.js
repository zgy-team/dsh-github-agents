import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { RuntimeService } from '../../lib/app/index.js';
import { loadRuntimeManifest } from '../../lib/runner/runtime-identity.js';

const manifestPath = process.env.DGA_RUNTIME_MANIFEST;

test('real DSH executable, CLI entry, versions, identity and fail-closed attestation', {
  skip: process.platform !== 'win32' || !manifestPath ? 'set DGA_RUNTIME_MANIFEST to a verified local installation manifest' : false,
  timeout: 120000,
}, async () => {
  const service = new RuntimeService();
  const { manifest } = await loadRuntimeManifest(manifestPath);
  const { attestation, launcher } = await service.attest({ manifestPath });
  const modeMismatch = attestation.detectedRuntimeMode !== manifest.runtimeMode;
  assert.equal(attestation.runtimeMode, manifest.runtimeMode);
  assert.match(attestation.fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(attestation.integrity.matches, true);
  assert.equal(attestation.probes.D0.status, modeMismatch ? 'failed' : 'passed');
  assert.equal(attestation.probes.D1.status, 'not-run');
  assert.equal(attestation.probes.D3.status, 'not-run');
  assert.equal(attestation.probes.D5.status, 'not-run');
  assert.equal(attestation.decision, modeMismatch ? 'blocked' : 'unknown');
  if (modeMismatch) assert.ok(attestation.reasons.includes('blocked_runtime_mode_mismatch'));
  assert.equal(attestation.internalControlAssurance.processSandbox, 'unavailable');
  assert.equal(attestation.usage.tokens, 'unknown');
  assert.equal(launcher.versionExitCode, 0);
  assert.deepEqual(attestation.runtimeIdentity.versions, manifest.versions);
  assert.ok(Number(attestation.runtimeIdentity.osBuild) >= 26100);
  assert.ok(os.arch());
});
