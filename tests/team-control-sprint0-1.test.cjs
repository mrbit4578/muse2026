const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const doc = fs.readFileSync(path.join(__dirname, '..', 'team/CONTROL-SPRINT0-1.md'), 'utf8');

test('one authoritative board source, stale data locks writes', () => {
  assert.match(doc, /One board source decides task state/);
  assert.match(doc, /locks write actions/);
});

test('board ACK is separate from heartbeat', () => {
  assert.match(doc, /Heartbeat only proves a session is alive/);
  assert.match(doc, /never on heartbeat alone/);
});

test('sprint gates require Sro ACK of T-003 and T-005', () => {
  assert.match(doc, /Muse\.Sro ACK includes T-003/);
  assert.match(doc, /root cause for Muse\.Sro not seeing T-003\/T-005/);
});
