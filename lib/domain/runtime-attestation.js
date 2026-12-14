export const REQUIRED_RUNTIME_PROBES = Object.freeze(['D0', 'D1', 'D2', 'D3', 'D4', 'D5', 'D7']);

function normalizeProbeResults(probeResults) {
  const results = {};
  for (const id of ['D0', 'D1', 'D2', 'D3', 'D4', 'D5', 'D6', 'D7']) {
    const result = probeResults?.[id];
    results[id] = {
      status: result?.status ?? 'not-run',
      evidence: result?.evidence ?? null,
    };
  }
  return results;
}

export function buildRuntimeAttestation({
  collected,
  acceptedFingerprints = [],
  probeResults = {},
  isolationReport = null,
  probeSuiteRevision = 'd0-d7-v1',
  isolationRevision = 'unassigned',
  attestedAt,
  expiresAt = null,
}) {
  const probes = normalizeProbeResults(probeResults);
  const reasons = [];
  let decision = 'trusted';

  if (collected.modeMismatch) {
    decision = 'blocked';
    reasons.push('blocked_runtime_mode_mismatch');
  }
  if (!collected.integrityMatches) {
    decision = 'blocked';
    reasons.push('blocked_runtime_integrity_mismatch');
  }
  if (!acceptedFingerprints.includes(collected.fingerprint)) {
    if (decision === 'trusted') decision = 'unknown';
    reasons.push('runtime_fingerprint_not_accepted');
  }

  for (const id of REQUIRED_RUNTIME_PROBES) {
    if (probes[id].status === 'failed') {
      decision = 'blocked';
      reasons.push(`probe_${id.toLowerCase()}_failed`);
    } else if (probes[id].status !== 'passed') {
      if (decision === 'trusted') decision = 'unknown';
      reasons.push(`probe_${id.toLowerCase()}_${probes[id].status}`);
    }
  }

  if (isolationReport?.status === 'failed') {
    decision = 'blocked';
    reasons.push('isolation_failed');
  } else if (isolationReport?.status !== 'passed') {
    if (decision === 'trusted') decision = 'unknown';
    reasons.push('isolation_not_verified');
  }

  if (collected.identity.runtimeMode === 'purge-compatible' && isolationReport?.status !== 'passed') {
    if (decision === 'trusted') decision = 'unknown';
    if (!reasons.includes('purge_external_isolation_required')) reasons.push('purge_external_isolation_required');
  }

  return {
    schemaVersion: 1,
    runtimeMode: collected.identity.runtimeMode,
    detectedRuntimeMode: collected.detectedRuntimeMode,
    runtimeIdentity: collected.identity,
    runtimeIdentityJson: collected.identityJson,
    fingerprint: collected.fingerprint,
    decision,
    reasons: [...new Set(reasons)],
    baselineId: collected.identity.installation.baselineId,
    integrity: {
      matches: collected.integrityMatches,
      mismatches: collected.mismatches,
      purgeMarkers: collected.purgeMarkers,
    },
    internalControlAssurance: collected.identity.runtimeMode === 'purge-compatible'
      ? {
          approval: 'unavailable',
          fileWriteFence: 'unavailable',
          processSandbox: 'unavailable',
          selfReportedEnforcement: 'untrusted',
        }
      : {
          approval: 'defense-in-depth-only',
          fileWriteFence: 'defense-in-depth-only',
          processSandbox: 'defense-in-depth-only',
          selfReportedEnforcement: 'untrusted',
        },
    probeSuiteRevision,
    isolationRevision,
    probes,
    isolation: isolationReport ?? { status: 'not-run' },
    attestedAt,
    expiresAt,
    usage: { tokens: 'unknown', cost: 'unknown' },
  };
}
