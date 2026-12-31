'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadTeamBoardState, normalizeIdentity } = require('../api/team-board.js');
const { renderTeamBoardHtml } = require('../public/team-board-view.js');

const NOW = Date.parse('2026-12-31T00:00:00Z');

function writeTempBoard(data) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-team-screen-'));
  const file = path.join(dir, 'board.json');
  fs.writeFileSync(file, JSON.stringify(data), 'utf8');
  return file;
}

function validBoard(overrides = {}) {
  return {
    sources: ['team/board.json'],
    version: 3,
    freshUntil: NOW + 60000,
    agents: [
      { id: 'mese.mrbit', role: 'team_lead', boardAck: { event: 'board_ack', version: 3, taskIds: ['T-003', 'T-005'] } },
      { id: 'Muse.H', role: 'member', boardAck: { event: 'board_ack', version: 3, taskIds: ['T-003'] } },
      { id: 'muse.sro', role: 'member' },
    ],
    heartbeats: { 'muse.sro': new Date(NOW).toISOString() },
    tasks: [
      { id: 'T-003', title: 'Task 3', status: 'claimed', scope: ['team/'], owner: ' Muse.H ', leaseUntil: new Date(NOW + 60000).toISOString() },
      { id: 'T-005', title: 'Task 5', status: 'ready', scope: ['docs/'], owner: null },
    ],
    ...overrides,
  };
}

test('stale board shows blocked state and renders stale banner', () => {
  const file = writeTempBoard(validBoard({ freshUntil: NOW - 1000 }));
  const state = loadTeamBoardState({ boardPath: file, now: NOW });
  assert.equal(state.ok, true);
  assert.equal(state.stale, true);
  assert.equal(state.blocked, true);
  const html = renderTeamBoardHtml(state);
  assert.match(html, /ĐANG KHÓA GHI/);
  assert.match(html, /stale/);
});

test('ACK vs heartbeat rendered as distinct states', () => {
  const file = writeTempBoard(validBoard());
  const state = loadTeamBoardState({ boardPath: file, now: NOW });
  const h = state.agents.find((a) => a.id === 'muse.h');
  const sro = state.agents.find((a) => a.id === 'muse.sro');
  assert.equal(h.ack.acked, true);
  assert.equal(sro.ack.acked, false);
  assert.equal(sro.heartbeat.alive, true);
  const html = renderTeamBoardHtml(state);
  assert.match(html, /Đã ACK v3/);
  assert.match(html, /Chưa ACK/);
  assert.match(html, /Đang hoạt động \(Alive\)/);
});

test('identity variants normalize to one member', () => {
  assert.equal(normalizeIdentity(' Mese.MrBit '), 'muse.mrbit');
  const file = writeTempBoard(validBoard({
    agents: [
      { id: 'mese.mrbit', role: 'team_lead' },
      { id: '  MUSE.MRBIT ', role: 'team_lead' },
    ],
  }));
  const state = loadTeamBoardState({ boardPath: file, now: NOW });
  assert.equal(state.agents.length, 1);
  assert.equal(state.agents[0].id, 'muse.mrbit');
});

test('wrong, duplicate, or missing source is flagged and blocked', () => {
  for (const bad of [{ sources: ['other.json'] }, { sources: ['team/board.json', 'other.json'] }, { sources: undefined }]) {
    const file = writeTempBoard(validBoard(bad));
    const state = loadTeamBoardState({ boardPath: file, now: NOW });
    assert.equal(state.source.ok, false);
    assert.equal(state.blocked, true);
  }
});

test('tasks group by status and missing board renders error state', () => {
  const file = writeTempBoard(validBoard());
  const state = loadTeamBoardState({ boardPath: file, now: NOW });
  assert.equal(state.tasksByStatus.claimed.length, 1);
  assert.equal(state.tasksByStatus.ready.length, 1);

  const missing = loadTeamBoardState({ boardPath: path.join(os.tmpdir(), 'nonexistent-board-xyz.json'), now: NOW });
  assert.equal(missing.ok, false);
  assert.equal(missing.missing, true);
  const html = renderTeamBoardHtml(missing);
  assert.match(html, /Lỗi bảng điều phối/);
});

test('vercel.json includes team/board.json and team/lib/** for server.js bundle', () => {
  const vercel = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'vercel.json'), 'utf8'));
  const includeFiles = vercel.builds?.[0]?.config?.includeFiles || [];
  assert.ok(includeFiles.includes('team/board.json'), 'team/board.json must be in includeFiles');
  assert.ok(includeFiles.includes('team/lib/**'), 'team/lib/** must be in includeFiles');
});

test('public/app.js keeps /api/team/board same-origin while rewriting other /api/ paths', () => {
  const vm = require('node:vm');
  const appSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const fetchMatch = appSrc.match(/const ROUTER_BASE[\s\S]*?window\.fetch = function[\s\S]*?\};/);
  assert.ok(fetchMatch, 'fetch override block must exist in public/app.js');
  const calls = [];
  const ctx = {
    window: {
      MUSE_ROUTER_URL: 'https://router.example.com/',
      location: { origin: 'https://app.example.com' },
      fetch: (url) => { calls.push(url); return Promise.resolve(); },
    },
  };
  vm.runInNewContext(fetchMatch[0], ctx);
  ctx.window.fetch('/api/team/board');
  ctx.window.fetch('/api/team/board?t=1');
  ctx.window.fetch('/api/accounts');
  assert.deepEqual(calls, [
    '/api/team/board',
    '/api/team/board?t=1',
    'https://router.example.com/api/accounts',
  ]);
});

test('renderTeamBoardHtml maps normalized {board:{...}} API payload', () => {
  const html = renderTeamBoardHtml({
    ok: true,
    blocked: false,
    board: {
      sources: ['team/board.json'],
      version: 4,
      freshUntil: NOW + 60000,
      agents: [
        { id: 'muse.h', role: 'member', boardAck: { event: 'board_ack', version: 4, taskIds: ['T-003', 'T-005'] } },
      ],
      heartbeats: { 'muse.h': new Date(NOW).toISOString() },
      tasks: [{ id: 'T-005', title: 'First session', status: 'ready', owner: null }],
    },
  });
  assert.match(html, /team\/board\.json/);
  assert.match(html, /Revision:<\/strong> 4/);
  assert.match(html, /muse\.h/);
  assert.match(html, /Đã ACK v4/);
  assert.match(html, /Đang hoạt động \(Alive\)/);
  assert.match(html, /T-005/);
});

test('ACK remains valid after heartbeat bumps board version, but invalidates if task.updatedAt is newer', () => {
  const html = renderTeamBoardHtml({
    ok: true,
    blocked: false,
    board: {
      sources: ['team/board.json'],
      version: 4,
      freshUntil: NOW + 60000,
      agents: [
        { id: 'muse.h', role: 'member', boardAck: { event: 'board_ack', version: 2, ackedAt: new Date(NOW).toISOString(), taskIds: ['T-003', 'T-005'] } },
      ],
      heartbeats: { 'muse.h': new Date(NOW + 1000).toISOString() },
      tasks: [
        { id: 'T-003', title: 'T3', status: 'ready', owner: null, updatedAt: new Date(NOW - 5000).toISOString() },
        { id: 'T-005', title: 'T5', status: 'ready', owner: null, updatedAt: new Date(NOW + 5000).toISOString() },
      ],
    },
  });
  assert.match(html, /Đã ACK v2/);
  assert.match(html, /T-003[\s\S]*ACK: muse\.h/);
  assert.match(html, /T-005[\s\S]*ACK: Chưa có/);
});

test('UI teamLogin trims key, verifies via POST heartbeat, and unlocks actions only on 200', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  assert.match(appJs, /const candidate = input\.value\.trim\(\);/);
  assert.match(appJs, /action:\s*'heartbeat',\s*expectedRevision/);
  assert.match(appJs, /teamAuthenticated = true;/);
  assert.match(appJs, /Khóa không hợp lệ \(401\)\./);
  assert.match(appJs, /actions\.disabled = !\(teamAuthenticated \|\| teamState\?\.readId\) \|\| Boolean\(teamState\?\.blocked\);/);
});
