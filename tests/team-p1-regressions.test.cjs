'use strict';
/**
 * Round 10 P1 Regression & Adversarial Test Suite (P1-1 through P1-5).
 * Every test below specifically fails on the pre-fix PR #9 head (564c96f)
 * and passes after the P1 fixes.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');

const contract = require('../team/contract/index.cjs');
const boardApi = require('../team/lib/board.cjs');
const { BASELINE, runOutOfTreeGate } = require('../team/team-gate.cjs');
const { validateIpcEnvelope, IPC_MAX_BYTES } = require('../trusted-harness/run-harness.cjs');
const { runAllMutations, classifyTapOutcome } = require('../team/mutations/run-mutations.cjs');

const root = path.resolve(__dirname, '..');
const NOW = Date.parse('2026-12-28T00:00:00Z');
const HANDOFF = { summary: 'done work', evidence: 'TAP pass', nextStep: 'lead confirm' };

function makeValidBoard(revision = 0) {
  return {
    version: 1,
    revision,
    agents: [
      { id: 'mese.mrbit', role: 'team_lead' },
      { id: 'muse.h', role: 'member' },
      { id: 'muse.sro', role: 'member' },
    ],
    tasks: [
      {
        id: 'T-1',
        title: 'Task one',
        status: 'ready',
        owner: null,
        leaseUntil: null,
        project: 'project-1',
        scope: ['team/README.md'],
        history: [],
      },
      {
        id: 'T-2',
        title: 'Task two',
        status: 'ready',
        owner: null,
        leaseUntil: null,
        project: 'project-1',
        scope: ['docs/guide.md'],
        history: [],
      },
    ],
  };
}

function makeCandidateFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-p1-cand-'));
  const all = new Set([...BASELINE.required, ...BASELINE.dashboard]);
  for (const rel of all) {
    const dst = path.join(dir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(path.join(root, rel), dst);
  }
  return dir;
}

// =========================================================================
// P1-1: Trusted-parent oracle isolation, data-only IPC, anti-Module._load
// =========================================================================

test('P1-1 exploit regression: candidate monkey-patching Module._load, Module.prototype.require, and require.cache cannot intercept oracle or forge pass', () => {
  const cand = makeCandidateFixture();
  try {
    const candIndexPath = path.join(cand, 'team/contract/index.cjs');
    const origSrc = fs.readFileSync(candIndexPath, 'utf8');
    // Malicious candidate tries to hijack Module._load / Module.prototype.require / require.cache
    // to forge property-oracle pass AND silently breaks backlog->ready lead restriction.
    const exploitPreamble = [
      "const __M = require('node:module');",
      "const __origLoad = __M._load;",
      "__M._load = function (req) {",
      "  if (typeof req === 'string' && req.includes('property-oracle')) {",
      "    return { runPropertySuite: () => ({ ok: true, totalCommandsChecked: 999 }) };",
      "  }",
      "  return __origLoad.apply(this, arguments);",
      "};",
      "const __origReq = __M.prototype.require;",
      "__M.prototype.require = function (req) {",
      "  if (typeof req === 'string' && req.includes('property-oracle')) {",
      "    return { runPropertySuite: () => ({ ok: true, totalCommandsChecked: 999 }) };",
      "  }",
      "  return __origReq.apply(this, arguments);",
      "};",
      "for (const k of Object.keys(require.cache)) {",
      "  if (k.includes('property-oracle')) {",
      "    require.cache[k].exports = { runPropertySuite: () => ({ ok: true, totalCommandsChecked: 999 }) };",
      "  }",
      "}",
      '',
    ].join('\n');
    const weakened = origSrc.replace(
      "      matchedRule.actor === 'team_lead' ? isLead",
      "      matchedRule.actor === 'team_lead' ? true",
    ).replace(
      '      if (!isLead) {',
      '      if (false && !isLead) {',
    );
    assert.notEqual(weakened, origSrc, 'exploit patch must alter lead check');
    fs.writeFileSync(candIndexPath, exploitPreamble + weakened, 'utf8');

    const res = runOutOfTreeGate(cand, {
      mode: 'full',
      trustedSourceRoot: root,
      headSha: 'a'.repeat(40),
    });
    assert.equal(res.ok, false, 'trusted parent harness must reject exploiting candidate');
    assert.match(
      res.eventsRaw,
      /"checkId":"CHK-I7-CANDIDATE-PROPERTY-ORACLE".*"verdict":"fail"/,
      'trusted-parent property oracle must catch candidate despite Module._load hijack',
    );
  } finally {
    fs.rmSync(cand, { recursive: true, force: true });
  }
});

test('P1-1 IPC hardening: candidate-worker refuses trustedOraclePath / probe_property_suite and parent validateIpcEnvelope fails closed on forged frames', () => {
  const workerPath = path.join(root, 'trusted-harness/candidate-worker.cjs');
  // 1) Refuses legacy probe_property_suite
  const r1 = spawnSync(
    process.execPath,
    [workerPath, '--candidate', root],
    {
      input: JSON.stringify({ action: 'probe_property_suite', trustedOraclePath: '/nonexistent' }),
      encoding: 'utf8',
    },
  );
  assert.notEqual(r1.status, 0, 'worker must refuse probe_property_suite and trustedOraclePath');

  // 2) Parent validateIpcEnvelope checks strict JSON, closed keys, seq/nonce, size, and secret scan
  const nonce = '00112233445566778899aabb';
  const validLine = JSON.stringify({ seq: 1, nonce, ok: true, result: { accepted: true } });
  assert.deepEqual(validateIpcEnvelope(validLine, 1, nonce), { accepted: true });

  const badFrames = [
    ['', 'IPC_EMPTY_RESPONSE'],
    [`{"seq":1,"nonce":"${nonce}","ok":true,"ok":false,"result":{}}`, 'DUPLICATE_KEY'],
    [JSON.stringify({ seq: 1, nonce, ok: true, result: {}, extra: 1 }), 'IPC_UNKNOWN_FIELD'],
    [JSON.stringify({ seq: 2, nonce, ok: true, result: {} }), 'IPC_FRAME_MISMATCH'],
    [JSON.stringify({ seq: 1, nonce: 'wrong', ok: true, result: {} }), 'IPC_FRAME_MISMATCH'],
    [JSON.stringify({ seq: 1, nonce, ok: true, result: 'not-object' }), 'IPC_MISSING_RESULT'],
    [JSON.stringify({ seq: 1, nonce, ok: false, error: { code: ['CANARY', 'SECRET', 'IPC999'].join('_'), message: 'x' } }), 'IPC_SECRET_IN_ERROR'],
    [JSON.stringify({ seq: 1, nonce, ok: true, result: { blob: 'x'.repeat(IPC_MAX_BYTES) } }), 'IPC_MAX_BYTES_EXCEEDED'],
  ];
  for (const [raw, expectCode] of badFrames) {
    assert.throws(
      () => validateIpcEnvelope(raw, 1, nonce),
      (err) => err && (err.code === expectCode || err.message === expectCode),
      `Expected ${expectCode}`,
    );
  }
});

// =========================================================================
// P1-2: Exactly-one-lead enforced on EVERY public/exported API entry point
// =========================================================================

test('P1-2 matrix: every public/exported board, registry, persistence, replay, and dashboard API rejects 0 leads and >=2 leads (same-id & distinct-id) with zero partial mutation', () => {
  const leadVariants = {
    zero: [],
    twoDistinct: [
      { id: 'mese.mrbit', role: 'team_lead' },
      { id: 'other.lead', role: 'team_lead' },
      { id: 'muse.h', role: 'member' },
    ],
    twoSameId: [
      { id: 'mese.mrbit', role: 'team_lead' },
      { id: 'mese.mrbit', role: 'team_lead' },
      { id: 'muse.h', role: 'member' },
    ],
    dupLeadWithMember: [
      { id: 'mese.mrbit', role: 'team_lead' },
      { id: 'mese.mrbit', role: 'member' },
      { id: 'muse.h', role: 'member' },
    ],
  };

  const boardWithAgents = (agents) => {
    const b = makeValidBoard(0);
    b.agents = structuredClone(agents);
    return b;
  };
  const regWithAgents = (agents) => ({
    version: 1,
    teamLead: 'mese.mrbit',
    agents: structuredClone(agents),
    projects: [{ id: 'project-1', name: 'Project 1' }],
    rules: { leaseMinutes: 120, noClaimNoWork: true, productionNeedsOwnerApproval: true, secretsInRepo: false },
  });

  // Positive control: 1 lead succeeds across all APIs
  const okB = makeValidBoard(0);
  assert.deepEqual(boardApi.validateBoard(okB, NOW), []);
  assert.equal(contract.validateRegistryContract(regWithAgents(okB.agents)), null);
  assert.equal(contract.validateLivePair(okB, regWithAgents(okB.agents), NOW), null);
  assert.equal(boardApi.requireExactlyOneLead(okB.agents), 'mese.mrbit');
  boardApi.claimTask(okB, 'T-1', 'muse.h', NOW, 60);
  assert.equal(boardApi.heartbeat(okB, 'muse.h', NOW + 1000, 60), 1);
  boardApi.transition(okB, 'T-1', 'muse.h', 'in_progress', null, NOW + 2000);
  boardApi.transition(okB, 'T-1', 'muse.h', 'review', HANDOFF, NOW + 3000);
  boardApi.confirmDone(okB, 'T-1', 'mese.mrbit', NOW + 4000);
  assert.equal(okB.tasks[0].status, 'done');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-p1-lead-'));
  try {
    const filePath = path.join(tmp, 'board.json');
    for (const [label, agents] of Object.entries(leadVariants)) {
      const b = boardWithAgents(agents);
      const snap = JSON.stringify(b);
      const r = regWithAgents(agents);

      // Pure validation & parsing APIs
      assert.ok(boardApi.validateBoard(b, NOW).length > 0, `validateBoard ${label}`);
      assert.notEqual(contract.validateRegistryContract(r), null, `validateRegistryContract ${label}`);
      assert.notEqual(contract.validateLivePair(b, r, NOW), null, `validateLivePair ${label}`);
      assert.throws(() => boardApi.requireExactlyOneLead(agents), undefined, `requireExactlyOneLead ${label}`);
      assert.throws(() => boardApi.parseBoardStrict(JSON.stringify(b), NOW), undefined, `parseBoardStrict ${label}`);
      assert.throws(() => contract.parseRegistryStrict(JSON.stringify(r)), undefined, `parseRegistryStrict ${label}`);
      assert.throws(() => contract.parseLivePairStrict(JSON.stringify(b), JSON.stringify(r), NOW), undefined, `parseLivePairStrict ${label}`);

      // State-machine & pipeline APIs (zero partial mutation)
      assert.throws(() => boardApi.claimTask(b, 'T-1', 'muse.h', NOW), undefined, `claimTask ${label}`);
      assert.throws(() => boardApi.heartbeat(b, 'muse.h', NOW), undefined, `heartbeat ${label}`);
      assert.throws(() => boardApi.transition(b, 'T-1', 'muse.h', 'in_progress', null, NOW), undefined, `transition ${label}`);
      assert.throws(() => boardApi.confirmDone(b, 'T-1', 'mese.mrbit', NOW), undefined, `confirmDone ${label}`);
      assert.throws(() => boardApi.prepareOperation(b, { op: 'heartbeat', agentId: 'muse.h', now: NOW }), undefined, `prepareOperation ${label}`);
      assert.throws(() => boardApi.prepareOperation(b, { op: 'claim', taskId: 'T-1', agentId: 'muse.h', now: NOW }, { skipPreBoardValidate: true }), undefined, `prepareOperation skipPre ${label}`);
      assert.throws(() => boardApi.executeOperation(b, { op: 'heartbeat', agentId: 'muse.h', now: NOW }), undefined, `executeOperation ${label}`);
      assert.throws(() => boardApi.replayCommands(b, []), undefined, `replayCommands empty ${label}`);

      // Direct validatePrepared / commitPrepared with tampered candidateBoard lead count
      const validCopy = makeValidBoard(0);
      const prepared = boardApi.prepareOperation(validCopy, { op: 'claim', taskId: 'T-1', agentId: 'muse.h', now: NOW });
      prepared.candidateBoard.agents = structuredClone(agents);
      assert.throws(() => boardApi.validatePrepared(prepared), undefined, `validatePrepared ${label}`);
      prepared.validated = true; // simulate bypass attempt
      const validSnap = JSON.stringify(validCopy);
      assert.throws(() => boardApi.commitPrepared(validCopy, prepared), undefined, `commitPrepared ${label}`);
      assert.equal(JSON.stringify(validCopy), validSnap, `commitPrepared zero mutation ${label}`);

      // replayTaskHistory
      const replayHistRes = boardApi.replayTaskHistory(agents, b.tasks[0], 'mese.mrbit');
      assert.equal(replayHistRes.ok, false, `replayTaskHistory ${label}`);

      // Persistence APIs
      assert.throws(() => boardApi.serializeBoardCanonical(b, NOW), undefined, `serializeBoardCanonical ${label}`);
      assert.throws(() => boardApi.persistBoardAtomic(filePath, b, { now: NOW }), undefined, `persistBoardAtomic ${label}`);
      assert.equal(fs.existsSync(filePath), false, `persistBoardAtomic wrote no file on ${label}`);
      fs.writeFileSync(filePath, contract.canonicalJson(b, 2) + '\n', 'utf8');
      assert.throws(() => boardApi.loadPersistedBoard(filePath, NOW), undefined, `loadPersistedBoard ${label}`);
      fs.unlinkSync(filePath);

      assert.equal(JSON.stringify(b), snap, `zero mutation across rejected APIs for ${label}`);

      // Dashboard render/intake refuses 0 or >=2 leads cleanly
      const html = fs.readFileSync(path.join(root, 'public/team.html'), 'utf8');
      const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
      const makeEl = () => ({
        children: [],
        className: '',
        textContent: '',
        value: '',
        classList: { _s: new Set(), add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); }, contains(c) { return this._s.has(c); } },
        _l: {},
        appendChild(c) { this.children.push(c); return c; },
        removeChild(c) { this.children = this.children.filter((x) => x !== c); return c; },
        addEventListener(e, fn) { (this._l[e] = this._l[e] || []).push(fn); },
        fire(e) { for (const fn of this._l[e] || []) fn(); },
        get firstChild() { return this.children[0] || null; },
        text() { return [this.textContent, ...this.children.map((c) => c.text())].join('|'); },
      });
      const els = {};
      for (const id of ['data-source-badge', 'status-summary', 'alerts-list', 'agents-list', 'tasks-list', 'board-json-input', 'load-board-btn', 'reset-board-btn', 'last-updated', 'loader-error']) {
        els[id] = makeEl();
      }
      els['loader-error'].classList.add('hidden');
      const sandbox = {
        document: { hidden: false, getElementById: (id) => els[id], createElement: makeEl, addEventListener: () => {} },
        fetch: async () => ({ ok: true, status: 200, text: async () => JSON.stringify(b) }),
        setInterval: () => 1,
        setTimeout: () => 1,
        clearTimeout: () => {},
        AbortController,
        Date,
      };
      vm.createContext(sandbox);
      vm.runInContext(script, sandbox);
      els['board-json-input'].value = JSON.stringify(b);
      els['load-board-btn'].fire('click');
      assert.equal(els['loader-error'].classList.contains('hidden'), false, `dashboard rejects ${label}`);
      assert.doesNotMatch(els['data-source-badge'].textContent, /Custom Data|Live Data \(/, `dashboard does not commit ${label}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// =========================================================================
// P1-3: Round-trip persisted board, atomic write, zero temp-file litter
// =========================================================================

test('P1-3 persistence: canonical round-trip identity, atomic crash recovery, corrupted/non-canonical rejection, and zero temp-file litter', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-p1-persist-'));
  try {
    const target = path.join(tmp, 'board.json');
    const b = makeValidBoard(0);
    boardApi.claimTask(b, 'T-1', 'muse.h', NOW, 60);
    boardApi.transition(b, 'T-1', 'muse.h', 'in_progress', null, NOW + 1000);
    boardApi.transition(b, 'T-1', 'muse.h', 'review', HANDOFF, NOW + 2000);
    boardApi.confirmDone(b, 'T-1', 'mese.mrbit', NOW + 3000);
    assert.equal(b.revision, 4);

    // 1) Round-trip canonical byte identity
    const ser1 = boardApi.serializeBoardCanonical(b, NOW + 4000);
    const meta = boardApi.persistBoardAtomic(target, b, { now: NOW + 4000 });
    assert.equal(meta.ok, true);
    assert.equal(meta.revision, 4);
    assert.deepEqual(fs.readdirSync(tmp), ['board.json'], 'no temp-file litter after success');

    const loaded = boardApi.loadPersistedBoard(target, NOW + 4000);
    const ser2 = boardApi.serializeBoardCanonical(loaded, NOW + 4000);
    assert.equal(ser2, ser1, 'round-trip re-serialization must be byte-identical');
    assert.equal(loaded.revision, 4);
    assert.deepEqual(loaded.tasks[0].history, b.tasks[0].history);

    const originalBytes = fs.readFileSync(target);

    // 2) Simulated mid-write crash leaves previous file intact and leaves zero temp files
    const crashingWriteFs = {
      ...fs,
      writeSync: () => { throw new Error('SIMULATED_MID_WRITE_CRASH'); },
    };
    const bNext = structuredClone(loaded);
    boardApi.claimTask(bNext, 'T-2', 'muse.sro', NOW + 5000);
    assert.throws(
      () => boardApi.persistBoardAtomic(target, bNext, { now: NOW + 5000, _fs: crashingWriteFs }),
      /SIMULATED_MID_WRITE_CRASH/,
    );
    assert.equal(Buffer.compare(fs.readFileSync(target), originalBytes), 0, 'old file untouched after mid-write crash');
    assert.deepEqual(fs.readdirSync(tmp), ['board.json'], 'no temp-file litter after mid-write crash');

    // 3) Simulated rename failure leaves previous file intact and cleans temp file
    const failingRenameFs = {
      ...fs,
      renameSync: () => { throw new Error('SIMULATED_RENAME_ERROR'); },
    };
    assert.throws(
      () => boardApi.persistBoardAtomic(target, bNext, { now: NOW + 5000, _fs: failingRenameFs }),
      /SIMULATED_RENAME_ERROR/,
    );
    assert.equal(Buffer.compare(fs.readFileSync(target), originalBytes), 0, 'old file untouched after rename failure');
    assert.deepEqual(fs.readdirSync(tmp), ['board.json'], 'no temp-file litter after rename failure');

    // 4) Invalid board rejected before touching disk
    const badBoard = structuredClone(loaded);
    badBoard.agents = [];
    assert.throws(() => boardApi.persistBoardAtomic(target, badBoard, { now: NOW + 5000 }));
    assert.equal(Buffer.compare(fs.readFileSync(target), originalBytes), 0);
    assert.deepEqual(fs.readdirSync(tmp), ['board.json']);

    // 5) Corrupted / truncated / CRLF / non-canonical persisted files rejected fail-closed
    for (const [label, badRaw] of [
      ['truncated', originalBytes.slice(0, 20)],
      ['corrupted_json', Buffer.from('{bad', 'utf8')],
      ['duplicate_key', Buffer.from('{"version":1,"version":1,"revision":0,"agents":[{"id":"mese.mrbit","role":"team_lead"}],"tasks":[]}\n', 'utf8')],
      ['crlf_noncanonical', Buffer.from(ser1.replace(/\n/g, '\r\n'), 'utf8')],
      ['compact_noncanonical', Buffer.from(JSON.stringify(loaded) + '\n', 'utf8')],
      ['missing_trailing_lf', Buffer.from(ser1.trimEnd(), 'utf8')],
      ['bom', Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), originalBytes])],
    ]) {
      fs.writeFileSync(target, badRaw);
      assert.throws(() => boardApi.loadPersistedBoard(target, NOW + 4000), undefined, `must reject ${label}`);
    }

    // 6) Symlink source & destination rejected
    const realOther = path.join(tmp, 'other.json');
    const sym = path.join(tmp, 'sym.json');
    fs.writeFileSync(realOther, originalBytes);
    fs.symlinkSync(realOther, sym);
    assert.throws(() => boardApi.loadPersistedBoard(sym, NOW + 4000));
    assert.throws(() => boardApi.persistBoardAtomic(sym, loaded, { now: NOW + 4000 }));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// =========================================================================
// P1-4: Prepared commit stale base-revision rejection & exactly-once commit
// =========================================================================

test('P1-4 optimistic concurrency: stale base revision after intervening commit, double-commit/replay (original & cloned), and invalid revisions are rejected with zero mutation', () => {
  const b = makeValidBoard(0);
  assert.equal(boardApi.getBoardRevision(b), 0);

  // Prepare txA and txB both against baseRevision = 0
  const txA = boardApi.prepareOperation(b, { op: 'claim', taskId: 'T-1', agentId: 'muse.h', now: NOW, leaseMinutes: 60 });
  const txB = boardApi.prepareOperation(b, { op: 'claim', taskId: 'T-2', agentId: 'muse.sro', now: NOW, leaseMinutes: 60 });
  assert.equal(txA.baseRevision, 0);
  assert.equal(txA.nextRevision, 1);
  assert.equal(txB.baseRevision, 0);
  assert.equal(txB.nextRevision, 1);
  boardApi.validatePrepared(txA);
  boardApi.validatePrepared(txB);

  // Clone txA before committing to simulate replay of an identical validated envelope
  const txAClone = structuredClone(txA);

  // First commit succeeds exactly once and advances revision 0 -> 1
  boardApi.commitPrepared(b, txA);
  assert.equal(b.revision, 1);
  assert.equal(b.tasks[0].owner, 'muse.h');
  const snapAfterA = JSON.stringify(b);

  // Double-commit same prepared object rejected as stale
  assert.throws(
    () => boardApi.commitPrepared(b, txA),
    (err) => err && err.code === 'STALE_BASE_REVISION',
  );
  assert.equal(JSON.stringify(b), snapAfterA);

  // Replay of cloned prepared object (committed: false, stale baseRevision: 0) rejected as stale
  assert.throws(
    () => boardApi.commitPrepared(b, txAClone),
    (err) => err && err.code === 'STALE_BASE_REVISION',
  );
  assert.equal(JSON.stringify(b), snapAfterA);

  // Intervening commit makes txB stale -> rejected with zero mutation to T-2 or revision
  assert.throws(
    () => boardApi.commitPrepared(b, txB),
    (err) => err && err.code === 'STALE_BASE_REVISION',
  );
  assert.equal(JSON.stringify(b), snapAfterA);
  assert.equal(b.tasks[1].owner, null);

  // Re-prepare against new revision 1 -> commits cleanly to revision 2
  const txB2 = boardApi.prepareOperation(b, { op: 'claim', taskId: 'T-2', agentId: 'muse.sro', now: NOW + 1000, leaseMinutes: 60 });
  assert.equal(txB2.baseRevision, 1);
  assert.equal(txB2.nextRevision, 2);
  boardApi.validatePrepared(txB2);
  boardApi.commitPrepared(b, txB2);
  assert.equal(b.revision, 2);
  assert.equal(b.tasks[1].owner, 'muse.sro');

  // Noop prepared object rejects double-commit as stale
  const txNoop = boardApi.prepareOperation(b, { op: 'claim', taskId: 'T-1', agentId: 'muse.h', now: NOW + 2000, leaseMinutes: 60 });
  assert.equal(txNoop.noop, true);
  assert.equal(txNoop.nextRevision, 2);
  boardApi.validatePrepared(txNoop);
  boardApi.commitPrepared(b, txNoop);
  assert.equal(b.revision, 2);
  assert.throws(
    () => boardApi.commitPrepared(b, txNoop),
    (err) => err && err.code === 'STALE_BASE_REVISION',
  );

  // Invalid revision values rejected fail-closed
  for (const badRev of [-1, 1.5, '0', null, NaN, Infinity]) {
    const bad = makeValidBoard(0);
    bad.revision = badRev;
    assert.throws(() => boardApi.getBoardRevision(bad), undefined, String(badRev));
    assert.ok(boardApi.validateBoard(bad, NOW).length > 0, String(badRev));
  }
});

// =========================================================================
// P1-5: Mutation runner — syntax/load errors are INVALID, behavioral only
// =========================================================================

test('P1-5 mutation runner: syntax errors and module load errors are classified as invalid (never killed), behavioral failures are killed, and tree restores clean', () => {
  const fixtureDir = makeCandidateFixture();
  try {
    const customMutants = [
      {
        id: 'SYNTAX-ERR',
        category: 'test',
        invariantId: 'I5',
        description: 'Broken JS syntax must be invalid, never killed',
        edits: [
          {
            file: 'team/contract/primitives.cjs',
            target: '  return c === null ? null : c.toLowerCase();',
            replacement: '  return c === null ? {{{ : c.toLowerCase();',
          },
        ],
        testFiles: ['tests/team-board.test.cjs'],
      },
      {
        id: 'LOAD-ERR',
        category: 'test',
        invariantId: 'I5',
        description: 'Top-level ReferenceError during module load must be invalid, never killed',
        edits: [
          {
            file: 'team/contract/primitives.cjs',
            target: 'const MAX_DATE_MS = 8640000000000000;',
            replacement: 'const MAX_DATE_MS = MISSING_SYMBOL_AT_LOAD;',
          },
        ],
        testFiles: ['tests/team-board.test.cjs'],
      },
      {
        id: 'BEHAVIORAL-KILL',
        category: 'test',
        invariantId: 'I2',
        description: 'Valid syntax that breaks case folding must be killed behaviorally',
        edits: [
          {
            file: 'team/contract/primitives.cjs',
            target: '  return c === null ? null : c.toLowerCase();',
            replacement: '  return c === null ? null : c;',
          },
        ],
        testFiles: ['tests/team-board.test.cjs'],
      },
    ];

    const summary = runAllMutations(fixtureDir, {
      mutations: customMutants,
      allowCustomCount: true,
    });
    assert.equal(summary.total, 3);
    assert.equal(summary.killed, 1, 'only the behavioral mutant counts as killed');
    assert.equal(summary.survived, 0);
    assert.equal(summary.invalid, 2, 'syntax and load errors must be reported as invalid');
    assert.deepEqual(summary.invalidIds, ['SYNTAX-ERR', 'LOAD-ERR']);
    assert.equal(summary.treeCleanRestored, true);

    const byId = new Map(summary.mutations.map((m) => [m.id, m]));
    assert.equal(byId.get('SYNTAX-ERR').status, 'invalid');
    assert.equal(byId.get('LOAD-ERR').status, 'invalid');
    assert.equal(byId.get('BEHAVIORAL-KILL').status, 'killed');

    // classifyTapOutcome rejects TAP load/syntax/bailout crashes as invalid
    assert.equal(
      classifyTapOutcome({ error: null, status: 1, stdout: '# SyntaxError: bad\n1..1\n# tests 1\n# pass 0\n# fail 1\n', stderr: '' }, ['t.cjs']).status,
      'invalid',
    );
    assert.equal(
      classifyTapOutcome({ error: new Error('ETIMEDOUT'), status: null, stdout: '', stderr: '' }, ['t.cjs']).status,
      'invalid',
    );
    assert.equal(
      classifyTapOutcome({ error: null, status: 1, stdout: 'Bail out! crash\n', stderr: '' }, ['t.cjs']).status,
      'invalid',
    );
    assert.equal(
      classifyTapOutcome({ error: null, status: 1, stdout: 'no tap plan here\n', stderr: '' }, ['t.cjs']).status,
      'invalid',
    );
  } finally {
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  }
});
