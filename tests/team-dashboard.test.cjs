'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const htmlPath = path.join(__dirname, '..', 'public', 'team.html');

test('public/team.html exists and is non-empty', () => {
  assert.equal(fs.existsSync(htmlPath), true);
  const content = fs.readFileSync(htmlPath, 'utf8');
  assert.ok(content.length > 0);
});

test('embeds board.example.json agents and task T-001 with unclaimed owner handling', () => {
  const content = fs.readFileSync(htmlPath, 'utf8');
  assert.match(content, /mese\.mrbit/);
  assert.match(content, /muse\.h/);
  assert.match(content, /T-001/);
  assert.match(content, /unclaimed/);
});

test('includes all 7 board statuses', () => {
  const content = fs.readFileSync(htmlPath, 'utf8');
  for (const status of ['backlog', 'ready', 'claimed', 'in_progress', 'blocked', 'review', 'done']) {
    assert.ok(content.includes(status), `missing status: ${status}`);
  }
});

test('includes paste-load and reset controls', () => {
  const content = fs.readFileSync(htmlPath, 'utf8');
  assert.match(content, /board-json-input/);
  assert.match(content, /load-board-btn/);
  assert.match(content, /reset-board-btn/);
});

test('has no external script src and no innerHTML usage', () => {
  const content = fs.readFileSync(htmlPath, 'utf8');
  assert.equal(/<script[^>]+src\s*=/i.test(content), false);
  assert.equal(/innerHTML/i.test(content), false);
});

test('fetches live board.json with example fallback badges', () => {
  const content = fs.readFileSync(htmlPath, 'utf8');
  assert.ok(content.includes('https://raw.githubusercontent.com/mrbit4578/muse2026/main/team/board.json'));
  assert.ok(content.includes('Live Data (team/board.json)'));
  assert.ok(content.includes('Example Data (team/board.example.json)'));
});


test('river round2: auto-refresh, stale-live, lease expiring alerts', () => {
  const content = fs.readFileSync(htmlPath, 'utf8');
  assert.match(content, /AUTO_REFRESH_MS = 60000/);
  assert.match(content, /setInterval/);
  assert.match(content, /sourceMode !== 'custom'/);
  assert.match(content, /Live Data STALE/);
  assert.match(content, /LEASE_WARN_MS = 15 \* 60 \* 1000/);
  assert.match(content, /lease: expiring in/);
  assert.match(content, /heartbeat soon/);
  assert.match(content, /last-updated/);
  assert.match(content, /Custom Data \(pasted JSON\)/);
});

test('hardening: in-flight guard, AbortController timeout, and malformed/alert checks', () => {
  const content = fs.readFileSync(htmlPath, 'utf8');
  assert.match(content, /liveFetchInFlight/);
  assert.match(content, /AbortController/);
  assert.match(content, /8000/);
  assert.match(content, /Duplicate agent id/);
  assert.match(content, /Duplicate task id/);
  assert.match(content, /invalid status/);
  assert.match(content, /has no owner/);
  assert.match(content, /without complete handoff/);
});


test('river round3: no fake Live label (explicit mode, generation race guard, stale not green)', () => {
  const content = fs.readFileSync(htmlPath, 'utf8');
  assert.match(content, /function renderBoard\(board, mode\)/);
  assert.match(content, /renderBoard\(EXAMPLE_BOARD, 'example'\)/);
  assert.match(content, /renderBoard\(parsed, 'custom'\)/);
  assert.match(content, /renderBoard\(parsed, 'live'\)/);
  assert.match(content, /fetchGeneration \+= 1/);
  assert.match(content, /generation !== fetchGeneration \|\| sourceMode === 'custom'/);
  assert.match(content, /not live yet/);
  assert.doesNotMatch(content, /renderBoard\([^,]+, (true|false)\)/);
});

test('river round3: lease alerts mirror board.cjs (review never expires, blocked not reclaimable)', () => {
  const content = fs.readFileSync(htmlPath, 'utf8');
  assert.match(content, /review never expires, waits on lead/);
  assert.match(content, /lease: awaiting lead/);
  assert.match(content, /blocked is not reclaimable/);
  assert.match(content, /lease: invalid/);
  assert.match(content, /activeTasks\[i\]\.owner !== activeTasks\[j\]\.owner/);
});
