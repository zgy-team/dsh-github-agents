export class JcsError extends Error {
  constructor(message) {
    super(message);
    this.name = 'JcsError';
    this.code = 'invalid_jcs_value';
  }
}

function assertString(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) throw new JcsError('lone high surrogate');
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new JcsError('lone low surrogate');
    }
  }
  return JSON.stringify(value);
}

function serialize(value) {
  if (value === null) return 'null';
  if (typeof value === 'string') return assertString(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new JcsError('non-finite number');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => serialize(entry)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new JcsError('non-plain object');
    }
    const entries = [];
    for (const key of Object.keys(value).sort()) {
      const entry = value[key];
      if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol' || typeof entry === 'bigint') {
        throw new JcsError(`unsupported value at ${key}`);
      }
      entries.push(`${assertString(key)}:${serialize(entry)}`);
    }
    return `{${entries.join(',')}}`;
  }
  throw new JcsError(`unsupported type ${typeof value}`);
}

export function jcsCanonicalize(value) {
  return serialize(value);
}

export function jcsBytes(value) {
  return new TextEncoder().encode(jcsCanonicalize(value));
}
