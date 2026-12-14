import test from 'node:test';
import assert from 'node:assert/strict';
import { HeadlessNdjsonParser, parseHeadlessOutput } from '../../lib/domain/headless-ndjson.js';

const completed = {
  state: 'stopped',
  process: { exitCode: 0 },
  helper: { exitCode: 0 },
  stopEvidence: { treeStopped: true, remainingProcessIds: [] },
  timedOut: false,
  aborted: false,
  outputCollected: true,
  outputTruncated: false,
};

function events(finalReason = { kind: 'completed' }) {
  return [
    { type: 'session', sessionId: 'session-测试', cwd: 'T:\\synthetic' },
    { type: 'status', status: 'running' },
    { type: 'tool_result', status: 'completed', result: { exitCode: 17 } },
    { type: 'final', sessionId: 'session-测试', reason: finalReason, text: '完成' },
  ];
}

test('parser handles byte chunks, CRLF, missing final newline and tool exit independently', () => {
  const parser = new HeadlessNdjsonParser();
  const bytes = new TextEncoder().encode(events().map((event) => JSON.stringify(event)).join('\r\n'));
  for (const byte of bytes) parser.write(Uint8Array.of(byte));
  const result = parser.finish(completed);
  assert.equal(result.status, 'completed');
  assert.equal(result.sessionId, 'session-测试');
  assert.equal(result.text, '完成');
  assert.equal(result.eventCounts.tool_result, 1);
  assert.deepEqual(result.usage, { tokens: 'unknown', cost: 'unknown' });
});

test('final may exceed the ordinary event cap but remains bounded', () => {
  const text = 'x'.repeat(40000);
  const stdout = `${JSON.stringify({ type: 'session', sessionId: 'synthetic' })}\n${JSON.stringify({ type: 'final', sessionId: 'synthetic', reason: { kind: 'completed' }, text })}\n`;
  assert.equal(parseHeadlessOutput(stdout, completed).text, text);
  assert.throws(() => parseHeadlessOutput(stdout, completed, { maxFinalBytes: 20000 }), { code: 'output_limit_exceeded' });
});

test('exit zero and completed tool results cannot replace a valid final event', () => {
  const stdout = events().slice(0, 3).map((event) => JSON.stringify(event)).join('\n');
  assert.throws(() => parseHeadlessOutput(stdout, completed), { code: 'missing_final' });
  assert.throws(() => parseHeadlessOutput(`${JSON.stringify({ type: 'error', code: 'SYNTHETIC' })}\n${stdout}`, completed), { code: 'headless_error_event' });
});

test('failed turn, process failure and incomplete tree stop are not completion', () => {
  for (const reason of [null, { kind: 'error' }, { kind: 'aborted' }]) {
    const stdout = events(reason).map((event) => JSON.stringify(event)).join('\n');
    assert.throws(() => parseHeadlessOutput(stdout, completed), { code: 'headless_turn_incomplete' });
  }
  const stdout = events().map((event) => JSON.stringify(event)).join('\n');
  for (const outcome of [
    { ...completed, process: { exitCode: 1 } },
    { ...completed, helper: { exitCode: 1 } },
    { ...completed, timedOut: true },
    { ...completed, aborted: true },
    { ...completed, outputCollected: false },
    { ...completed, outputTruncated: true },
    { ...completed, state: 'reconcile' },
    { ...completed, stopEvidence: { treeStopped: false, remainingProcessIds: [123] } },
  ]) {
    assert.throws(() => parseHeadlessOutput(stdout, outcome), { code: /headless_(process_failed|not_stopped)/ });
  }
});

test('session identity is required and final cannot change it', () => {
  const wrongStart = events().map((event, index) => index === 0 ? { ...event, type: 'text', text: 'not a session' } : event);
  assert.throws(() => parseHeadlessOutput(wrongStart.map((event) => JSON.stringify(event)).join('\n'), completed), { code: 'missing_session' });
  const wrongEnd = events().map((event) => event.type === 'final' ? { ...event, sessionId: 'other' } : event);
  assert.throws(() => parseHeadlessOutput(wrongEnd.map((event) => JSON.stringify(event)).join('\n'), completed), { code: 'session_mismatch' });
  assert.throws(() => parseHeadlessOutput(events().map((event) => JSON.stringify(event)).join('\n'), completed, { expectedSessionId: 'requested' }), { code: 'session_mismatch' });
});

test('duplicate session, trailing events and malformed JSON are rejected', () => {
  for (const list of [
    [...events(), { type: 'text', text: 'late' }],
    [...events(), events()[0]],
    [{ type: 'mystery' }],
  ]) {
    assert.throws(() => parseHeadlessOutput(list.map((event) => JSON.stringify(event)).join('\n'), completed), { code: /event_after_final|invalid_event/ });
  }
  assert.throws(() => parseHeadlessOutput('{broken}\n', completed), { code: 'invalid_ndjson' });
  assert.throws(() => new HeadlessNdjsonParser().write(Uint8Array.of(0xff)), { code: 'invalid_ndjson' });
});

test('non-final events and total stdout have real byte limits', () => {
  const session = JSON.stringify({ type: 'session', sessionId: 'synthetic' });
  const text = JSON.stringify({ type: 'text', text: 'x'.repeat(33000) });
  assert.throws(() => parseHeadlessOutput(`${session}\n${text}\n`, completed), { code: 'output_limit_exceeded' });
  assert.throws(() => parseHeadlessOutput(`${session}\n${session}\n`, completed, { maxFinalBytes: 20, maxTotalBytes: 30 }), { code: 'output_limit_exceeded' });
});
