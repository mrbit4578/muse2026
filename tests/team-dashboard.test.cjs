'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync, spawnSync } = require('node:child_process');
const { buildDashboardBundleString } = require('../team/codegen/build-dashboard.cjs');
const contract = require('../team/contract/index.cjs');

const root = path.resolve(__dirname, '..');
const htmlPath = path.join(root, 'public', 'team.html');
const distHtmlPath = path.join(root, 'dist', 'team.html');

test('deterministic dashboard bundle matches public/team.html and dist/team.html byte-for-byte with LF endings', () => {
  const rebuilt = buildDashboardBundleString(root);
  const rebuilt2 = buildDashboardBundleString(root);
  assert.equal(rebuilt, rebuilt2, 'bundle builder must be deterministic');
  assert.equal(rebuilt.includes('\r'), false, 'bundle must use deterministic LF endings');

  const expectedBuf = Buffer.from(rebuilt, 'utf8');
  assert.equal(Buffer.compare(fs.readFileSync(htmlPath), expectedBuf), 0, 'public/team.html drifted from shared contract bundle');
  assert.equal(Buffer.compare(fs.readFileSync(distHtmlPath), expectedBuf), 0, 'dist/team.html drifted from public/team.html');
});

test('dashboard bundle has no external script src, no unsafe HTML sink, and includes required statuses/controls', () => {
  const content = fs.readFileSync(htmlPath, 'utf8');
  assert.ok(!/<script[^>]+src\s*=/i.test(content), 'dashboard must not use external JS (content withheld)');
  const sinkRe = new RegExp('inner' + 'HTML', 'i');
  assert.ok(!sinkRe.test(content), 'dashboard must not use unsafe HTML sink (content withheld)');
  for (const marker of ['mese.mrbit', 'muse.h', 'muse.sro', 'T-001', 'unclaimed', 'board-json-input', 'load-board-btn', 'reset-board-btn']) {
    assert.ok(content.includes(marker), 'dashboard HTML contract failed (content withheld)');
  }
  for (const status of contract.DASHBOARD_STATUS_ORDER) {
    assert.ok(content.includes(status), 'dashboard missing status');
  }
});

test('a failing HTML assertion never writes a synthetic PAT in a comment to stdout or stderr', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-dash-noleak-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const fake = ['github', 'pat', 'ROUND10NOTAREALTOKEN0000'].join('_');
  const html = fs.readFileSync(htmlPath, 'utf8').replace(/unclaimed/g, 'unassigned');
  const tamperedPath = path.join(tmp, 'team.html');
  fs.writeFileSync(tamperedPath, html + '\n<!-- ' + fake + ' -->\n');

  const probe = `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const c = fs.readFileSync(process.argv[1], 'utf8');
    assert.ok(/unclaimed/.test(c), 'dashboard HTML contract failed (content withheld)');
  `;
  const res = spawnSync(process.execPath, ['-e', probe, tamperedPath], { encoding: 'utf8' });
  const combined = (res.stdout || '') + (res.stderr || '');
  assert.notEqual(res.status, 0);
  assert.equal(combined.includes(fake), false, 'failing assertion leaked synthetic PAT');
  assert.ok(combined.includes('dashboard HTML contract failed (content withheld)'));
});

function makeElStub() {
  return {
    children: [],
    className: '',
    textContent: '',
    value: '',
    classList: {
      _s: new Set(),
      add(c) { this._s.add(c); },
      remove(c) { this._s.delete(c); },
      contains(c) { return this._s.has(c); },
    },
    _listeners: {},
    appendChild(c) { this.children.push(c); return c; },
    removeChild(c) { this.children = this.children.filter((x) => x !== c); return c; },
    addEventListener(ev, fn) { (this._listeners[ev] = this._listeners[ev] || []).push(fn); },
    fire(ev) { for (const fn of this._listeners[ev] || []) fn(); },
    get firstChild() { return this.children[0] || null; },
    text() { return [this.textContent, ...this.children.map((c) => c.text())].filter(Boolean).join(' | '); },
  };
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

function registryFixture(agents) {
  return {
    version: 1,
    teamLead: 'mese.mrbit',
    agents: agents || [
      { id: 'mese.mrbit', role: 'team_lead' },
      { id: 'muse.h', role: 'member' },
      { id: 'muse.sro', role: 'member' },
    ],
    projects: [
      { id: 'project-1', name: 'Project 1' },
      { id: 'project-2', name: 'Project 2' },
      { id: 'project-3', name: 'Project 3' },
    ],
    rules: {
      leaseMinutes: 120,
      noClaimNoWork: true,
      productionNeedsOwnerApproval: true,
      secretsInRepo: false,
    },
  };
}

function taskFixture(over) {
  return Object.assign(
    {
      id: 'T-100',
      title: 'Live task',
      status: 'ready',
      owner: null,
      leaseUntil: null,
      project: 'project-1',
      scope: ['team/board.json'],
      acceptance: [],
      history: [],
    },
    over || {},
  );
}

async function bootDashboard(fetchImpl, customHtml) {
  const html = customHtml || fs.readFileSync(htmlPath, 'utf8');
  const script = html.match(/<script>([\s\S]*)<\/script>/)?.[1];
  assert.ok(typeof script === 'string', 'dashboard script missing (content withheld)');
  const ids = [
    'data-source-badge',
    'status-summary',
    'alerts-list',
    'agents-list',
    'tasks-list',
    'board-json-input',
    'load-board-btn',
    'reset-board-btn',
    'last-updated',
    'loader-error',
  ];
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
    AbortController,
    Date: FakeDate,
  };
  vm.createContext(sandbox);
  vm.runInContext(script, sandbox);
  const flush = async () => { for (let i = 0; i < 6; i += 1) await new Promise((r) => setImmediate(r)); };
  await flush();
  return {
    els,
    intervals,
    timeouts,
    flush,
    documentStub,
    docListeners,
    advanceNow: (ms) => { nowOffset += ms; },
    badge: () => els['data-source-badge'].textContent,
    alerts: () => els['alerts-list'].text(),
    tasksText: () => els['tasks-list'].text(),
    kpi: () => els['status-summary'].text(),
  };
}

const okJson = (board, reg) => async (url) => {
  const payload = String(url).includes('registry.json') ? (reg || registryFixture(board.agents)) : board;
  const raw = JSON.stringify(payload);
  return {
    ok: true,
    status: 200,
    text: async () => raw,
    json: async () => JSON.parse(raw),
  };
};
const http503 = async () => ({ ok: false, status: 503, text: async () => '{}', json: async () => ({}) });

test('behavior: live success labels Live; manual paste then Reset 503 restores fresh snapshot, never manual-as-live', async () => {
  let impl = okJson(boardFixture([taskFixture()]));
  const d = await bootDashboard((...a) => impl(...a));
  assert.match(d.badge(), /^Live Data/);
  assert.match(d.tasksText(), /Live task/);

  d.els['board-json-input'].value = JSON.stringify(boardFixture([taskFixture({ id: 'T-200', title: 'MANUAL task' })]));
  d.els['load-board-btn'].fire('click');
  assert.match(d.badge(), /Custom Data/);
  assert.match(d.tasksText(), /MANUAL task/);

  impl = http503;
  d.els['reset-board-btn'].fire('click');
  await d.flush();
  assert.doesNotMatch(d.badge(), /STALE/);
  assert.match(d.badge(), /refresh failed/);
  assert.match(d.tasksText(), /Live task/);
  assert.doesNotMatch(d.tasksText(), /MANUAL task/);
  assert.doesNotMatch(d.els['board-json-input'].value, /MANUAL/);
  d.els['load-board-btn'].fire('click');
  assert.doesNotMatch(d.tasksText(), /MANUAL task/);
});

test('behavior: strict-JSON, closed-contract, replay, and canary-secret rejections preserve snapshot and never leak canaries', async () => {
  const d = await bootDashboard(okJson(boardFixture([taskFixture()])));
  assert.match(d.badge(), /^Live Data/);
  const kpiBefore = d.kpi();
  const canaryCore = 'DASHCANARY994411';
  const canaryFull = ['CANARY', 'SECRET', canaryCore].join('_');

  const rawRejections = [
    // Duplicate key in pasted JSON
    '{"version":1,"version":1,"agents":[{"id":"mese.mrbit","role":"team_lead"}],"tasks":[]}',
    // Trailing garbage
    JSON.stringify(boardFixture([taskFixture()])) + ' trailing',
    // NaN token
    '{"version":NaN,"agents":[],"tasks":[]}',
    // Lone surrogate escape
    '{"version":1,"agents":[{"id":"mese.mrbit","role":"team_lead"}],"tasks":[{"id":"T1","title":"\\uD800","status":"ready","owner":null,"leaseUntil":null,"scope":["team/a.md"]}]}',
    // Unknown field on closed task
    JSON.stringify(boardFixture([taskFixture({ undeclaredField: 123 })])),
    // Non-canonical scope
    JSON.stringify(boardFixture([taskFixture({ scope: ['./team/board.json'] })])),
    // Forged done skipping in_progress
    JSON.stringify(boardFixture([taskFixture({
      status: 'done',
      owner: 'muse.h',
      confirmedBy: 'mese.mrbit',
      confirmedAt: '2026-12-28T00:10:00Z',
      selfConfirmed: false,
      handoff: { summary: 's', evidence: 'e', nextStep: 'n' },
      history: [
        { at: '2026-12-28T00:00:00Z', by: 'muse.h', event: 'claim' },
        { at: '2026-12-28T00:05:00Z', by: 'muse.h', event: 'review' },
        { at: '2026-12-28T00:10:00Z', by: 'mese.mrbit', event: 'done' },
      ],
    })])),
    // Canary secret in valid-looking board title/handoff
    JSON.stringify(boardFixture([taskFixture({ title: 'Leak attempt ' + canaryFull })])),
  ];

  for (const raw of rawRejections) {
    d.els['board-json-input'].value = raw;
    d.els['load-board-btn'].fire('click');
    assert.match(d.els['loader-error'].textContent, /^Invalid board rejected/);
    assert.equal(d.els['loader-error'].textContent.includes(canaryCore), false, 'canary must never leak to UI error banner');
    assert.match(d.badge(), /^Live Data/);
    assert.equal(d.kpi(), kpiBefore);
    assert.match(d.tasksText(), /Live task/);
  }

  // Fetched live response with duplicate JSON key is also rejected by strict JSON
  const dupFetch = async (url) => ({
    ok: true,
    status: 200,
    text: async () => (String(url).includes('registry.json')
      ? JSON.stringify(registryFixture())
      : '{"version":1,"version":1,"agents":[{"id":"mese.mrbit","role":"team_lead"}],"tasks":[]}'),
  });
  const dDup = await bootDashboard(dupFetch);
  assert.doesNotMatch(dDup.badge(), /^Live Data \(/);
  assert.match(dDup.badge(), /unavailable/);
});

test('behavior: STALE by age only on 5s tick, visibility coalescing, and lease/scope-overlap parity with core', async () => {
  const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const soon = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  const past = new Date(Date.now() - 60 * 1000).toISOString();

  const board = boardFixture([
    taskFixture({ id: 'T-1', status: 'review', owner: 'muse.h', leaseUntil: past, scope: ['docs/straße.md'], handoff: { summary: 's', evidence: 'e', nextStep: 'n' } }),
    taskFixture({ id: 'T-2', status: 'in_progress', owner: 'muse.sro', leaseUntil: soon, scope: ['docs/strasse.md'] }),
    taskFixture({ id: 'T-3', status: 'blocked', owner: 'muse.sro', leaseUntil: null, scope: ['docs/straße.md'] }),
  ]);
  const d = await bootDashboard(okJson(board));
  assert.match(d.badge(), /^Live Data \(/);
  assert.match(d.alerts(), /T-1 awaiting lead confirmation/);
  assert.match(d.alerts(), /T-2 \(in_progress\) lease: expiring in 10m/);
  assert.match(d.alerts(), /Blocked task T-3 has no leaseUntil — does not reserve scope/);
  assert.doesNotMatch(d.alerts(), /Scope overlap/i);

  // Advance past 90s STALE threshold and 10m lease expiry
  d.advanceNow(11 * 60 * 1000);
  d.intervals.find((i) => i.ms === 5000).fn();
  assert.match(d.badge(), /STALE/);
  assert.match(d.alerts(), /lease overdue — reclaim needed \(heartbeat cannot revive a dead lease\)/);

  // Active cross-owner scope conflict raises red danger alert
  const clash = boardFixture([
    taskFixture({ id: 'T-1', status: 'in_progress', owner: 'muse.h', leaseUntil: future, scope: ['team/contract'] }),
    taskFixture({ id: 'T-2', status: 'claimed', owner: 'muse.sro', leaseUntil: future, scope: ['TEAM/contract/spec.cjs'] }),
  ]);
  const dClash = await bootDashboard(okJson(clash));
  assert.match(dClash.alerts(), /Scope overlap between active tasks T-1 and T-2/);
});

test('CRLF and Timezone robustness: CRLF dashboard HTML boots in vm, CRLF pasted JSON loads, and TZ verdicts match', async () => {
  const lfHtml = fs.readFileSync(htmlPath, 'utf8');
  const crlfHtml = lfHtml.replace(/\n/g, '\r\n');
  const d = await bootDashboard(okJson(boardFixture([taskFixture()])), crlfHtml);
  assert.match(d.badge(), /^Live Data/);

  const crlfPaste = JSON.stringify(boardFixture([taskFixture({ id: 'T-CRLF', title: 'CRLF pasted board' })]), null, 2)
    .replace(/\n/g, '\r\n');
  d.els['board-json-input'].value = crlfPaste;
  d.els['load-board-btn'].fire('click');
  assert.match(d.badge(), /Custom Data/);
  assert.match(d.tasksText(), /CRLF pasted board/);

  // Timezone invariance check across UTC, Asia/Saigon, and America/New_York
  const tzProbe = `
    const c = require(${JSON.stringify(path.join(root, 'team/contract/index.cjs'))});
    const vals = ['2026-12-28T20:00:00','2026-12-28','2026-12-28T20:00:00Z','2026-12-28T20:00:00+07:00','2026-02-29T00:00:00Z'];
    console.log(vals.map((v) => (Number.isFinite(c.parseRfc3339(v)) ? c.parseRfc3339(v) : 'NaN')).join(','));
  `;
  const results = ['UTC', 'Asia/Saigon', 'America/New_York'].map((tz) =>
    execFileSync(process.execPath, ['-e', tzProbe], { env: { ...process.env, TZ: tz }, encoding: 'utf8' }).trim(),
  );
  assert.equal(results[0], results[1]);
  assert.equal(results[1], results[2]);
});

test('ROUND10-P1C #5a: dashboard explicitly rejects UTF-8 BOM in pasted text and fetched raw bytes', async () => {
  const validBoardJson = JSON.stringify(boardFixture([taskFixture({ id: 'T-BOM', title: 'Should never load' })]));
  const validRegJson = JSON.stringify(registryFixture());

  // 1) Pasted BOM at index 0 and after ASCII whitespace must be rejected BEFORE trim()
  const d = await bootDashboard(okJson(boardFixture([taskFixture()])));
  assert.match(d.badge(), /^Live Data \(/);
  const kpiBefore = d.kpi();
  for (const bomPaste of ['\uFEFF' + validBoardJson, '  \r\n\uFEFF' + validBoardJson]) {
    d.els['board-json-input'].value = bomPaste;
    d.els['load-board-btn'].fire('click');
    assert.equal(d.els['loader-error'].classList.contains('hidden'), false, 'BOM paste must show error');
    assert.match(d.els['loader-error'].textContent, /INVALID_ENCODING_BOM/, 'BOM paste must report INVALID_ENCODING_BOM');
    assert.match(d.badge(), /^Live Data \(/, 'BOM paste must keep previous Live badge');
    assert.equal(d.kpi(), kpiBefore);
    assert.doesNotMatch(d.tasksText(), /Should never load/);
  }

  // 2) Fetched raw bytes with UTF-8 BOM (0xEF 0xBB 0xBF) via arrayBuffer must be rejected, not stripped
  const bomBytes = Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(validBoardJson, 'utf8')]);
  const regBytes = Buffer.from(validRegJson, 'utf8');
  const bomFetch = async (url) => {
    const buf = String(url).includes('registry.json') ? regBytes : bomBytes;
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () => ab,
      text: async () => new TextDecoder('utf-8', { ignoreBOM: false }).decode(buf),
    };
  };
  const dBomFetch = await bootDashboard(bomFetch);
  assert.doesNotMatch(dBomFetch.badge(), /^Live Data \(/, 'BOM fetch must not be accepted as live');
  assert.match(dBomFetch.badge(), /unavailable/);
  assert.equal(dBomFetch.els['loader-error'].classList.contains('hidden'), false);
  assert.match(dBomFetch.els['loader-error'].textContent, /INVALID_ENCODING_BOM/);
  assert.doesNotMatch(dBomFetch.tasksText(), /Should never load/);
});

test('ROUND10-P1C #5b: dashboard explicitly rejects invalid UTF-8 bytes without replacement chars or mojibake', async () => {
  const validBoardBytes = Buffer.from(JSON.stringify(boardFixture([taskFixture({ id: 'T-BADUTF8', title: 'Bad bytes' })])), 'utf8');
  const validRegBytes = Buffer.from(JSON.stringify(registryFixture()), 'utf8');

  const invalidSamples = [
    ['lone 2-byte lead + ASCII', Buffer.from(validBoardBytes.toString('utf8').replace('Bad bytes', 'Bad __X__ bytes'), 'utf8')],
    ['truncated 3-byte euro', Buffer.from(validBoardBytes.toString('utf8').replace('Bad bytes', 'Bad __Y__ bytes'), 'utf8')],
    ['illegal 0xFF 0xFE bytes', Buffer.from(validBoardBytes.toString('utf8').replace('Bad bytes', 'Bad __Z__ bytes'), 'utf8')],
  ];
  const replaceBytes = (buf, marker, badSeq) => {
    const m = Buffer.from(marker, 'utf8');
    const idx = buf.indexOf(m);
    assert.ok(idx >= 0);
    return Buffer.concat([buf.slice(0, idx), Buffer.from(badSeq), buf.slice(idx + m.length)]);
  };
  invalidSamples[0][1] = replaceBytes(invalidSamples[0][1], '__X__', [0xC3, 0x28]);
  invalidSamples[1][1] = replaceBytes(invalidSamples[1][1], '__Y__', [0xE2, 0x82]);
  invalidSamples[2][1] = replaceBytes(invalidSamples[2][1], '__Z__', [0xFF, 0xFE]);

  for (const [label, badBuf] of invalidSamples) {
    const badFetch = async (url) => {
      const buf = String(url).includes('registry.json') ? validRegBytes : badBuf;
      const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => ab,
        // Lossy text() would silently turn bad bytes into U+FFFD — dashboard must NOT use it!
        text: async () => new TextDecoder('utf-8', { fatal: false }).decode(buf),
      };
    };
    const dBad = await bootDashboard(badFetch);
    assert.doesNotMatch(dBad.badge(), /^Live Data \(/, `${label}: must not accept invalid UTF-8`);
    assert.match(dBad.badge(), /unavailable/, `${label}: must stay unavailable`);
    assert.equal(dBad.els['loader-error'].classList.contains('hidden'), false, `${label}: must surface error`);
    assert.match(dBad.els['loader-error'].textContent, /INVALID_UTF8_ENCODING/, `${label}: must report INVALID_UTF8_ENCODING`);
    assert.equal(dBad.tasksText().includes('\uFFFD'), false, `${label}: must never render U+FFFD replacement char`);
    assert.doesNotMatch(dBad.tasksText(), /T-BADUTF8/);
  }

  // res.json()-only response (without arrayBuffer/text) must fail closed
  const jsonOnlyFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => boardFixture([taskFixture({ id: 'T-JSONONLY', title: 'Should not load' })]),
  });
  const dJsonOnly = await bootDashboard(jsonOnlyFetch);
  assert.doesNotMatch(dJsonOnly.badge(), /^Live Data \(/);
  assert.match(dJsonOnly.els['loader-error'].textContent, /INVALID_RESPONSE_BODY/);
  assert.doesNotMatch(dJsonOnly.tasksText(), /T-JSONONLY/);
});
