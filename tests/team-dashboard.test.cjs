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

test('round4/5 behavior: live success labels Live; manual paste then Reset 503 restores fresh snapshot (not STALE), never manual-as-live', async () => {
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
  assert.doesNotMatch(d.badge(), /STALE/); // fresh snapshot: fetch error != data-age stale
  assert.match(d.badge(), /refresh failed/);
  assert.match(d.tasksText(), /Live task/);
  assert.doesNotMatch(d.tasksText(), /MANUAL task/);
  assert.doesNotMatch(d.els['board-json-input'].value, /MANUAL/);
  d.els['load-board-btn'].fire('click'); // one click must not resurrect MANUAL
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

test('round4/5 behavior: real scope overlap between different owners alerts danger; same owner warns', async () => {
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
  assert.match(d2.alerts(), /Same-owner scope overlap/);
});

test('round4: example board includes muse.sro', () => {
  const content = fs.readFileSync(htmlPath, 'utf8');
  assert.match(content, /muse\.sro/);
});

// --- River round5 behavior tests.
test('round5 intake: done w/o lead, history string, duplicate canonical scope, bad types rejected; snapshot kept', async () => {
  const d = await bootDashboard(okJson(boardFixture([taskFixture()])));
  assert.match(d.badge(), /^Live Data/);
  const future = new Date(Date.now() + 3600e3).toISOString();
  const badBoards = [
    boardFixture([taskFixture({ status: 'done', owner: 'muse.h', handoff: { summary: 's', evidence: 'e', nextStep: 'n' } })]),
    boardFixture([taskFixture({ status: 'done', owner: 'muse.h', confirmedBy: 'muse.h', handoff: { summary: 's', evidence: 'e', nextStep: 'n' } })]),
    boardFixture([taskFixture({ history: 'oops' })]),
    boardFixture([taskFixture({ scope: ['TEAM/lib', 'team/lib'] })]),
    boardFixture([taskFixture({ acceptance: [9] })]),
    boardFixture([taskFixture({ status: 'review', owner: 'muse.h', leaseUntil: future, handoff: { summary: 42, evidence: 'e', nextStep: 'n' } })]),
    boardFixture([taskFixture({ status: 'in_progress', owner: 'muse.h', leaseUntil: '2026-12-28T20:00:00' })]),
    boardFixture([taskFixture({ status: 'in_progress', owner: 'muse.h', leaseUntil: '2026-12-28' })]),
    boardFixture([taskFixture({ claimedAt: [] })]),
    boardFixture([taskFixture({ selfConfirmed: 'false' })]),
  ];
  for (const bad of badBoards) {
    d.els['board-json-input'].value = JSON.stringify(bad);
    d.els['load-board-btn'].fire('click');
    assert.match(d.els['loader-error'].textContent, /Invalid board rejected/);
    assert.match(d.badge(), /^Live Data/);
    assert.match(d.tasksText(), /Live task/);
  }
  // valid done by lead commits
  const goodDone = boardFixture([taskFixture({ status: 'done', owner: 'muse.h', confirmedBy: 'mese.mrbit', confirmedAt: future, selfConfirmed: false, handoff: { summary: 's', evidence: 'e', nextStep: 'n' } })]);
  d.els['board-json-input'].value = JSON.stringify(goodDone);
  d.els['load-board-btn'].fire('click');
  assert.match(d.badge(), /Custom Data/);
});

test('round5 RFC3339 verdict identical under TZ=UTC and Asia/Ho_Chi_Minh', () => {
  const { execFileSync } = require('node:child_process');
  const code = `
    const fs=require('fs');const html=fs.readFileSync(process.argv[1],'utf8');
    const m=html.match(/const RFC3339_RE[\\s\\S]*?\\n      }\\n/);eval(m[0]);
    const vals=['2026-12-28T20:00:00','2026-12-28','2026-12-28T20:00:00Z','2026-12-28T20:00:00+07:00','2026-02-30T00:00:00Z'];
    console.log(vals.map(v=>Number.isFinite(parseRfc3339(v))).join(','));`;
  for (const tz of ['UTC', 'Asia/Ho_Chi_Minh']) {
    const out = execFileSync(process.execPath, ['-e', code, htmlPath], { env: { ...process.env, TZ: tz }, encoding: 'utf8' }).trim();
    assert.equal(out, 'false,false,true,true,false', tz);
  }
});

test('round5 STALE by age only: fetch error at 1s not STALE, tick after 90s STALE; suspension return shows real age', async () => {
  let impl = okJson(boardFixture([taskFixture()]));
  const d = await bootDashboard((...a) => impl(...a));
  d.advanceNow(1000);
  impl = http503;
  d.intervals.find((i) => i.ms === 60000).fn();
  await d.flush();
  assert.doesNotMatch(d.badge(), /STALE/);
  assert.match(d.badge(), /refresh failed/);
  d.advanceNow(100000);
  d.intervals.find((i) => i.ms === 30000).fn();
  assert.match(d.badge(), /STALE/);
  // timer suspension: hidden 10min, visibility return with fetch pending
  const d2 = await bootDashboard(okJson(boardFixture([taskFixture()])));
  d2.advanceNow(10 * 60 * 1000);
  for (const fn of d2.docListeners.visibilitychange || []) fn();
  assert.match(d2.badge(), /STALE/);
  assert.match(d2.els['last-updated'].textContent, /age 6\d\ds/);
});

test('round5 Reset transient + textarea sync: manual gone immediately, 503 keeps snapshot, Load cannot resurrect MANUAL', async () => {
  let impl = okJson(boardFixture([taskFixture()]));
  const d = await bootDashboard((...a) => impl(...a));
  d.els['board-json-input'].value = JSON.stringify(boardFixture([taskFixture({ id: 'T-200', title: 'MANUAL task' })]));
  d.els['load-board-btn'].fire('click');
  assert.match(d.tasksText(), /MANUAL task/);
  impl = () => new Promise(() => {}); // pending fetch: transient state
  d.els['reset-board-btn'].fire('click');
  assert.doesNotMatch(d.tasksText(), /MANUAL task/);
  assert.match(d.tasksText(), /Live task/);
  assert.doesNotMatch(d.els['board-json-input'].value, /MANUAL/);
  assert.match(d.badge(), /^Live Data/);
});

test('round5 canonical parity with board.cjs: straße!=strasse, case collides, same-owner overlap warns', async () => {
  const core = require('../team/lib/board.cjs');
  const future = new Date(Date.now() + 3600e3).toISOString();
  const pairs = [
    [['docs/straße.md'], ['docs/strasse.md'], false],
    [['TEAM/lib'], ['team/lib/board.cjs'], true],
    [['team//lib/'], ['team/lib'], true],
    [['team/./lib'], ['team/lib'], true],
  ];
  for (const [a, b, expected] of pairs) assert.equal(core.scopeOverlap(a, b), expected, a + ' vs ' + b);
  const board = boardFixture([
    taskFixture({ id: 'T-1', status: 'in_progress', owner: 'muse.h', leaseUntil: future, scope: ['docs/straße.md'] }),
    taskFixture({ id: 'T-2', status: 'in_progress', owner: 'muse.sro', leaseUntil: future, scope: ['docs/strasse.md'] }),
    taskFixture({ id: 'T-3', status: 'claimed', owner: 'muse.h', leaseUntil: future, scope: ['docs/straße.md'] }),
  ]);
  const d = await bootDashboard(okJson(board));
  assert.doesNotMatch(d.alerts(), /Scope overlap between active tasks T-1 and T-2/);
  assert.match(d.alerts(), /Same-owner scope overlap between tasks T-1 and T-3/);
});

test('round5 lease badge/alert: blocked leaseUntil null scope reserved, in_progress expiring warn', async () => {
  const soon = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  const board = boardFixture([
    taskFixture({ id: 'T-1', status: 'blocked', owner: 'muse.h', leaseUntil: null, scope: ['team/a.md'] }),
    taskFixture({ id: 'T-2', status: 'in_progress', owner: 'muse.sro', leaseUntil: soon, scope: ['team/b.md'] }),
  ]);
  const d = await bootDashboard(okJson(board));
  assert.match(d.alerts(), /Blocked task T-1 has no leaseUntil — scope stays reserved/);
  assert.match(d.tasksText(), /lease: none — scope reserved/);
  const classes = [];
  (function walk(el) { classes.push(el.className); el.children.forEach(walk); }(d.els['tasks-list']));
  assert.ok(classes.filter((c) => c.includes('badge-warn')).length >= 2, 'blocked-none + expiring badges warn');
});
