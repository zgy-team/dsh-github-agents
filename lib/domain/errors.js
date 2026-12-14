export class DgaError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'DgaError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export function assert(condition, code, message, details) {
  if (!condition) throw new DgaError(code, message, details);
}
