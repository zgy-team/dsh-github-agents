import test from 'node:test';
import assert from 'node:assert/strict';
import { jcsCanonicalize, JcsError } from '../../lib/security/jcs.js';

test('JCS sorts UTF-16 keys and uses ECMAScript number serialization', () => {
  const value = {
    '\u{1f600}': 'smile',
    '€': 'Euro',
    a: [1e21, 0.000001, -0, 1e-7, 333333333.33333329],
    A: 1,
  };
  assert.equal(
    jcsCanonicalize(value),
    '{"A":1,"a":[1e+21,0.000001,0,1e-7,333333333.3333333],"€":"Euro","😀":"smile"}',
  );
});

test('JCS is independent of object insertion order', () => {
  assert.equal(jcsCanonicalize({ b: 2, a: 1 }), jcsCanonicalize({ a: 1, b: 2 }));
  assert.equal(jcsCanonicalize(['b', { d: 4, c: 3 }]), '["b",{"c":3,"d":4}]');
});

test('JCS rejects values outside the RFC 8785 data model', () => {
  for (const value of [undefined, 1n, Number.NaN, Number.POSITIVE_INFINITY, '\ud800', new Date()]) {
    assert.throws(() => jcsCanonicalize({ value }), JcsError);
  }
  assert.throws(() => jcsCanonicalize({ value: undefined }), JcsError);
});
