import { assert, DgaError } from './errors.js';

const EVENT_TYPES = new Set(['session', 'status', 'text', 'thinking', 'tool_call', 'tool_result', 'final', 'error']);
const encoder = new TextEncoder();

export class HeadlessNdjsonParser {
  constructor({ expectedSessionId = null, maxEventBytes = 32 * 1024, maxFinalBytes = 4 * 1024 * 1024, maxTotalBytes = 16 * 1024 * 1024 } = {}) {
    assert(Number.isInteger(maxEventBytes) && maxEventBytes > 0, 'invalid_output_limit', 'maxEventBytes must be positive');
    assert(Number.isInteger(maxFinalBytes) && maxFinalBytes > 0, 'invalid_output_limit', 'maxFinalBytes must be positive');
    assert(Number.isInteger(maxTotalBytes) && maxTotalBytes >= maxFinalBytes, 'invalid_output_limit', 'maxTotalBytes must cover maxFinalBytes');
    this.expectedSessionId = expectedSessionId;
    this.maxEventBytes = maxEventBytes;
    this.maxFinalBytes = maxFinalBytes;
    this.maxTotalBytes = maxTotalBytes;
    this.decoder = new TextDecoder('utf-8', { fatal: true });
    this.pending = '';
    this.totalBytes = 0;
    this.sessionId = null;
    this.final = null;
    this.eventCounts = {};
    this.failure = null;
    this.ended = false;
  }

  fail(code, message) {
    this.failure ??= new DgaError(code, message, { totalBytes: this.totalBytes, eventCounts: { ...this.eventCounts } });
    throw this.failure;
  }

  write(chunk) {
    if (this.failure) throw this.failure;
    assert(!this.ended, 'parser_finished', 'cannot append output after finish');
    assert(typeof chunk === 'string' || chunk instanceof Uint8Array, 'invalid_ndjson', 'output chunks must be strings or Uint8Array');
    const bytes = typeof chunk === 'string' ? encoder.encode(chunk).length : chunk.byteLength;
    this.totalBytes += bytes;
    if (this.totalBytes > this.maxTotalBytes) this.fail('output_limit_exceeded', 'Headless stdout exceeds the total output limit');
    try {
      this.pending += this.decoder.decode(typeof chunk === 'string' ? encoder.encode(chunk) : chunk, { stream: true });
    } catch {
      this.fail('invalid_ndjson', 'Headless stdout is not valid UTF-8');
    }
    let newline;
    while ((newline = this.pending.indexOf('\n')) !== -1) {
      const line = this.pending.slice(0, newline);
      this.pending = this.pending.slice(newline + 1);
      this.consumeLine(line, 1);
    }
    return this;
  }

  consumeLine(source, newlineBytes) {
    const line = source.endsWith('\r') ? source.slice(0, -1) : source;
    if (line.trim() === '') return;
    if (this.final) this.fail('event_after_final', 'no Headless event may follow final');
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      this.fail('invalid_ndjson', 'Headless output contains an invalid JSON event');
    }
    if (!event || typeof event !== 'object' || Array.isArray(event) || !EVENT_TYPES.has(event.type)) {
      this.fail('invalid_event', 'Headless output contains an unknown or malformed event');
    }
    const size = encoder.encode(source).byteLength + newlineBytes;
    if (event.type === 'final') {
      if (size > this.maxFinalBytes) this.fail('output_limit_exceeded', 'final event exceeds the configured output limit');
    } else if (size > this.maxEventBytes) {
      this.fail('output_limit_exceeded', `non-final ${event.type} event exceeds the 32 KiB protocol limit`);
    }
    if (event.type === 'error') this.fail('headless_error_event', 'Headless emitted an error event');
    if (!this.sessionId) {
      if (event.type !== 'session' || typeof event.sessionId !== 'string' || event.sessionId.trim() === '') {
        this.fail('missing_session', 'the first Headless event must carry a sessionId');
      }
      if (this.expectedSessionId !== null && event.sessionId !== this.expectedSessionId) {
        this.fail('session_mismatch', 'Headless session does not match the requested session');
      }
      this.sessionId = event.sessionId;
    } else if (event.type === 'session') {
      this.fail('duplicate_session', 'Headless emitted more than one session event');
    }
    if (['text', 'thinking'].includes(event.type) && typeof event.text !== 'string') {
      this.fail('invalid_event', `${event.type} must carry text`);
    }
    if (event.type === 'final') {
      if (event.sessionId !== this.sessionId) this.fail('session_mismatch', 'final event belongs to another session');
      if (typeof event.text !== 'string') this.fail('invalid_event', 'final event must carry text');
      this.final = event;
    }
    this.eventCounts[event.type] = (this.eventCounts[event.type] ?? 0) + 1;
  }

  finish(outcome) {
    if (this.failure) throw this.failure;
    assert(!this.ended, 'parser_finished', 'finish may only be called once');
    this.ended = true;
    try {
      this.pending += this.decoder.decode();
    } catch {
      this.fail('invalid_ndjson', 'Headless stdout ends with incomplete UTF-8');
    }
    if (this.pending) {
      const pending = this.pending;
      this.pending = '';
      this.consumeLine(pending, 0);
    }
    if (!this.sessionId) this.fail('missing_session', 'Headless emitted no session event');
    if (!this.final) this.fail('missing_final', 'Headless ended without a final event');
    if (!outcome || outcome.process?.exitCode !== 0 || outcome.helper?.exitCode !== 0) {
      this.fail('headless_process_failed', 'Headless completion requires both worker and helper exit code zero');
    }
    if (outcome.timedOut || outcome.aborted || outcome.outputCollected !== true || outcome.outputTruncated || outcome.stopEvidence?.treeStopped !== true || outcome.stopEvidence.remainingProcessIds?.length !== 0 || outcome.state !== 'stopped') {
      this.fail('headless_not_stopped', 'completion requires an untruncated stream and a fully stopped external worker tree');
    }
    if (this.final.reason?.kind !== 'completed') this.fail('headless_turn_incomplete', 'final reason is not completed');
    return {
      status: 'completed',
      sessionId: this.sessionId,
      text: this.final.text,
      reason: this.final.reason,
      eventCounts: { ...this.eventCounts },
      totalBytes: this.totalBytes,
      usage: { tokens: 'unknown', cost: 'unknown' },
    };
  }
}

export function parseHeadlessOutput(stdout, outcome, options = {}) {
  return new HeadlessNdjsonParser(options).write(stdout).finish(outcome);
}
