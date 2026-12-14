import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assert } from '../lib/domain/errors.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const outputDirectory = path.join(root, 'native', 'windows', 'bin');
const systemRoot = process.env.SystemRoot ?? process.env.windir;
assert(process.platform === 'win32', 'unsupported_platform', 'native Windows helper can only be built on Windows');
assert(systemRoot, 'compiler_unavailable', 'SystemRoot is not set');
const compiler = path.join(systemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');

async function compile(sourceName, outputName) {
  const source = path.join(root, 'native', 'windows', sourceName);
  const output = path.join(outputDirectory, outputName);
  const result = spawnSync(compiler, [
    '/nologo',
    '/target:exe',
    '/platform:x64',
    '/optimize+',
    `/out:${output}`,
    '/reference:System.Web.Extensions.dll',
    source,
  ], { shell: false, encoding: 'utf8', windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${sourceName} compilation failed (${result.status}): ${result.stdout}${result.stderr}`);
  const sourceSha256 = createHash('sha256').update(await readFile(source)).digest('hex');
  const executableSha256 = createHash('sha256').update(await readFile(output)).digest('hex');
  return { source: sourceName, output, sourceSha256, executableSha256 };
}

await mkdir(outputDirectory, { recursive: true });
const artifacts = [
  await compile('DgaWorkerNative.cs', 'dga-worker-native.exe'),
  await compile('DgaProbeFixture.cs', 'dga-probe-fixture.exe'),
];
process.stdout.write(`${JSON.stringify({ compiler, artifacts }, null, 2)}\n`);
