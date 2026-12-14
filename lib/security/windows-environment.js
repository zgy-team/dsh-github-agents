import path from 'node:path';
import { assert } from '../domain/errors.js';

export const PRIVATE_WORKER_ENVIRONMENT_NAMES = Object.freeze([
  'APPDATA',
  'DSH_HOME',
  'HOME',
  'HOMEDRIVE',
  'HOMEPATH',
  'LOCALAPPDATA',
  'TEMP',
  'TMP',
  'USERDOMAIN',
  'USERNAME',
  'USERPROFILE',
]);

export function privateWorkerEnvironment(worker, values, machineName) {
  const home = path.join(worker.root, 'home');
  const temporary = path.join(worker.root, 'tmp');
  const driveRoot = path.parse(home).root;
  const required = {
    HOME: home,
    USERPROFILE: home,
    HOMEDRIVE: driveRoot.replace(/[\\/]$/, ''),
    HOMEPATH: `\\${home.slice(driveRoot.length)}`,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    TEMP: temporary,
    TMP: temporary,
    USERNAME: `dga-${worker.workerId.replaceAll('-', '').slice(0, 16)}`,
    USERDOMAIN: machineName,
    DSH_HOME: path.join(home, '.dsh'),
  };
  const environment = {};
  for (const [name, value] of Object.entries(values)) {
    const normalized = name.toUpperCase();
    if (normalized in required) {
      assert(value === required[normalized], 'reserved_worker_environment', `${normalized} is fixed by the external worker boundary`);
    } else {
      environment[name] = value;
    }
  }
  return { ...environment, ...required };
}
