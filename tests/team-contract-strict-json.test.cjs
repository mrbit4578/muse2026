'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const contract = require('../team/contract/index.cjs');
const { parseJsonStrict, canonicalJson, ContractError } = require('../team/contract/strict-json.cjs');
const compiled = require('../team/contract/compiled-validators.gen.cjs');
const { runCodegen, computeGeneratedFiles } = require('../team/codegen/generate.cjs');

const root = path.resolve(__dirname, '..');

test('I5 strict JSON accepts valid LF, CRLF, mixed LF/CRLF, and safe __proto__ own property', () => {
  const lf = '{\n  "a": 1,\n  "b": [true, false, null, "ok", -12.5e2]\n}\n';
  const crlf = lf.replace(/\n/g, '\r\n');
  const mixed = '{\r\n  "a": 1,\n  "b": [true, false, null, "ok", -12.5e2]\r\n}\n';
  assert.deepEqual(parseJsonStrict(lf), parseJsonStrict(crlf));
  assert.deepEqual(parseJsonStrict(lf), parseJsonStrict(mixed));

  const protoParsed = parseJsonStrict('{"__proto__":{"role":"admin"},"normal":1}');
  assert.equal(({}).role, undefined, 'Object.prototype must never be polluted');
  assert.equal(Object.prototype.hasOwnProperty.call(protoParsed, '__proto__'), true);
  assert.equal(protoParsed.normal, 1);
});

test('I5 strict JSON fails closed on duplicate keys, trailing garbage, non-JSON tokens, surrogates, encodings, and limits', () => {
  const badInputs = [
    ['{"a":1,"a":2}', 'DUPLICATE_KEY'],
    ['{"nested":{"k":1,"k":2}}', 'DUPLICATE_KEY'],
    ['{"id":1,"\\u0069d":2}', 'DUPLICATE_KEY'],
    ['{"__proto__":1,"__proto__":2}', 'DUPLICATE_KEY'],
    ['{"a":1}{"b":2}', 'TRAILING_DATA'],
    ['{"a":1} // comment', 'TRAILING_DATA'],
    ['{/* comment */"a":1}', 'EXPECTED_KEY'],
    ['{"a":NaN}', 'INVALID_TOKEN'],
    ['{"a":Infinity}', 'INVALID_TOKEN'],
    ['{"a":-Infinity}', 'INVALID_TOKEN'],
    ['{"a":+1}', 'INVALID_TOKEN'],
    ['{"a":01}', 'LEADING_ZERO'],
    ['{"a":1e400}', 'NON_FINITE_NUMBER'],
    ["{'a':1}", 'EXPECTED_KEY'],
    ['{"a":1,}', 'TRAILING_COMMA'],
    ['[1,2,]', 'TRAILING_COMMA'],
    ['{"a":"raw\nnewline"}', 'UNESCAPED_CONTROL_CHAR'],
    ['{"a":"raw\rcr"}', 'UNESCAPED_CONTROL_CHAR'],
    ['{"a":"\\uD800"}', 'INVALID_SURROGATE_ESCAPE'],
    ['{"a":"\\uDC00"}', 'INVALID_SURROGATE_ESCAPE'],
    ['{"a":"\\uD800\\u0041"}', 'INVALID_SURROGATE_ESCAPE'],
    ['\uFEFF{"a":1}', 'INVALID_ENCODING_BOM'],
    ['a" + "\\uD800', 'INVALID_TOKEN'],
  ];

  for (const [raw, expectedCode] of badInputs) {
    assert.throws(
      () => parseJsonStrict(raw),
      (err) => err instanceof ContractError && err.code === expectedCode,
      `Expected ${expectedCode}`,
    );
  }

  // Raw JS string containing unpaired UTF-16 code unit
  assert.throws(
    () => parseJsonStrict('{"a":"' + String.fromCharCode(0xD800) + '"}'),
    (err) => err instanceof ContractError && err.code === 'INVALID_SURROGATE_ENCODING',
  );

  // Invalid UTF-8 bytes & UTF-8 BOM in Buffer
  assert.throws(
    () => parseJsonStrict(Buffer.from([0xEF, 0xBB, 0xBF, 0x7B, 0x7D])),
    (err) => err instanceof ContractError && err.code === 'INVALID_ENCODING_BOM',
  );
  assert.throws(
    () => parseJsonStrict(Buffer.from([0x7B, 0x22, 0x61, 0x22, 0x3A, 0xC3, 0x28, 0x7D])),
    (err) => err instanceof ContractError && err.code === 'INVALID_UTF8_ENCODING',
  );

  // Depth and byte size limits
  assert.throws(
    () => parseJsonStrict('['.repeat(10) + '1' + ']'.repeat(10), { maxDepth: 8 }),
    (err) => err instanceof ContractError && err.code === 'MAX_DEPTH_EXCEEDED',
  );
  assert.throws(
    () => parseJsonStrict('{"payload":"' + 'x'.repeat(200) + '"}', { maxBytes: 64 }),
    (err) => err instanceof ContractError && err.code === 'MAX_SIZE_EXCEEDED',
  );
});

test('I5 compiled closed-contract validators reject unknown fields and wrong types across all entities', () => {
  assert.equal(
    compiled.validateBoardStruct({
      version: 1,
      agents: [{ id: 'mese.mrbit', role: 'team_lead' }],
      tasks: [],
      extraRoot: 1,
    }).code,
    'UNKNOWN_FIELD',
  );

  assert.equal(
    compiled.validateBoardStruct({
      version: 1,
      agents: [{ id: 'mese.mrbit', role: 'team_lead', extraAgent: true }],
      tasks: [],
    }).code,
    'UNKNOWN_FIELD',
  );

  assert.equal(
    compiled.validateHandoffStruct({
      summary: 's',
      evidence: 'e',
      nextStep: 'n',
      extraHandoff: 'nope',
    }).code,
    'UNKNOWN_FIELD',
  );

  assert.equal(
    compiled.validateHistoryEventStruct({
      at: '2026-12-28T00:00:00Z',
      by: 'mese.mrbit',
      event: 'claim',
      unexpected: 1,
    }).code,
    'UNKNOWN_FIELD',
  );

  assert.equal(
    compiled.validateRegistryStruct({
      version: 1,
      teamLead: 'mese.mrbit',
      agents: [{ id: 'mese.mrbit', role: 'team_lead' }],
      projects: [{ id: 'project-1', name: 'P1' }],
      rules: { leaseMinutes: 120, noClaimNoWork: true, productionNeedsOwnerApproval: true, secretsInRepo: false },
      extraRegistryField: 123,
    }).code,
    'UNKNOWN_FIELD',
  );

  assert.equal(
    compiled.validateHarnessEventStruct({
      schemaVersion: 1,
      seq: 1,
      eventType: 'check_result',
      checkId: 'CHK-I1-LIVE-BOARD-REGISTRY',
      invariantId: 'I1',
      verdict: 'pass',
      headSha: 'a'.repeat(40),
      harnessSource: 'trusted_out_of_tree',
      evidenceRefs: ['team/board.json'],
      reasonCode: 'OK',
      extraEventField: true,
    }).code,
    'UNKNOWN_FIELD',
  );
});

test('I5 codegen produces zero diff and no runtime generic schema interpreter exists in contract enforcement', () => {
  const check = runCodegen(root, { check: true });
  assert.equal(check.ok, true, 'Committed generated schemas/validators/bundles drifted: ' + check.drifted.join(', '));
  assert.deepEqual(check.drifted, []);

  const first = computeGeneratedFiles();
  const second = computeGeneratedFiles();
  assert.deepEqual(first, second);

  // Canonical JSON sorts keys deterministically regardless of insertion order
  assert.equal(canonicalJson({ b: 1, a: 2 }), canonicalJson({ a: 2, b: 1 }));

  // Verify enforcement module contains no generic evalSchema/checkSchema interpreter
  const contractSrc = fs.readFileSync(path.join(root, 'team/contract/index.cjs'), 'utf8');
  const compiledSrc = fs.readFileSync(path.join(root, 'team/contract/compiled-validators.gen.cjs'), 'utf8');
  assert.equal(/evalSchema|checkSchema|resolveRef/.test(contractSrc), false);
  assert.equal(/evalSchema|checkSchema|resolveRef/.test(compiledSrc), false);
  assert.ok(typeof contract.parseBoardStrict === 'function');
});
