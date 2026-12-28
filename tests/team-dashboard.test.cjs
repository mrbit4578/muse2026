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

// --- River round4: executable behavior tests (vm + fake DOM/fetch/timers).
// Breaking the dashboard JS (fake Live, invalid commit, lease alerts) fails
// these; they do not string-match the HTML.
const vm = require('node:vm');

function makeElStub() {
  const el = {
    children: [], className: '', textContent: '', value: '',
    classList: { _s: new Set(), add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); }, contains(c) { return this._s.has(c); } },
    _listeners: {},
    appendChild(c) { this.children.push(c); return c; },
    removeChild(c) { this.children = this.children.filter((x) => x !== c); return c; },
    addEventListener(ev, fn) { (this._listeners[ev] = this._listeners[ev] || []).push(fn); },
    fire(ev) { for (const fn of this._listeners[ev] || []) fn(); },
    get firstChild() { return this.children[0] || null; },
    text() { return [this.textContent, ...this.children.map((c) => c.text())].filter(Boolean).join(' | '); },
  };
  return el;
}

function boardFixture(tasks) {
  return {
    version: 1,
    agents: [
      { id: 'mese.mrbit', role: 'team_lead' },
      { id: 'muse.h', role: 'member' },
      { id: 'muse.sro', role: 'member' },
    ],
    tasks,
  };
}
function taskFixture(over) {
  return Object.assign({
    id: 'T-100', title: 'Live task', status: 'ready', owner: null, leaseUntil: null,
    project: 'project-1', scope: ['team/board.json'], acceptance: [], history: [],
  }, over || {});
}

async function bootDashboard(fetchImpl) {
  const html = fs.readFileSync(htmlPath, 'utf8');
  const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
  const ids = ['data-source-badge', 'status-summary', 'alerts-list', 'agents-list',
    'tasks-list', 'board-json-input', 'load-board-btn', 'reset-board-btn',
    'last-updated', 'loader-error'];
  const els = {};
  for (const id of ids) els[id] = makeElStub();
  els['loader-error'].classList.add('hidden');
  const intervals = [];
  let nowOffset = 0;
  const RealDate = Date;
  class FakeDate extends RealDate {
    static now() { return RealDate.now() + nowOffset; }
    constructor(...args) { super(...(args.length ? args : [RealDate.now() + nowOffset])); }
  }
  const docListeners = {};
  const documentStub = {
    hidden: false,
    getElementById: (id) => els[id],
    createElement: () => makeElStub(),
    addEventListener: (ev, fn) => { (docListeners[ev] = docListeners[ev] || []).push(fn); },
  };
  const sandbox = {
    document: documentStub,
    fetch: fetchImpl,
    setInterval: (fn, ms) => { intervals.push({ fn, ms }); return intervals.length; },
    setTimeout, clearTimeout, AbortController, console, Date: FakeDate,
  };
  vm.createContext(sandbox);
  vm.runInContext(script, sandbox);
  const flush = async () => { for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r)); };
  await flush();
  return {
    els, intervals, flush, documentStub, docListeners,
    advanceNow: (ms) => { nowOffset += ms; },
    badge: () => els['data-source-badge'].textContent,
    alerts: () => els['alerts-list'].text(),
    tasksText: () => els['tasks-list'].text(),
    kpi: () => els['status-summary'].text(),
  };
}
const okJson = (board) => async () => ({ ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(board)) });
const http503 = async () => ({ ok: false, status: 503, json: async () => ({}) });

test('round4 behavior: live success labels Live; manual paste then Reset 503 restores snapshot as STALE, never manual-as-live', async () => {
  let impl = okJson(boardFixture([taskFixture()]));
  const d = await bootDashboard((...a) => impl(...a));
  assert.match(d.badge(), /^Live Data/);
  assert.match(d.tasksText(), /Live task/);
  // paste manual board
  d.els['board-json-input'].value = JSON.stringify(boardFixture([taskFixture({ id: 'T-200', title: 'MANUAL task' })]));
  d.els['load-board-btn'].fire('click');
  assert.match(d.badge(), /Custom Data/);
  assert.match(d.tasksText(), /MANUAL task/);
  // reset with HTTP 503: snapshot restored + STALE, manual content gone
  impl = http503;
  d.els['reset-board-btn'].fire('click');
  await d.flush();
  assert.match(d.badge(), /Live Data STALE/);
  assert.match(d.tasksText(), /Live task/);
  assert.doesNotMatch(d.tasksText(), /MANUAL task/);
});

test('round4 behavior: no live snapshot + Reset 503 shows explicit error, not STALE over manual data', async () => {
  const d = await bootDashboard(http503);
  assert.match(d.badge(), /unavailable/);
  d.els['board-json-input'].value = JSON.stringify(boardFixture([taskFixture({ id: 'T-200', title: 'MANUAL task' })]));
  d.els['load-board-btn'].fire('click');
  assert.match(d.badge(), /Custom Data/);
  d.els['reset-board-btn'].fire('click');
  await d.flush();
  assert.doesNotMatch(d.badge(), /STALE/);
  assert.match(d.badge(), /no live snapshot/);
  assert.doesNotMatch(d.tasksText(), /MANUAL task/);
});

test('round4 behavior: invalid board (invented status) rejected before commit; good data/KPI/badge kept', async () => {
  const d = await bootDashboard(okJson(boardFixture([taskFixture()])));
  assert.match(d.badge(), /^Live Data/);
  const kpiBefore = d.kpi();
  const bad = boardFixture([taskFixture({ status: 'invented_status' })]);
  d.els['board-json-input'].value = JSON.stringify(bad);
  d.els['load-board-btn'].fire('click');
  assert.match(d.els['loader-error'].textContent, /Invalid board rejected/);
  assert.match(d.badge(), /^Live Data/);
  assert.equal(d.kpi(), kpiBefore);
  assert.match(d.tasksText(), /Live task/);
});

test('round4 behavior: fetched invalid board never gets Live label', async () => {
  const d = await bootDashboard(okJson(boardFixture([taskFixture({ status: 'invented_status' })])));
  assert.doesNotMatch(d.badge(), /^Live Data \(/);
  assert.match(d.badge(), /unavailable/);
});

test('round4 behavior: auto-refresh does not overwrite unsaved textarea draft; visibility return refetches', async () => {
  let calls = 0;
  const impl = async () => { calls += 1; return { ok: true, status: 200, json: async () => boardFixture([taskFixture({ title: 'Live v' + calls })]) }; };
  const d = await bootDashboard(impl);
  assert.equal(calls, 1);
  d.els['board-json-input'].value = 'DRAFT-UNSAVED';
  d.els['board-json-input'].fire('input');
  const refresh = d.intervals.find((i) => i.ms === 60000);
  refresh.fn();
  await d.flush();
  assert.equal(calls, 2);
  assert.equal(d.els['board-json-input'].value, 'DRAFT-UNSAVED');
  assert.match(d.tasksText(), /Live v2/);
  for (const fn of d.docListeners.visibilitychange || []) fn();
  await d.flush();
  assert.equal(calls, 3);
});

test('round4 behavior: STALE by data age on tick, lease recomputed periodically', async () => {
  const soon = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  const board = boardFixture([taskFixture({ status: 'in_progress', owner: 'muse.h', leaseUntil: soon })]);
  const d = await bootDashboard(okJson(board));
  assert.match(d.badge(), /^Live Data \(/);
  assert.match(d.alerts(), /expiring in 10m/);
  d.advanceNow(11 * 60 * 1000); // lease now expired, data old
  const tick = d.intervals.find((i) => i.ms === 30000);
  tick.fn();
  assert.match(d.badge(), /STALE/);
  assert.match(d.alerts(), /lease expired — reclaim needed/);
});

test('round4 behavior: lease alerts mirror board.cjs (review waits lead, blocked alerted, no fake overlap)', async () => {
  const past = new Date(Date.now() - 60 * 1000).toISOString();
  const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const board = boardFixture([
    taskFixture({ id: 'T-1', title: 'Review task', status: 'review', owner: 'muse.h', leaseUntil: past, scope: ['team/a.md'], handoff: { summary: 's', evidence: 'e', nextStep: 'n' } }),
    taskFixture({ id: 'T-2', title: 'Blocked task', status: 'blocked', owner: 'muse.sro', leaseUntil: future, scope: ['team/b.md'] }),
    taskFixture({ id: 'T-3', title: 'Active task', status: 'in_progress', owner: 'muse.h', leaseUntil: future, scope: ['team/c.md'] }),
  ]);
  const d = await bootDashboard(okJson(board));
  const alerts = d.alerts();
  assert.match(alerts, /T-1 awaiting lead confirmation/);
  assert.doesNotMatch(alerts, /T-1[^|]*heartbeat/);
  assert.doesNotMatch(alerts, /T-1[^|]*reclaim/);
  assert.match(alerts, /Blocked task T-2/);
  assert.match(alerts, /not reclaimable/);
  assert.doesNotMatch(alerts, /Scope overlap/);
  // review lease chip is warn, not danger
  assert.doesNotMatch(d.els['tasks-list'].text(), /lease: expired/);
});

test('round4 behavior: real scope overlap between different owners still alerts; same owner does not', async () => {
  const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const clash = boardFixture([
    taskFixture({ id: 'T-1', status: 'in_progress', owner: 'muse.h', leaseUntil: future, scope: ['team/lib'] }),
    taskFixture({ id: 'T-2', status: 'claimed', owner: 'muse.sro', leaseUntil: future, scope: ['TEAM/lib/board.cjs'] }),
  ]);
  const d1 = await bootDashboard(okJson(clash));
  assert.match(d1.alerts(), /Scope overlap between active tasks T-1 and T-2/);
  const sameOwner = boardFixture([
    taskFixture({ id: 'T-1', status: 'in_progress', owner: 'muse.h', leaseUntil: future, scope: ['team/lib'] }),
    taskFixture({ id: 'T-2', status: 'claimed', owner: 'muse.h', leaseUntil: future, scope: ['team/lib/board.cjs'] }),
  ]);
  const d2 = await bootDashboard(okJson(sameOwner));
  assert.doesNotMatch(d2.alerts(), /Scope overlap/);
});

test('round4: example board includes muse.sro', () => {
  const content = fs.readFileSync(htmlPath, 'utf8');
  assert.match(content, /muse\.sro/);
});
