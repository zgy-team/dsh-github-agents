import { createHash } from 'node:crypto';
import { assert } from '../domain/errors.js';
import { jcsCanonicalize } from './jcs.js';

export const WORKER_LAUNCH_CONTRACT_REVISION = 'windows-isolated-argv-v1';

export function workerLaunchDigest({ executable, argv, cwd, env = {}, timeoutMs }) {
  const entries = Object.entries(env).map(([name, value]) => {
    assert(/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && typeof value === 'string' && !value.includes('\0'), 'invalid_environment', 'environment entries must be safe strings');
    return { name: name.toUpperCase(), value };
  });
  assert(new Set(entries.map((entry) => entry.name)).size === entries.length, 'invalid_environment', 'environment names must be unique on Windows');
  const environment = entries.map(({ name, value }) => ({
    name,
    valueSha256: createHash('sha256').update(value, 'utf8').digest('hex'),
  })).sort((left, right) => left.name.localeCompare(right.name));
  const body = jcsCanonicalize({
    contractRevision: WORKER_LAUNCH_CONTRACT_REVISION,
    executable,
    argv,
    cwd,
    environment,
    timeoutMs,
  });
  return createHash('sha256').update(body, 'utf8').digest('hex');
}
