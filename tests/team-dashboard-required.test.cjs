'use strict';
// Deletion gate that survives deleting the dashboard itself: this file is
// separate from tests/team-dashboard.test.cjs, so removing public/team.html
// and/or the dashboard behavior test still fails the team gate.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
test('dashboard html + behavior test are required files (deletion fails)', () => {
  for (const rel of ['public/team.html', 'tests/team-dashboard.test.cjs']) {
    const p = path.join(root, rel);
    assert.ok(fs.existsSync(p) && fs.statSync(p).size > 0, 'required dashboard file missing: ' + rel);
  }
});
