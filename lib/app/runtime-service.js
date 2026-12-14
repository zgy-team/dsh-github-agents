import os from 'node:os';
import { readFile } from 'node:fs/promises';
import { buildRuntimeAttestation } from '../domain/runtime-attestation.js';
import { collectRuntimeIdentity, loadRuntimeManifest } from '../runner/runtime-identity.js';
import { WindowsDirectLauncher } from '../runner/windows-launcher.js';

async function readOptionalJson(filePath) {
  if (!filePath) return null;
  return JSON.parse(await readFile(filePath, 'utf8'));
}

export class RuntimeService {
  constructor({ now = () => new Date() } = {}) {
    this.now = now;
  }

  async createLauncher(manifest, options = {}) {
    return WindowsDirectLauncher.fromManifest(manifest, options);
  }

  async attest({ manifestPath, configPath = null, evidencePath = null, launcherOptions = {} }) {
    const { manifest, manifestPath: resolvedManifestPath } = await loadRuntimeManifest(manifestPath);
    const config = await readOptionalJson(configPath);
    const evidence = await readOptionalJson(evidencePath);
    const launcher = await this.createLauncher(manifest, launcherOptions);
    const [versionResult, observedVersions] = await Promise.all([
      launcher.version(),
      launcher.runtimeVersions(),
    ]);
    const collected = await collectRuntimeIdentity(manifest, {
      manifestPath: resolvedManifestPath,
      observedVersions: {
        ...observedVersions,
        node: observedVersions.node?.startsWith('v') ? observedVersions.node : `v${observedVersions.node}`,
        cliDsh: versionResult.exitCode === 0 ? versionResult.stdout.trim() : null,
        osBuild: os.release().split('.').at(-1),
      },
    });
    if (config?.runtime?.mode && config.runtime.mode !== manifest.runtimeMode) {
      collected.modeMismatch = true;
    }
    const d0Passed = collected.integrityMatches && !collected.modeMismatch && versionResult.exitCode === 0;
    const attestation = buildRuntimeAttestation({
      collected,
      acceptedFingerprints: config?.runtime?.acceptedFingerprints ?? [],
      probeResults: {
        ...(evidence?.probes ?? {}),
        D0: { status: d0Passed ? 'passed' : 'failed', evidence: 'real-cli-and-file-integrity' },
      },
      isolationReport: evidence?.isolation ?? null,
      isolationRevision: evidence?.isolation?.revision ?? 'unassigned',
      probeSuiteRevision: evidence?.probeSuiteRevision ?? 'd0-d7-v1',
      attestedAt: this.now().toISOString(),
      expiresAt: evidence?.expiresAt ?? null,
    });
    return {
      attestation,
      launcher: {
        executable: launcher.executable,
        cliEntry: launcher.cliEntry,
        contractRevision: manifest.launcher.contractRevision,
        versionExitCode: versionResult.exitCode,
        versionOutput: versionResult.stdout.trim(),
        argvSha256: versionResult.argvSha256,
      },
    };
  }
}
