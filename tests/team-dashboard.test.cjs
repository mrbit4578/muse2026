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

