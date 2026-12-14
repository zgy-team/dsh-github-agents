#!/usr/bin/env node
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { RuntimeService } from '../lib/app/index.js';

function parseArguments(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (!argument.startsWith('--')) throw new Error(`unexpected argument: ${argument}`);
    const name = argument.slice(2);
    if (name === 'pretty') {
      options.pretty = true;
      continue;
    }
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`missing value for --${name}`);
    options[name] = value;
    index += 1;
  }
  return options;
}

function usage() {
  return [
    'Usage:',
    '  dga runtime attest --manifest <runtime.local.json> [--config <config.json>] [--evidence <probes.json>] [--output <attestation.json>] [--pretty]',
    '',
    'Only local, no-model runtime inspection is implemented. Headless workers remain gated by external isolation.',
  ].join('\n');
}

async function main() {
  const [area, action, ...rest] = process.argv.slice(2);
  if (!area || area === 'help' || area === '--help') {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  if (area !== 'runtime' || action !== 'attest') throw new Error(usage());
  const options = parseArguments(rest);
  if (!options.manifest) throw new Error('--manifest is required');
  const service = new RuntimeService();
  const result = await service.attest({
    manifestPath: options.manifest,
    configPath: options.config,
    evidencePath: options.evidence,
  });
  const json = JSON.stringify(result, null, options.pretty ? 2 : 0);
  if (options.output) {
    await mkdir(path.dirname(path.resolve(options.output)), { recursive: true });
    await writeFile(options.output, `${json}\n`, { encoding: 'utf8', flag: 'wx' });
    process.stdout.write(`${JSON.stringify({ fingerprint: result.attestation.fingerprint, decision: result.attestation.decision, output: options.output })}\n`);
  } else {
    process.stdout.write(`${json}\n`);
  }
}

main().catch((error) => {
  process.stderr.write(`dga: ${error.code ?? 'error'}: ${error.message}\n`);
  process.exitCode = 1;
});
