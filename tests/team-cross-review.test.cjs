const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const protocol = fs.readFileSync(path.join(root, 'team/CROSS-REVIEW.md'), 'utf8');
const template = fs.readFileSync(path.join(root, 'team/CROSS-REVIEW.template.md'), 'utf8');

test('cross-review protocol separates implementer and reviewer', () => {
  assert.match(protocol, /different Muse\/model than the implementer/);
  assert.match(protocol, /No claim, no work/);
});

test('cross-review protocol bounds rounds and requires evidence', () => {
  assert.match(protocol, /One verification round/);
  assert.match(protocol, /reproducible example, failing test, or live trace/);
  assert.match(protocol, /MERGE, BLOCK, or FOLLOW-UP/);
});

test('cross-review template carries issue and decision ledgers', () => {
  assert.match(template, /## Issue ledger/);
  assert.match(template, /## Decision ledger/);
  assert.match(template, /## Verdict/);
});
