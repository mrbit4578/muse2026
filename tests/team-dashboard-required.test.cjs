'use strict';
/**
 * Dashboard Deletion Gate Test (I7).
 * Verifies team/dashboard-required.json and all required dashboard artifacts
 * (including both public/team.html and dist/team.html bundles) exist as
 * non-empty regular files. Diagnostics use fixed strings only.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseJsonStrict } = require('../team/contract/strict-json.cjs');

const root = path.resolve(__dirname, '..');
const EXPECTED = [
  'team/dashboard-required.json',
  'public/team.html',
  'dist/team.html',
  'tests/team-dashboard-required.test.cjs',
  'tests/team-dashboard.test.cjs',
];

test('dashboard bundles + behavior tests are required regular files (deletion or symlink fails)', () => {
  let manifest;
  try {
    manifest = parseJsonStrict(fs.readFileSync(path.join(root, 'team/dashboard-required.json')));
  } catch (_) {
    assert.fail('dashboard manifest invalid (details withheld)');
  }
  assert.ok(
    Array.isArray(manifest) &&
    manifest.length === EXPECTED.length &&
    EXPECTED.every((rel) => manifest.includes(rel)),
    'dashboard manifest changed (details withheld)',
  );
  for (const rel of EXPECTED) {
    let ok = false;
    try {
      const p = path.join(root, rel);
      const lst = fs.lstatSync(p);
      ok = lst.isFile() && !lst.isSymbolicLink() && lst.size > 0;
    } catch (_) {
      ok = false;
    }
    assert.ok(ok, 'required dashboard file missing (details withheld)');
  }
});
