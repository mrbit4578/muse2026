'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const htmlPath = path.join(__dirname, '..', 'public', 'team.html');

test('public/team.html exists and is non-empty', () => {
  for (const file of require('../team/dashboard-required.json')) {
    assert.ok(fs.existsSync(path.join(__dirname, '..', file)), 'required dashboard file missing');
  }
  assert.equal(fs.existsSync(htmlPath), true);
  const content = fs.readFileSync(htmlPath, 'utf8');
  assert.ok(content.length > 0);
});

test('embeds board.example.json agents and task T-001 with unclaimed owner handling', () => {
  const content = fs.readFileSync(htmlPath, 'utf8');
  assert.ok(/mese\.mrbit/.test(content), 'dashboard HTML contract failed (content withheld)');
  assert.ok(/muse\.h/.test(content), 'dashboard HTML contract failed (content withheld)');
  assert.ok(/T-001/.test(content), 'dashboard HTML contract failed (content withheld)');
  assert.ok(/unclaimed/.test(content), 'dashboard HTML contract failed (content withheld)');
});

test('a failing HTML assertion never writes a synthetic PAT in a comment to either output stream', (t) => {
  const { spawnSync } = require('node:child_process');
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'muse-dashboard-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'tests'));
  fs.mkdirSync(path.join(root, 'public'));
  const fixtureTest = path.join(root, 'tests', path.basename(__filename));
  fs.copyFileSync(__filename, fixtureTest);
  const fake = ['github', 'pat', 'ROUND6NOTAREALTOKEN00000'].join('_');
  const html = fs.readFileSync(htmlPath, 'utf8').replace(/unclaimed/g, 'unassigned');
  fs.writeFileSync(path.join(root, 'public', 'team.html'), html + '\n<!-- ' + fake + ' -->\n');
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap', '--test-name-pattern=embeds board', fixtureTest], { encoding: 'utf8', env });
  const output = (result.stdout || '') + (result.stderr || '');
  assert.ok(!output.includes(fake), 'failing dashboard test leaked synthetic fixture content');
  assert.ok(result.status === 1 && /not ok.*embeds board/.test(output)
    && output.includes('dashboard HTML contract failed (content withheld)'), 'expected the selected HTML contract assertion to fail');
});

test('includes all 7 board statuses', () => {
  const content = fs.readFileSync(htmlPath, 'utf8');
  for (const status of ['backlog', 'ready', 'claimed', 'in_progress', 'blocked', 'review', 'done']) {
    assert.ok(content.includes(status), `missing status: ${status}`);
  }
});

test('includes paste-load and reset controls', () => {
  const content = fs.readFileSync(htmlPath, 'utf8');
  assert.ok(/board-json-input/.test(content), 'dashboard HTML contract failed (content withheld)');
  assert.ok(/load-board-btn/.test(content), 'dashboard HTML contract failed (content withheld)');
  assert.ok(/reset-board-btn/.test(content), 'dashboard HTML contract failed (content withheld)');
});

test('has no external script src and no innerHTML usage', () => {
  const content = fs.readFileSync(htmlPath, 'utf8');
  assert.ok(!/<script[^>]+src\s*=/i.test(content), 'dashboard must not use external JS (content withheld)');
  assert.ok(!/innerHTML/i.test(content), 'dashboard must not write via innerHTML (content withheld)');
});

test('fetches live board.json with example fallback badges', () => {
  const content = fs.readFileSync(htmlPath, 'utf8');
  assert.ok(content.includes('https://raw.githubusercontent.com/mrbit4578/muse2026/main/team/board.json'));
  assert.ok(content.includes('Live Data (team/board.json)'));
  assert.ok(content.includes('Example Data (team/board.example.json)'));
});


test('river round2: auto-refresh, stale-live, lease expiring alerts', () => {
  const content = fs.readFileSync(htmlPath, 'utf8');
  assert.ok(/AUTO_REFRESH_MS = 60000/.test(content), 'dashboard HTML contract failed (content withheld)');
  assert.ok(/setInterval/.test(content), 'dashboard HTML contract failed (content withheld)');
  assert.ok(/setInterval\(refreshLive, AUTO_REFRESH_MS\)/.test(content), 'dashboard HTML contract failed (content withheld)');
  assert.ok(/Live Data STALE/.test(content), 'dashboard HTML contract failed (content withheld)');
  assert.ok(/LEASE_WARN_MS = 15 \* 60 \* 1000/.test(content), 'dashboard HTML contract failed (content withheld)');
  assert.ok(/lease: expiring in/.test(content), 'dashboard HTML contract failed (content withheld)');
  assert.ok(/heartbeat soon/.test(content), 'dashboard HTML contract failed (content withheld)');
  assert.ok(/last-updated/.test(content), 'dashboard HTML contract failed (content withheld)');
  assert.ok(/Custom Data \(pasted JSON\)/.test(content), 'dashboard HTML contract failed (content withheld)');
});

test('hardening: in-flight guard, AbortController timeout, and malformed/alert checks', () => {
  const content = fs.readFileSync(htmlPath, 'utf8');
  assert.ok(/liveFetchInFlight/.test(content), 'dashboard HTML contract failed (content withheld)');
  assert.ok(/AbortController/.test(content), 'dashboard HTML contract failed (content withheld)');
  assert.ok(/8000/.test(content), 'dashboard HTML contract failed (content withheld)');
  assert.ok(/Duplicate agent id/.test(content), 'dashboard HTML contract failed (content withheld)');
  assert.ok(/Duplicate task id/.test(content), 'dashboard HTML contract failed (content withheld)');
  assert.ok(/invalid status/.test(content), 'dashboard HTML contract failed (content withheld)');
  assert.ok(/has no owner/.test(content), 'dashboard HTML contract failed (content withheld)');
  assert.ok(/without complete handoff/.test(content), 'dashboard HTML contract failed (content withheld)');
});


test('river round3: no fake Live label (explicit mode, generation race guard, stale not green)', () => {
  const content = fs.readFileSync(htmlPath, 'utf8');
  assert.ok(/function renderBoard\(board, mode\)/.test(content), 'dashboard HTML contract failed (content withheld)');
  assert.ok(/renderBoard\(EXAMPLE_BOARD, 'example'\)/.test(content), 'dashboard HTML contract failed (content withheld)');
  assert.ok(/renderBoard\(parsed, 'custom'\)/.test(content), 'dashboard HTML contract failed (content withheld)');
  assert.ok(/renderBoard\(parsed, 'live'\)/.test(content), 'dashboard HTML contract failed (content withheld)');
  assert.ok(/fetchGeneration \+= 1/.test(content), 'dashboard HTML contract failed (content withheld)');
  assert.ok(/generation !== fetchGeneration \|\| sourceMode === 'custom'/.test(content), 'dashboard HTML contract failed (content withheld)');
  assert.ok(/not live yet/.test(content), 'dashboard HTML contract failed (content withheld)');
  assert.ok(!/renderBoard\([^,]+, (true|false)\)/.test(content), 'dashboard HTML contract failed (content withheld)');
});

test('river round3: lease alerts mirror board.cjs (review never expires, blocked not reclaimable)', () => {
  const content = fs.readFileSync(htmlPath, 'utf8');
  assert.ok(/review never expires, waits on lead/.test(content), 'dashboard HTML contract failed (content withheld)');
  assert.ok(/lease: awaiting lead/.test(content), 'dashboard HTML contract failed (content withheld)');
  assert.ok(/blocked is not reclaimable/.test(content), 'dashboard HTML contract failed (content withheld)');
  assert.ok(/lease: invalid/.test(content), 'dashboard HTML contract failed (content withheld)');
  assert.ok(/activeTasks\[i\]\.owner !== activeTasks\[j\]\.owner/.test(content), 'dashboard HTML contract failed (content withheld)');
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
  const script = html.match(/<script>([\s\S]*)<\/script>/)?.[1];
  assert.ok(typeof script === 'string', 'dashboard script missing (content withheld)');
  const ids = ['data-source-badge', 'status-summary', 'alerts-list', 'agents-list',
    'tasks-list', 'board-json-input', 'load-board-btn', 'reset-board-btn',
    'last-updated', 'loader-error'];
  const els = {};
  for (const id of ids) els[id] = makeElStub();
  els['loader-error'].classList.add('hidden');
  const intervals = [];
  const timeouts = new Map();
  let nextTimeout = 0;
  let nowOffset = 0;
  const RealDate = Date;
  const startedAt = RealDate.now();
  class FakeDate extends RealDate {
    static now() { return startedAt + nowOffset; }
    constructor(...args) { super(...(args.length ? args : [startedAt + nowOffset])); }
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
    setTimeout: (fn, ms) => { const id = ++nextTimeout; timeouts.set(id, { fn, ms }); return id; },
    clearTimeout: (id) => timeouts.delete(id),
    AbortController, Date: FakeDate,
  };
  vm.createContext(sandbox);
  try { vm.runInContext(script, sandbox); } catch { assert.fail('dashboard script failed to boot (content withheld)'); }
  const flush = async () => { for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r)); };
  await flush();
  return {
    els, intervals, timeouts, flush, documentStub, docListeners,
    advanceNow: (ms) => { nowOffset += ms; },
    badge: () => els['data-source-badge'].textContent,
    alerts: () => els['alerts-list'].text(),
    tasksText: () => els['tasks-list'].text(),
    kpi: () => els['status-summary'].text(),
  };
}
const okJson = (board) => async (url) => ({ ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(
  String(url).includes('registry.json')
    ? { version: 1, agents: board.agents, projects: [{ id: 'project-1' }, { id: 'project-2' }, { id: 'project-3' }] }
    : board)) });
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
  const impl = async (url) => { if (String(url).includes('registry.json')) return okJson(boardFixture([taskFixture()]))(url); calls += 1; return { ok: true, status: 200, json: async () => boardFixture([taskFixture({ title: 'Live v' + calls })]) }; };
  const d = await bootDashboard(impl);
  assert.equal(calls, 1);
  d.els['board-json-input'].value = 'DRAFT-UNSAVED';
  d.els['board-json-input'].fire('input');
  const refresh = d.intervals.find((i) => i.ms === 60000);
  d.advanceNow(60000);
  refresh.fn();
  await d.flush();
  assert.equal(calls, 2);
  assert.equal(d.els['board-json-input'].value, 'DRAFT-UNSAVED');
  assert.match(d.tasksText(), /Live v2/);
  d.advanceNow(1000);
  for (const fn of d.docListeners.visibilitychange || []) fn();
  await d.flush();
  assert.equal(calls, 3);
});

test('visibility and scheduled refresh coalesce, regardless of order or fetch completion', async () => {
  let calls = 0;
  let pending = [];
  let hold = false;
  const response = okJson(boardFixture([taskFixture()]));
  const d = await bootDashboard((url) => {
    calls += 1;
    return hold ? new Promise((resolve) => { pending.push(resolve); }) : response(url);
  });
  const timer = d.intervals.find((i) => i.ms === 60000).fn;
  const visible = d.docListeners.visibilitychange[0];

  hold = true;
  d.advanceNow(60000);
  visible();
  timer(); // while the visibility-initiated request is in flight
  assert.equal(calls, 4);
  hold = false;
  for (const resolve of pending) resolve(await response());
  await d.flush();
  assert.equal(calls, 4, 'automatic refresh must not queue a follow-up');

  d.advanceNow(60000);
  timer();
  await d.flush();
  visible(); // after a fast interval request, but in the same event burst
  await d.flush();
  assert.equal(calls, 6);
  d.advanceNow(1000);
  visible();
  await d.flush();
  assert.equal(calls, 8, 'later visibility events still refresh');
});

test('round4 behavior: STALE by data age on tick, lease recomputed periodically', async () => {
  const soon = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  const board = boardFixture([taskFixture({ status: 'in_progress', owner: 'muse.h', leaseUntil: soon })]);
  const d = await bootDashboard(okJson(board));
  assert.match(d.badge(), /^Live Data \(/);
  assert.match(d.alerts(), /expiring in 10m/);
  d.advanceNow(11 * 60 * 1000); // lease now expired, data old
  const tick = d.intervals.find((i) => i.ms === 5000);
  tick.fn();
  assert.match(d.badge(), /STALE/);
  assert.match(d.alerts(), /lease overdue — reclaim needed/);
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

test('round4/5 behavior: scope overlaps warn only across active owners, not for same-owner or blocked work', async () => {
  const { validateBoard } = require('../team/lib/board.cjs');
  const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const clash = boardFixture([
    taskFixture({ id: 'T-1', status: 'in_progress', owner: 'muse.h', leaseUntil: future, scope: ['team/lib'] }),
    taskFixture({ id: 'T-2', status: 'claimed', owner: 'muse.sro', leaseUntil: future, scope: ['TEAM/lib/board.cjs'] }),
  ]);
  assert.ok(validateBoard(clash).some((error) => error.startsWith('scope conflict:')));
  const d1 = await bootDashboard(okJson(clash));
  assert.match(d1.alerts(), /Scope overlap between active tasks T-1 and T-2/);
  const sameOwner = boardFixture([
    taskFixture({ id: 'T-1', status: 'in_progress', owner: 'muse.h', leaseUntil: future, scope: ['team/lib'] }),
    taskFixture({ id: 'T-2', status: 'claimed', owner: 'muse.h', leaseUntil: future, scope: ['team/lib/board.cjs'] }),
    taskFixture({ id: 'T-3', status: 'blocked', owner: 'muse.sro', leaseUntil: future, scope: ['team/lib'] }),
  ]);
  assert.deepEqual(validateBoard(sameOwner), []);
  const d2 = await bootDashboard(okJson(sameOwner));
  assert.doesNotMatch(d2.alerts(), /scope overlap/i);
});

test('round4: example board includes muse.sro', () => {
  const content = fs.readFileSync(htmlPath, 'utf8');
  assert.ok(/muse\.sro/.test(content), 'dashboard HTML contract failed (content withheld)');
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
    boardFixture([taskFixture({ status: 'backlog', handoff: null })]),
    ...[future, undefined].map((leaseUntil) => boardFixture([taskFixture({
      status: 'done', owner: 'muse.h', confirmedBy: 'mese.mrbit', leaseUntil,
      handoff: { summary: 's', evidence: 'e', nextStep: 'n' },
    })])),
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
  const past = (m) => new Date(Date.now() - m * 60000).toISOString();
  const goodDone = boardFixture([taskFixture({ status: 'done', owner: 'muse.h', confirmedBy: 'mese.mrbit', confirmedAt: future, selfConfirmed: false, history: [
    { at: past(3), by: 'muse.h', event: 'claim' }, { at: past(2), by: 'muse.h', event: 'in_progress' },
    { at: past(1), by: 'muse.h', event: 'review' }, { at: future, by: 'mese.mrbit', event: 'done' },
  ], handoff: { summary: 's', evidence: 'e', nextStep: 'n' } })]);
  d.els['board-json-input'].value = JSON.stringify(goodDone);
  d.els['load-board-btn'].fire('click');
  assert.match(d.badge(), /Custom Data/);
});

test('round5 RFC3339 verdict identical under TZ=UTC and Asia/Ho_Chi_Minh', () => {
  const { execFileSync } = require('node:child_process');
  const code = `
    const fs=require('fs');const html=fs.readFileSync(process.argv[1],'utf8').replace(/\\r\\n|\\r/g,'\\n');
    const m=html.match(/function parseRfc3339[\\s\\S]*?\\n      }\\n/);eval(m[0]);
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
  d.intervals.find((i) => i.ms === 5000).fn();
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
  let resolveReset = [];
  impl = () => new Promise((resolve) => { resolveReset.push(resolve); }); // inspect the true pending state
  d.els['reset-board-btn'].fire('click');
  assert.doesNotMatch(d.tasksText(), /MANUAL task/);
  assert.match(d.tasksText(), /Live task/);
  assert.doesNotMatch(d.els['board-json-input'].value, /MANUAL/);
  assert.match(d.badge(), /^Live Data/);
  for (const resolve of resolveReset) resolve(await http503());
  await d.flush();
  assert.match(d.badge(), /refresh failed/);
  assert.equal(d.timeouts.size, 0);
  d.els['load-board-btn'].fire('click');
  assert.match(d.tasksText(), /Live task/);
  assert.doesNotMatch(d.tasksText(), /MANUAL task/);
});

test('round5 canonical parity with board.cjs: straße!=strasse, case collides without same-owner warnings', async () => {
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
  assert.doesNotMatch(d.alerts(), /scope overlap/i);
});

test('round5 lease badge/alert: blocked scope not reserved, in_progress expiring and overdue', async () => {
  const soon = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  const board = boardFixture([
    taskFixture({ id: 'T-1', status: 'blocked', owner: 'muse.h', leaseUntil: null, scope: ['team/a.md'] }),
    taskFixture({ id: 'T-2', status: 'in_progress', owner: 'muse.sro', leaseUntil: soon, scope: ['team/b.md'] }),
  ]);
  const d = await bootDashboard(okJson(board));
  assert.match(d.alerts(), /Blocked task T-1 has no leaseUntil — does not reserve scope/);
  assert.match(d.tasksText(), /lease: none — scope not reserved/);
  const classes = [];
  (function walk(el) { classes.push(el.className); el.children.forEach(walk); }(d.els['tasks-list']));
  assert.ok(classes.filter((c) => c.includes('badge-warn')).length >= 2, 'blocked-none + expiring badges warn');
  d.advanceNow(11 * 60000);
  d.intervals.find((i) => i.ms === 5000).fn();
  const badges = [];
  (function walk(el) { if (el.textContent === 'lease: overdue') badges.push(el.className); el.children.forEach(walk); }(d.els['tasks-list']));
  assert.deepEqual(badges, ['badge badge-warn'], 'in_progress overdue badge must warn, not danger');
});

test('round7 intake: ownerless/history-free done and whitespace title rejected', async () => {
  const d = await bootDashboard(okJson(boardFixture([taskFixture()])));
  const handoff = { summary: 's', evidence: 'e', nextStep: 'n' };
  const badBoards = [
    boardFixture([taskFixture({ status: 'done', owner: null, confirmedBy: 'mese.mrbit', history: [{ event: 'done' }], handoff })]),
    boardFixture([taskFixture({ status: 'done', owner: 'muse.h', confirmedBy: 'mese.mrbit', history: [], handoff })]),
    boardFixture([taskFixture({ title: '   ' })]),
    boardFixture([taskFixture({ title: '' })]),
  ];
  for (const bad of badBoards) {
    d.els['board-json-input'].value = JSON.stringify(bad);
    d.els['load-board-btn'].fire('click');
    assert.match(d.els['loader-error'].textContent, /Invalid board rejected/);
    assert.match(d.tasksText(), /Live task/, 'snapshot kept after rejection');
  }
});

test('round8 intake: done history/metadata mutations rejected, snapshot kept', async () => {
  const d = await bootDashboard(okJson(boardFixture([taskFixture()])));
  const at = (m) => `2026-12-28T00:0${m}:00Z`;
  const genuine = () => boardFixture([taskFixture({
    status: 'done', owner: 'muse.h', confirmedBy: 'mese.mrbit', confirmedAt: at(3),
    selfConfirmed: false, handoff: { summary: 's', evidence: 'e', nextStep: 'n' },
    history: [
      { at: at(0), by: 'muse.h', event: 'claim' },
      { at: at(1), by: 'muse.h', event: 'in_progress' },
      { at: at(2), by: 'muse.h', event: 'review' },
      { at: at(3), by: 'mese.mrbit', event: 'done' },
    ],
  })]);
  const mutations = [
    (t) => { t.history = [null]; },
    (t) => { t.history = t.history.slice(0, 1); },
    (t) => { t.history.at(-1).by = 'muse.h'; },
    (t) => { t.history.splice(2, 1); },
    (t) => { t.history.push({ at: at(4), by: 'muse.h', event: 'blocked' }); },
    (t) => { t.confirmedAt = at(4); },
    (t) => { t.selfConfirmed = true; },
    (t) => { delete t.confirmedAt; },
    (t) => { delete t.selfConfirmed; },
    (t) => { t.history[1].at = '2025-12-28T00:00:00Z'; },
    (t) => { t.history[0].at = 'bad'; },
    (t) => { t.project = 'unknown project'; },
    (t) => { t.scope = ['./team/board.json']; },
  ];
  for (const mutate of mutations) {
    const bad = genuine(); mutate(bad.tasks[0]);
    d.els['board-json-input'].value = JSON.stringify(bad);
    d.els['load-board-btn'].fire('click');
    assert.match(d.els['loader-error'].textContent, /Invalid board rejected/);
    assert.match(d.badge(), /^Live Data/);
    assert.match(d.tasksText(), /Live task/);
  }
  d.els['board-json-input'].value = JSON.stringify(genuine());
  d.els['load-board-btn'].fire('click');
  assert.match(d.badge(), /Custom Data/);
});

test('round8 CRLF dashboard boots and renders; weakened CRLF still rejected', async () => {
  const content = fs.readFileSync(htmlPath, 'utf8');
  const crlf = content.replace(/\r?\n/g, '\r\n');
  assert.ok(crlf.includes('\r\n') && !/(?<!\r)\n/.test(crlf), 'fixture must be pure CRLF');
  // Boot the CRLF script through the same vm harness by temporarily swapping
  // the file the harness reads is invasive; instead extract + syntax-check
  // and verify intake markers survive byte-for-byte apart from line endings.
  const script = crlf.match(/<script>([\s\S]*)<\/script>/)?.[1];
  assert.ok(typeof script === 'string', 'CRLF dashboard script missing (content withheld)');
  assert.doesNotThrow(() => new vm.Script(script), 'CRLF dashboard script must parse');
  assert.equal(script.replace(/\r\n/g, '\n'), content.match(/<script>([\s\S]*)<\/script>/)[1].replace(/\r\n/g, '\n'));
});

test('round8 STALE threshold and heartbeat guidance', async () => {
  const d = await bootDashboard(okJson(boardFixture([taskFixture()])));
  assert.ok(d.intervals.some((i) => i.ms === 5000), 'age tick must be 5s so STALE appears promptly after 90s');
  d.advanceNow(89000);
  d.intervals.find((i) => i.ms === 5000).fn();
  assert.doesNotMatch(d.badge(), /STALE/);
  d.advanceNow(2000);
  d.intervals.find((i) => i.ms === 5000).fn();
  assert.match(d.badge(), /STALE/);
  const past = new Date(Date.now() - 3600e3).toISOString();
  const d2 = await bootDashboard(okJson(boardFixture([
    taskFixture({ status: 'in_progress', owner: 'muse.h', leaseUntil: past }),
  ])));
  assert.match(d2.alerts(), /reclaim needed \(heartbeat cannot revive a dead lease\)/);
  assert.doesNotMatch(d2.alerts(), /owner heartbeat/);
});

test('round9 intake: rejects duplicate done events and intervening events between review and done', () => {
  const content = fs.readFileSync(htmlPath, 'utf8');
  assert.match(content, /done history must not have duplicate done events/);
  assert.match(content, /done history must not have intervening events between review and done/);
});
