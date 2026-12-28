'use strict';
// Deletion gate that survives deleting the dashboard itself. Diagnostics are
// fixed strings: manifest entries are untrusted and must never reach logs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const EXPECTED = [
  'team/dashboard-required.json',
  'public/team.html',
  'tests/team-dashboard-required.test.cjs',
  'tests/team-dashboard.test.cjs',
];
test('dashboard html + behavior test are required files (deletion fails)', () => {
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(path.join(root, 'team/dashboard-required.json'), 'utf8')); }
  catch (_) { assert.fail('dashboard manifest invalid (details withheld)'); }
  assert.ok(Array.isArray(manifest) && manifest.length === EXPECTED.length
    && EXPECTED.every((rel) => manifest.includes(rel)),
  'dashboard manifest changed (details withheld)');
  for (const rel of EXPECTED) {
    let ok = false;
    try { ok = fs.lstatSync(path.join(root, rel)).isFile() && fs.statSync(path.join(root, rel)).size > 0; }
    catch (_) { ok = false; }
    assert.ok(ok, 'required dashboard file missing (details withheld)');
  }
});
