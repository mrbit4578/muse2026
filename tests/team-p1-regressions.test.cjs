'use strict';
/**
 * Round 10 P1 Regression & Adversarial Test Suite (P1-1 through P1-5).
 * Every test below specifically fails on the pre-fix PR #9 head (564c96f)
 * and passes after the P1 fixes.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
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

// =========================================================================
// ROUND10-P1B: P1-1 Accepted Operation Invariant & P1-2 Final Size Gate
// =========================================================================

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function makeBoardWithExactUtf8Bytes(targetBytes, padUnit = 'a', extraAscii = '') {
  const b = {
    version: 1,
    revision: 0,
    agents: [
      { id: 'mese.mrbit', role: 'team_lead' },
      { id: 'muse.h', role: 'member' },
    ],
    tasks: [
      {
        id: 'T-1',
        title: 'P',
        status: 'ready',
        owner: null,
        leaseUntil: null,
        project: 'project-1',
        scope: ['team/README.md'],
        history: [],
      },
    ],
  };
  const baseText = contract.canonicalJson(b, 2) + '\n';
  const baseBytes = Buffer.byteLength(baseText, 'utf8');
  const unitBytes = Buffer.byteLength(padUnit, 'utf8');
  const extraBytes = Buffer.byteLength(extraAscii, 'utf8');
  const remaining = targetBytes - baseBytes - extraBytes;
  assert.ok(remaining >= 0, `targetBytes (${targetBytes}) must be >= baseBytes (${baseBytes}) + extraBytes (${extraBytes})`);
  const count = Math.floor(remaining / unitBytes);
  const filler = 'a'.repeat(remaining - count * unitBytes);
  b.tasks[0].title = 'P' + padUnit.repeat(count) + filler + extraAscii;
  const finalText = contract.canonicalJson(b, 2) + '\n';
  assert.equal(Buffer.byteLength(finalText, 'utf8'), targetBytes, 'helper must hit exact UTF-8 byte target');
  return { board: b, text: finalText };
}

test('ROUND10-P1B P1-1: non-replayable and non-persistable candidate states are rejected before mutation, revision increment, or disk write; accepted ops survive reload/replay', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-p1b-invariant-'));
  try {
    const target = path.join(tmp, 'board.json');

    // (a1) Valid-looking confirmDone on a review task missing root history must be rejected
    // before mutating state, incrementing revision, or touching the persisted file.
    const reviewNoHist = makeValidBoard(3);
    reviewNoHist.tasks[0] = {
      ...reviewNoHist.tasks[0],
      status: 'review',
      owner: 'muse.h',
      leaseUntil: new Date(NOW + 3600000).toISOString(),
      handoff: HANDOFF,
      history: [],
    };
    boardApi.persistBoardAtomic(target, reviewNoHist, { now: NOW });
    const savedBytes1 = fs.readFileSync(target);
    const savedHash1 = sha256Hex(savedBytes1);
    const memSnap1 = JSON.stringify(reviewNoHist);

    assert.throws(
      () => boardApi.confirmDone(reviewNoHist, 'T-1', 'mese.mrbit', NOW + 1000),
      (err) => err && err.code === 'BOARD_INVARIANT_VIOLATION',
    );
    assert.equal(JSON.stringify(reviewNoHist), memSnap1, 'in-memory state unchanged on non-replayable confirmDone');
    assert.equal(reviewNoHist.revision, 3, 'revision unchanged on non-replayable confirmDone');

    assert.throws(
      () => boardApi.executeAndPersistOperation(
        target,
        reviewNoHist,
        { op: 'confirmDone', taskId: 'T-1', agentId: 'mese.mrbit', now: NOW + 1000 },
      ),
      (err) => err && err.code === 'BOARD_INVARIANT_VIOLATION',
    );
    assert.equal(JSON.stringify(reviewNoHist), memSnap1);
    assert.equal(reviewNoHist.revision, 3);
    assert.equal(sha256Hex(fs.readFileSync(target)), savedHash1, 'disk file unchanged on rejection');
    assert.deepEqual(fs.readdirSync(tmp), ['board.json'], 'zero temp-file litter');

    // (a2) Valid individual op on T-1 rejected when aggregate candidate board cannot be serialized
    // (lone surrogate on unrelated task) or fails closed contract (unknown field on unrelated task).
    const badSurrogate = makeValidBoard(5);
    badSurrogate.tasks[1].title = 'Bad\uD800surrogate';
    const surrSnap = JSON.stringify(badSurrogate);
    assert.throws(
      () => boardApi.claimTask(badSurrogate, 'T-1', 'muse.h', NOW),
      (err) => err && (err.code === 'INVALID_SURROGATE_ENCODING' || err.code === 'INVALID_BOARD_STATE'),
    );
    assert.equal(JSON.stringify(badSurrogate), surrSnap, 'state unchanged when aggregate board has lone surrogate');
    assert.equal(badSurrogate.revision, 5);

    // Direct prepare -> validatePrepared bypasses pre-board validation and catches lone surrogate in validatePrepared
    const badSurrogatePrepared = boardApi.prepareOperation(badSurrogate, { op: 'claim', taskId: 'T-1', agentId: 'muse.h', now: NOW }, { skipPreBoardValidate: true });
    assert.throws(
      () => boardApi.validatePrepared(badSurrogatePrepared),
      (err) => err && err.code === 'INVALID_SURROGATE_ENCODING',
    );
    assert.equal(JSON.stringify(badSurrogate), surrSnap);
    assert.equal(badSurrogate.revision, 5);

    const badUnknownField = makeValidBoard(7);
    badUnknownField.tasks[1].extraUnexpected = 'nope';
    const unkSnap = JSON.stringify(badUnknownField);
    assert.throws(
      () => boardApi.claimTask(badUnknownField, 'T-1', 'muse.h', NOW),
      (err) => err && (err.code === 'UNKNOWN_FIELD' || err.code === 'INVALID_BOARD_STATE'),
    );
    assert.equal(JSON.stringify(badUnknownField), unkSnap, 'state unchanged when aggregate board has unknown field');
    assert.equal(badUnknownField.revision, 7);

    // Also prove validatePrepared rejects unknown field on aggregate board even when pre-board check skipped
    const badUnknownPrepared = boardApi.prepareOperation(badUnknownField, { op: 'claim', taskId: 'T-1', agentId: 'muse.h', now: NOW }, { skipPreBoardValidate: true });
    assert.throws(
      () => boardApi.validatePrepared(badUnknownPrepared),
      (err) => err && err.code === 'UNKNOWN_FIELD',
    );
    assert.equal(JSON.stringify(badUnknownField), unkSnap);
    assert.equal(badUnknownField.revision, 7);

    // (a3) Valid transition to review whose handoff pushes aggregate board to 1,048,577 bytes
    // is rejected before mutation, revision increment, or replacing the existing file.
    const nearLimit = makeValidBoard(9);
    boardApi.claimTask(nearLimit, 'T-1', 'muse.h', NOW, 60);
    boardApi.transition(nearLimit, 'T-1', 'muse.h', 'in_progress', null, NOW + 1000);
    boardApi.persistBoardAtomic(target, nearLimit, { now: NOW + 1000 });
    const savedNearBytes = fs.readFileSync(target);
    const savedNearHash = sha256Hex(savedNearBytes);
    const nearSnap = JSON.stringify(nearLimit);
    const nearRev = nearLimit.revision;

    const hugeHandoff = {
      summary: 'S'.repeat(boardApi.MAX_PERSIST_BYTES),
      evidence: 'TAP pass',
      nextStep: 'lead confirm',
    };
    assert.throws(
      () => boardApi.transition(nearLimit, 'T-1', 'muse.h', 'review', hugeHandoff, NOW + 2000),
      (err) => err && err.code === 'MAX_SIZE_EXCEEDED',
    );
    assert.equal(JSON.stringify(nearLimit), nearSnap, 'in-memory board unchanged when op exceeds size cap');
    assert.equal(nearLimit.revision, nearRev, 'revision unchanged when op exceeds size cap');

    assert.throws(
      () => boardApi.executeAndPersistOperation(
        target,
        nearLimit,
        { op: 'transition', taskId: 'T-1', agentId: 'muse.h', status: 'review', handoff: hugeHandoff, now: NOW + 2000 },
      ),
      (err) => err && err.code === 'MAX_SIZE_EXCEEDED',
    );
    assert.equal(JSON.stringify(nearLimit), nearSnap);
    assert.equal(nearLimit.revision, nearRev);
    assert.equal(sha256Hex(fs.readFileSync(target)), savedNearHash, 'old file preserved byte-for-byte');
    assert.deepEqual(fs.readdirSync(tmp), ['board.json']);

    // (a4) Missing board.version rejected by executeAndPersistOperation with zero mutation/write
    const noVer = makeValidBoard(0);
    delete noVer.version;
    const noVerSnap = JSON.stringify(noVer);
    assert.throws(
      () => boardApi.executeAndPersistOperation(
        target,
        noVer,
        { op: 'claim', taskId: 'T-1', agentId: 'muse.h', now: NOW },
      ),
      (err) => err && err.code === 'BOARD_INVARIANT_VIOLATION',
    );
    assert.equal(JSON.stringify(noVer), noVerSnap);
    assert.equal(noVer.revision, 0);
    assert.equal(sha256Hex(fs.readFileSync(target)), savedNearHash);

    // (b) Accepted ops survive reload & replay round-trip byte-for-byte
    const targetB = path.join(tmp, 'board-b.json');
    const init = makeValidBoard(0);
    boardApi.persistBoardAtomic(targetB, init, { now: NOW });
    const live = structuredClone(init);
    const cmds = [
      { op: 'claim', taskId: 'T-1', agentId: 'muse.h', now: '2026-12-28T00:00:00Z', leaseMinutes: 60 },
      { op: 'transition', taskId: 'T-1', agentId: 'muse.h', status: 'in_progress', now: '2026-12-28T00:01:00Z' },
      { op: 'transition', taskId: 'T-1', agentId: 'muse.h', status: 'review', handoff: HANDOFF, now: '2026-12-28T00:02:00Z' },
      { op: 'confirmDone', taskId: 'T-1', agentId: 'mese.mrbit', now: '2026-12-28T00:03:00Z' },
    ];
    for (const cmd of cmds) {
      const out = boardApi.executeAndPersistOperation(targetB, live, cmd);
      assert.equal(out.ok, true);
      assert.equal(out.noop, false);
    }
    assert.equal(live.revision, 4);
    const reloaded = boardApi.loadPersistedBoard(targetB, Date.parse('2026-12-28T00:04:00Z'));
    assert.deepEqual(reloaded, live);
    assert.deepEqual(boardApi.validateBoard(reloaded, Date.parse('2026-12-28T00:04:00Z')), []);
    assert.equal(boardApi.replayTaskHistory(reloaded.agents, reloaded.tasks[0], 'mese.mrbit').ok, true);
    const replayed = boardApi.replayCommands(init, cmds);
    assert.equal(
      boardApi.serializeBoardCanonical(replayed, Date.parse('2026-12-28T00:04:00Z')),
      boardApi.serializeBoardCanonical(reloaded, Date.parse('2026-12-28T00:04:00Z')),
      'reloaded persisted board must match command replay byte-for-byte',
    );

    // (f) Simulated disk write failure in executeAndPersistOperation leaves in-memory state,
    // revision, AND persisted file completely unchanged with zero temp-file litter.
    const liveBeforeCrash = JSON.stringify(live);
    const diskBytesBeforeCrash = fs.readFileSync(targetB);
    const diskHashBeforeCrash = sha256Hex(diskBytesBeforeCrash);
    const crashFs = {
      ...fs,
      writeSync: () => { throw new Error('SIMULATED_PERSIST_CRASH'); },
    };
    assert.throws(
      () => boardApi.executeAndPersistOperation(
        targetB,
        live,
        { op: 'claim', taskId: 'T-2', agentId: 'muse.sro', now: '2026-12-28T00:05:00Z', leaseMinutes: 60 },
        { _fs: crashFs },
      ),
      /SIMULATED_PERSIST_CRASH/,
    );
    assert.equal(JSON.stringify(live), liveBeforeCrash, 'in-memory board untouched after persist crash');
    assert.equal(live.revision, 4, 'revision untouched after persist crash');
    assert.equal(sha256Hex(fs.readFileSync(targetB)), diskHashBeforeCrash, 'disk file untouched after persist crash');
    assert.deepEqual(fs.readdirSync(tmp).sort(), ['board-b.json', 'board.json'], 'zero temp-file litter after persist crash');

    // Also confirm CRLF input is parsed identically by strict intake while rejected as non-canonical on disk
    const canonicalStr = boardApi.serializeBoardCanonical(reloaded, Date.parse('2026-12-28T00:04:00Z'));
    const crlfStr = canonicalStr.replace(/\n/g, '\r\n');
    assert.deepEqual(boardApi.parseBoardStrict(crlfStr, Date.parse('2026-12-28T00:04:00Z')), reloaded);
    const crlfPath = path.join(tmp, 'crlf.json');
    fs.writeFileSync(crlfPath, crlfStr, 'utf8');
    assert.throws(
      () => boardApi.loadPersistedBoard(crlfPath, Date.parse('2026-12-28T00:04:00Z')),
      (err) => err && err.code === 'NON_CANONICAL_PERSISTED_BOARD',
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ROUND10-P1B P1-2: final serialized size gate allows exact 1,048,576 bytes, rejects 1,048,577 bytes without clobbering existing file, counts multibyte UTF-8 bytes, and accounts for trailing newline', () => {
  const LIMIT = boardApi.MAX_PERSIST_BYTES;
  assert.equal(LIMIT, 1048576);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-p1b-size-'));
  try {
    const target = path.join(tmp, 'board.json');

    // (c) Exactly 1,048,576 bytes (ASCII, including formatting & trailing LF) succeeds
    const { board: exactBoard, text: exactText } = makeBoardWithExactUtf8Bytes(LIMIT, 'a');
    assert.equal(exactText.endsWith('\n'), true);
    assert.equal(Buffer.byteLength(exactText, 'utf8'), LIMIT);

    const serExact = boardApi.serializeBoardCanonical(exactBoard, NOW);
    assert.equal(Buffer.byteLength(serExact, 'utf8'), LIMIT);
    const metaExact = boardApi.persistBoardAtomic(target, exactBoard, { now: NOW });
    assert.equal(metaExact.ok, true);
    assert.equal(metaExact.bytes, LIMIT);
    assert.equal(fs.statSync(target).size, LIMIT);
    assert.deepEqual(fs.readdirSync(tmp), ['board.json']);
    const reloadedExact = boardApi.loadPersistedBoard(target, NOW);
    assert.equal(Buffer.byteLength(boardApi.serializeBoardCanonical(reloadedExact, NOW), 'utf8'), LIMIT);

    const baselineBytes = fs.readFileSync(target);
    const baselineHash = sha256Hex(baselineBytes);

    // (d) Exactly 1,048,577 bytes (1 byte over, including trailing LF off-by-one check) is rejected
    // BEFORE any temp file or disk write, leaving the pre-existing file byte-for-byte identical.
    const { board: overBoard, text: overText } = makeBoardWithExactUtf8Bytes(LIMIT + 1, 'a');
    assert.equal(overText.endsWith('\n'), true);
    assert.equal(overText.slice(0, -1).length, LIMIT, 'without trailing LF this payload would fit');
    assert.equal(Buffer.byteLength(overText, 'utf8'), LIMIT + 1);

    assert.throws(
      () => boardApi.serializeBoardCanonical(overBoard, NOW),
      (err) => err && err.code === 'MAX_SIZE_EXCEEDED',
    );
    const fsCalls = [];
    const spyFs = {
      ...fs,
      openSync: (...args) => { fsCalls.push('openSync'); return fs.openSync(...args); },
      writeSync: (...args) => { fsCalls.push('writeSync'); return fs.writeSync(...args); },
      renameSync: (...args) => { fsCalls.push('renameSync'); return fs.renameSync(...args); },
      unlinkSync: (...args) => { fsCalls.push('unlinkSync'); return fs.unlinkSync(...args); },
    };
    assert.throws(
      () => boardApi.persistBoardAtomic(target, overBoard, { now: NOW, _fs: spyFs }),
      (err) => err && err.code === 'MAX_SIZE_EXCEEDED',
    );
    assert.deepEqual(fsCalls, [], 'size gate must reject before opening/writing/renaming any temp file');
    assert.equal(sha256Hex(fs.readFileSync(target)), baselineHash, 'existing file hash unchanged');
    assert.equal(Buffer.compare(fs.readFileSync(target), baselineBytes), 0, 'existing file bytes identical');
    assert.deepEqual(fs.readdirSync(tmp), ['board.json'], 'zero temp-file litter');

    // In-memory executeOperation also rejects 1,048,577 bytes without mutation or revision bump
    const opBoard = structuredClone(exactBoard);
    const opBoardBefore = JSON.stringify(opBoard);
    const opRevBefore = opBoard.revision;
    assert.throws(
      () => boardApi.claimTask(opBoard, 'T-1', 'muse.h', NOW, 60),
      (err) => err && err.code === 'MAX_SIZE_EXCEEDED',
    );
    assert.equal(JSON.stringify(opBoard), opBoardBefore);
    assert.equal(opBoard.revision, opRevBefore);

    // (e) Multibyte UTF-8 characters (3-byte '€' / Vietnamese 'ệ' and 4-byte '🚀') are counted
    // in UTF-8 bytes, never JS characters (.length).
    for (const [label, padUnit] of [['3-byte euro', '€'], ['3-byte Vietnamese', 'ệ'], ['4-byte emoji', '🚀']]) {
      const { board: mbExact, text: mbExactText } = makeBoardWithExactUtf8Bytes(LIMIT, padUnit);
      assert.ok(mbExactText.length < LIMIT, `${label}: char length must be strictly below byte limit`);
      assert.equal(Buffer.byteLength(mbExactText, 'utf8'), LIMIT);
      const mbMeta = boardApi.persistBoardAtomic(target, mbExact, { now: NOW });
      assert.equal(mbMeta.bytes, LIMIT, `${label}: exact-limit multibyte board succeeds`);
      const mbHash = sha256Hex(fs.readFileSync(target));

      const { board: mbOver, text: mbOverText } = makeBoardWithExactUtf8Bytes(LIMIT + 1, padUnit);
      assert.ok(mbOverText.length < LIMIT, `${label}: over-limit char length still strictly below byte limit`);
      assert.equal(Buffer.byteLength(mbOverText, 'utf8'), LIMIT + 1);
      assert.throws(
        () => boardApi.persistBoardAtomic(target, mbOver, { now: NOW }),
        (err) => err && err.code === 'MAX_SIZE_EXCEEDED',
        `${label}: 1-byte-over multibyte board must be rejected`,
      );
      assert.equal(sha256Hex(fs.readFileSync(target)), mbHash, `${label}: previous file hash preserved`);
      assert.deepEqual(fs.readdirSync(tmp), ['board.json']);
    }

    // (d2) loadPersistedBoard rejects a 1,048,577-byte file on disk
    fs.writeFileSync(target, overText, 'utf8');
    assert.throws(
      () => boardApi.loadPersistedBoard(target, NOW),
      (err) => err && err.code === 'MAX_SIZE_EXCEEDED',
    );

    // CRLF byte-length check on strict JSON intake: CRLF expands LF lines and pushes boundary over cap
    const crlfBoard = makeBoardWithExactUtf8Bytes(LIMIT, 'a').board;
    const lfText = contract.canonicalJson(crlfBoard, 2) + '\n';
    const crlfText = lfText.replace(/\n/g, '\r\n');
    assert.ok(Buffer.byteLength(crlfText, 'utf8') > LIMIT);
    assert.deepEqual(boardApi.parseBoardStrict(lfText, NOW), crlfBoard);
    assert.throws(
      () => boardApi.parseBoardStrict(crlfText, NOW),
      (err) => err && err.code === 'MAX_SIZE_EXCEEDED',
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// =========================================================================
// ROUND10-P1C: All 6 P1 regression tests
// =========================================================================

test('ROUND10-P1C #1: ordinary operations persist and round-trip cleanly across disk reload, replay, and CRLF intake', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-p1c-ord-'));
  try {
    const file = path.join(tmp, 'board.json');
    const init = makeValidBoard(0);
    init.tasks[0].status = 'backlog';
    boardApi.persistBoardAtomic(file, init, { now: NOW });

    const live = structuredClone(init);
    const ops = [
      { op: 'transition', taskId: 'T-1', agentId: 'mese.mrbit', status: 'ready', now: '2026-12-28T00:00:00Z' },
      { op: 'claim', taskId: 'T-1', agentId: 'muse.h', now: '2026-12-28T00:01:00Z', leaseMinutes: 60 },
      { op: 'heartbeat', agentId: 'muse.h', now: '2026-12-28T00:02:00Z', leaseMinutes: 60 },
      { op: 'transition', taskId: 'T-1', agentId: 'muse.h', status: 'in_progress', now: '2026-12-28T00:03:00Z' },
      { op: 'transition', taskId: 'T-1', agentId: 'muse.h', status: 'blocked', now: '2026-12-28T00:04:00Z' },
      { op: 'transition', taskId: 'T-1', agentId: 'muse.h', status: 'ready', now: '2026-12-28T00:05:00Z' },
      { op: 'claim', taskId: 'T-1', agentId: 'muse.sro', now: '2026-12-28T00:06:00Z', leaseMinutes: 60 },
      { op: 'transition', taskId: 'T-1', agentId: 'muse.sro', status: 'in_progress', now: '2026-12-28T00:07:00Z' },
      { op: 'transition', taskId: 'T-1', agentId: 'muse.sro', status: 'review', handoff: HANDOFF, now: '2026-12-28T00:08:00Z' },
      { op: 'transition', taskId: 'T-1', agentId: 'mese.mrbit', status: 'in_progress', now: '2026-12-28T00:09:00Z', leaseMinutes: 60 },
      { op: 'transition', taskId: 'T-1', agentId: 'muse.sro', status: 'review', handoff: { summary: 'reworked', evidence: 'TAP pass', nextStep: 'lead confirm' }, now: '2026-12-28T00:10:00Z' },
      { op: 'confirmDone', taskId: 'T-1', agentId: 'mese.mrbit', now: '2026-12-28T00:11:00Z' },
    ];
    for (const cmd of ops) {
      const out = boardApi.executeAndPersistOperation(file, live, cmd);
      assert.equal(out.ok, true);
      assert.equal(out.noop, false);
      assert.ok(out.persisted && out.persisted.ok === true);
    }
    const reloaded = boardApi.loadPersistedBoard(file, Date.parse('2026-12-28T00:12:00Z'));
    assert.deepEqual(reloaded, live);
    assert.equal(reloaded.revision, ops.length);
    assert.equal(reloaded.tasks[0].status, 'done');
    assert.equal(reloaded.tasks[0].owner, 'muse.sro');
    assert.equal(reloaded.tasks[0].confirmedBy, 'mese.mrbit');

    const replayed = boardApi.replayCommands(init, ops);
    assert.equal(contract.canonicalJson(replayed), contract.canonicalJson(reloaded));

    // Also verify ordinary operations succeed on valid non-done boards with partial/empty history
    const partialBoard = makeValidBoard(0);
    partialBoard.tasks[0] = {
      ...partialBoard.tasks[0],
      status: 'in_progress',
      owner: 'muse.h',
      leaseUntil: new Date(NOW + 3600000).toISOString(),
      history: [{ at: new Date(NOW - 60000).toISOString(), by: 'muse.h', event: 'in_progress' }],
    };
    assert.deepEqual(boardApi.validateBoard(partialBoard, NOW), []);
    const partialFile = path.join(tmp, 'partial.json');
    boardApi.persistBoardAtomic(partialFile, partialBoard, { now: NOW });
    boardApi.executeAndPersistOperation(partialFile, partialBoard, {
      op: 'transition', taskId: 'T-1', agentId: 'muse.h', status: 'blocked', now: NOW + 1000,
    });
    const reloadedPartial = boardApi.loadPersistedBoard(partialFile, NOW + 2000);
    assert.equal(reloadedPartial.tasks[0].status, 'blocked');
    assert.equal(reloadedPartial.revision, 1);

    // CRLF intake of canonical serialized board parses identically
    const crlfRaw = boardApi.serializeBoardCanonical(reloaded, Date.parse('2026-12-28T00:12:00Z')).replace(/\n/g, '\r\n');
    assert.deepEqual(boardApi.parseBoardStrict(crlfRaw, Date.parse('2026-12-28T00:12:00Z')), reloaded);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ROUND10-P1C #2: review never gets stuck across empty history, partial history, bad handoff, scope conflict, and expired lease; forged done stays rejected', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-p1c-review-'));
  try {
    // (a) review with empty history (like DASH-VALID-01 / reviewNoHist):
    // confirmDone MUST stay rejected, while rework and block->ready->claim->...->done recover cleanly on disk!
    const fileA = path.join(tmp, 'review-empty-hist.json');
    const rEmpty = makeValidBoard(1);
    rEmpty.tasks[0] = {
      ...rEmpty.tasks[0],
      status: 'review',
      owner: 'muse.h',
      leaseUntil: new Date(NOW - 60000).toISOString(),
      handoff: HANDOFF,
      history: [],
    };
    boardApi.persistBoardAtomic(fileA, rEmpty, { now: NOW });

    // Direct confirmDone must still fail closed
    assert.throws(
      () => boardApi.executeAndPersistOperation(fileA, rEmpty, { op: 'confirmDone', taskId: 'T-1', agentId: 'mese.mrbit', now: NOW + 1000 }),
      (err) => err && err.code === 'BOARD_INVARIANT_VIOLATION',
    );
    // Hijack claim must still fail closed with ILLEGAL_CLAIM_REVIEW
    assert.throws(
      () => boardApi.claimTask(rEmpty, 'T-1', 'muse.sro', NOW + 1000, 60),
      (err) => err && err.code === 'ILLEGAL_CLAIM_REVIEW',
    );

    // Path 1: rework retryable state (review -> in_progress)
    const rRework = structuredClone(rEmpty);
    const fileRework = path.join(tmp, 'review-rework.json');
    boardApi.persistBoardAtomic(fileRework, rRework, { now: NOW });
    boardApi.executeAndPersistOperation(fileRework, rRework, {
      op: 'transition', taskId: 'T-1', agentId: 'mese.mrbit', status: 'in_progress', now: NOW + 1000, leaseMinutes: 60,
    });
    assert.equal(boardApi.loadPersistedBoard(fileRework, NOW + 2000).tasks[0].status, 'in_progress');

    // Path 2: full recovery to terminal done (review -> blocked -> ready -> claim -> in_progress -> review -> confirmDone)
    const recoveryOps = [
      { op: 'transition', taskId: 'T-1', agentId: 'mese.mrbit', status: 'blocked', now: NOW + 1000 },
      { op: 'transition', taskId: 'T-1', agentId: 'mese.mrbit', status: 'ready', now: NOW + 2000 },
      { op: 'claim', taskId: 'T-1', agentId: 'muse.sro', now: NOW + 3000, leaseMinutes: 60 },
      { op: 'transition', taskId: 'T-1', agentId: 'muse.sro', status: 'in_progress', now: NOW + 4000 },
      { op: 'transition', taskId: 'T-1', agentId: 'muse.sro', status: 'review', handoff: HANDOFF, now: NOW + 5000 },
      { op: 'confirmDone', taskId: 'T-1', agentId: 'mese.mrbit', now: NOW + 6000 },
    ];
    for (const cmd of recoveryOps) {
      boardApi.executeAndPersistOperation(fileA, rEmpty, cmd);
    }
    const doneLoaded = boardApi.loadPersistedBoard(fileA, NOW + 7000);
    assert.equal(doneLoaded.tasks[0].status, 'done');
    assert.equal(doneLoaded.tasks[0].owner, 'muse.sro');
    assert.deepEqual(boardApi.validateBoard(doneLoaded, NOW + 7000), []);

    // (b) Forged done histories (even after a fake 'ready'!) MUST still be rejected
    const forgedCases = [
      [{ at: '2026-12-28T00:00:00Z', by: 'muse.h', event: 'review' }, { at: '2026-12-28T00:01:00Z', by: 'mese.mrbit', event: 'done' }],
      [{ at: '2026-12-28T00:00:00Z', by: 'muse.h', event: 'in_progress' }, { at: '2026-12-28T00:01:00Z', by: 'muse.h', event: 'review' }, { at: '2026-12-28T00:02:00Z', by: 'mese.mrbit', event: 'done' }],
      [{ at: '2026-12-28T00:00:00Z', by: 'mese.mrbit', event: 'blocked' }, { at: '2026-12-28T00:01:00Z', by: 'mese.mrbit', event: 'ready' }, { at: '2026-12-28T00:02:00Z', by: 'muse.sro', event: 'claim' }, { at: '2026-12-28T00:03:00Z', by: 'muse.sro', event: 'review' }, { at: '2026-12-28T00:04:00Z', by: 'mese.mrbit', event: 'done' }],
      [{ at: '2026-12-28T00:00:00Z', by: 'mese.mrbit', event: 'blocked' }, { at: '2026-12-28T00:01:00Z', by: 'mese.mrbit', event: 'ready' }, { at: '2026-12-28T00:02:00Z', by: 'muse.sro', event: 'claim' }, { at: '2026-12-28T00:03:00Z', by: 'muse.sro', event: 'in_progress' }, { at: '2026-12-28T00:04:00Z', by: 'muse.sro', event: 'review' }, { at: '2026-12-28T00:05:00Z', by: 'mese.mrbit', event: 'done' }, { at: '2026-12-28T00:06:00Z', by: 'mese.mrbit', event: 'done' }],
    ];
    for (const badHist of forgedCases) {
      const fb = makeValidBoard(0);
      fb.tasks[0] = {
        ...fb.tasks[0],
        status: 'done',
        owner: 'muse.sro',
        leaseUntil: null,
        handoff: HANDOFF,
        confirmedBy: 'mese.mrbit',
        confirmedAt: badHist[badHist.length - 1].at,
        selfConfirmed: false,
        history: badHist,
      };
      assert.ok(boardApi.validateBoard(fb, Date.parse('2026-12-28T01:00:00Z')).length > 0, JSON.stringify(badHist));
    }

    // (c) review with incomplete handoff can still be reworked or blocked (never stuck)
    const badHandoffBoard = makeValidBoard(0);
    boardApi.claimTask(badHandoffBoard, 'T-1', 'muse.h', NOW, 60);
    boardApi.transition(badHandoffBoard, 'T-1', 'muse.h', 'in_progress', null, NOW + 1000);
    boardApi.transition(badHandoffBoard, 'T-1', 'muse.h', 'review', HANDOFF, NOW + 2000);
    badHandoffBoard.tasks[0].handoff = { summary: '', evidence: '', nextStep: '' };
    assert.throws(
      () => boardApi.confirmDone(badHandoffBoard, 'T-1', 'mese.mrbit', NOW + 3000),
      (err) => err && err.code === 'MISSING_HANDOFF_FIELD',
    );
    boardApi.transition(badHandoffBoard, 'T-1', 'mese.mrbit', 'in_progress', null, NOW + 3000, 60);
    assert.equal(badHandoffBoard.tasks[0].status, 'in_progress');

    // (d) review with overlapping active task rejects rework (SCOPE_OVERLAP) but can still exit via blocked -> ready
    const clashBoard = makeValidBoard(0);
    boardApi.claimTask(clashBoard, 'T-1', 'muse.h', NOW, 60);
    boardApi.transition(clashBoard, 'T-1', 'muse.h', 'in_progress', null, NOW + 1000);
    boardApi.transition(clashBoard, 'T-1', 'muse.h', 'review', HANDOFF, NOW + 2000);
    clashBoard.tasks[1] = {
      ...clashBoard.tasks[1],
      status: 'in_progress',
      owner: 'muse.sro',
      scope: ['team/README.md'],
      leaseUntil: new Date(NOW + 3600000).toISOString(),
      history: [
        { at: new Date(NOW).toISOString(), by: 'muse.sro', event: 'claim' },
        { at: new Date(NOW + 1000).toISOString(), by: 'muse.sro', event: 'in_progress' },
      ],
    };
    assert.throws(
      () => boardApi.transition(clashBoard, 'T-1', 'mese.mrbit', 'in_progress', null, NOW + 3000, 60),
      (err) => err && err.code === 'SCOPE_OVERLAP',
    );
    boardApi.transition(clashBoard, 'T-1', 'mese.mrbit', 'blocked', null, NOW + 3000);
    boardApi.transition(clashBoard, 'T-1', 'mese.mrbit', 'ready', null, NOW + 4000);
    assert.equal(clashBoard.tasks[0].status, 'ready');
    assert.equal(clashBoard.tasks[0].owner, null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ROUND10-P1C #3: disk stale-revision CAS prevents lost updates and preserves newer on-disk state', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-p1c-cas-'));
  try {
    const file = path.join(tmp, 'board.json');
    const diskInit = makeValidBoard(0);
    boardApi.persistBoardAtomic(file, diskInit, { now: NOW });

    // Simulate two concurrent callers starting from revision 0
    const callerA = structuredClone(diskInit);
    const callerB = structuredClone(diskInit);

    // Caller A commits T-1 -> disk advances to revision 1
    boardApi.executeAndPersistOperation(file, callerA, {
      op: 'claim', taskId: 'T-1', agentId: 'muse.h', now: NOW + 1000, leaseMinutes: 60,
    });
    const newerDiskBytes = fs.readFileSync(file);
    const newerDiskHash = sha256Hex(newerDiskBytes);
    assert.equal(callerA.revision, 1);

    // Caller B (stale revision 0) tries to executeAndPersistOperation for T-2 -> MUST FAIL with STALE_BASE_REVISION
    const staleSnapB = JSON.stringify(callerB);
    assert.throws(
      () => boardApi.executeAndPersistOperation(file, callerB, {
        op: 'claim', taskId: 'T-2', agentId: 'muse.sro', now: NOW + 2000, leaseMinutes: 60,
      }),
      (err) => err && err.code === 'STALE_BASE_REVISION',
    );
    assert.equal(JSON.stringify(callerB), staleSnapB, 'stale caller memory untouched');
    assert.equal(sha256Hex(fs.readFileSync(file)), newerDiskHash, 'newer disk content preserved byte-for-byte');
    assert.deepEqual(fs.readdirSync(tmp), ['board.json'], 'zero temp-file litter');

    // Caller B trying a noop against newer disk revision also fails as stale
    assert.throws(
      () => boardApi.executeAndPersistOperation(file, callerB, {
        op: 'heartbeat', agentId: 'muse.sro', now: NOW + 2500, leaseMinutes: 60,
      }),
      (err) => err && err.code === 'STALE_BASE_REVISION',
    );

    // Direct persistBoardAtomic with lower revision (rev 0 over rev 1) rejected
    assert.throws(
      () => boardApi.persistBoardAtomic(file, callerB, { now: NOW + 3000 }),
      (err) => err && err.code === 'STALE_BASE_REVISION',
    );
    assert.equal(sha256Hex(fs.readFileSync(file)), newerDiskHash);

    // Direct persistBoardAtomic with explicit expectedRevision mismatch (same rev 1 write expecting rev 0) rejected
    const sameRevConflict = makeValidBoard(1);
    assert.throws(
      () => boardApi.persistBoardAtomic(file, sameRevConflict, { now: NOW + 3000, expectedRevision: 0 }),
      (err) => err && err.code === 'STALE_BASE_REVISION',
    );
    assert.equal(sha256Hex(fs.readFileSync(file)), newerDiskHash);

    // Verify newer disk state still has T-1 owned by muse.h and T-2 unclaimed
    const after = boardApi.loadPersistedBoard(file, NOW + 4000);
    assert.equal(after.revision, 1);
    assert.equal(after.tasks[0].owner, 'muse.h');
    assert.equal(after.tasks[1].owner, null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ROUND10-P1C #4: disk/memory atomicity fails closed on both disk-write and in-memory-commit failure injection', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-p1c-atom-'));
  try {
    const file = path.join(tmp, 'board.json');
    const b = makeValidBoard(0);
    boardApi.persistBoardAtomic(file, b, { now: NOW });
    const origDiskBytes = fs.readFileSync(file);
    const origDiskHash = sha256Hex(origDiskBytes);

    // Side 1: Disk-side failure injection (writeSync, fsyncSync EIO, renameSync)
    for (const [label, override] of [
      ['writeSync error', { writeSync: () => { throw new Error('INJ_WRITE_FAIL'); } }],
      ['fsyncSync EIO', { fsyncSync: () => { const e = new Error('INJ_FSYNC_EIO'); e.code = 'EIO'; throw e; } }],
      ['renameSync error', { renameSync: () => { throw new Error('INJ_RENAME_FAIL'); } }],
    ]) {
      const memBefore = JSON.stringify(b);
      assert.throws(
        () => boardApi.executeAndPersistOperation(
          file,
          b,
          { op: 'claim', taskId: 'T-1', agentId: 'muse.h', now: NOW + 1000, leaseMinutes: 60 },
          { _fs: { ...fs, ...override } },
        ),
        /INJ_/,
        label,
      );
      assert.equal(JSON.stringify(b), memBefore, `${label}: memory unchanged`);
      assert.equal(b.revision, 0, `${label}: revision unchanged`);
      assert.equal(sha256Hex(fs.readFileSync(file)), origDiskHash, `${label}: disk unchanged`);
      assert.deepEqual(fs.readdirSync(tmp), ['board.json'], `${label}: zero temp-file litter`);
    }

    // Side 2a: Frozen board / frozen task fails closed BEFORE touching disk
    const frozenBoard = makeValidBoard(0);
    Object.freeze(frozenBoard);
    assert.throws(
      () => boardApi.executeAndPersistOperation(file, frozenBoard, {
        op: 'claim', taskId: 'T-1', agentId: 'muse.h', now: NOW + 1000, leaseMinutes: 60,
      }),
      (err) => err && err.code === 'IMMUTABLE_BOARD_STATE',
    );
    assert.equal(sha256Hex(fs.readFileSync(file)), origDiskHash);
    assert.deepEqual(fs.readdirSync(tmp), ['board.json']);

    // Side 2b: In-memory commit throws AFTER persistBoardAtomic succeeded (throwing setter on revision)
    // Disk MUST be atomically rolled back to exact original bytes AND task must NOT remain half-mutated!
    const throwingRevBoard = makeValidBoard(0);
    let revVal = 0;
    Object.defineProperty(throwingRevBoard, 'revision', {
      enumerable: true,
      configurable: true,
      get() { return revVal; },
      set(v) {
        if (v === 1) throw new Error('INJ_MEM_COMMIT_FAIL');
        revVal = v;
      },
    });
    const origTaskSnap = JSON.stringify(throwingRevBoard.tasks[0]);
    assert.throws(
      () => boardApi.executeAndPersistOperation(file, throwingRevBoard, {
        op: 'claim', taskId: 'T-1', agentId: 'muse.h', now: NOW + 1000, leaseMinutes: 60,
      }),
      /INJ_MEM_COMMIT_FAIL/,
    );
    assert.equal(throwingRevBoard.revision, 0, 'in-memory revision stays 0');
    assert.equal(JSON.stringify(throwingRevBoard.tasks[0]), origTaskSnap, 'in-memory task rolled back cleanly');
    assert.equal(sha256Hex(fs.readFileSync(file)), origDiskHash, 'disk rolled back byte-for-byte after mem commit failure');
    assert.deepEqual(fs.readdirSync(tmp), ['board.json'], 'zero temp-file litter after rollback');

    // Side 2c: Non-existent target file removed if in-memory commit fails after creating it
    const newFile = path.join(tmp, 'brand-new.json');
    assert.throws(
      () => boardApi.executeAndPersistOperation(newFile, throwingRevBoard, {
        op: 'claim', taskId: 'T-1', agentId: 'muse.h', now: NOW + 1000, leaseMinutes: 60,
      }),
      /INJ_MEM_COMMIT_FAIL/,
    );
    assert.equal(fs.existsSync(newFile), false, 'newly created disk file removed on mem commit failure');
    assert.equal(JSON.stringify(throwingRevBoard.tasks[0]), origTaskSnap);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ROUND10-P1C #6: mutation runner rejects M06-style mutant as invalid if its test lacks an explicit err.code assertion', () => {
  const fixtureDir = makeCandidateFixture();
  try {
    const testPath = path.join(fixtureDir, 'tests/team-board.test.cjs');
    // Replace err.code check with regex-only check inside isolated fixture copy
    const weakenedTest = fs.readFileSync(testPath, 'utf8').replace(
      "err && err.code === 'ILLEGAL_CLAIM_STATUS' && /cannot be claimed.*blocked/.test(err.message)",
      '/cannot be claimed.*blocked/',
    );
    assert.ok(!weakenedTest.includes("err.code === 'ILLEGAL_CLAIM_STATUS'"));
    fs.writeFileSync(testPath, weakenedTest, 'utf8');

    const { MUTATIONS } = require('../team/mutations/definitions.cjs');
    const m06 = MUTATIONS.find((m) => m.id === 'M06');
    assert.equal(m06.expectedErrorCode, 'ILLEGAL_CLAIM_STATUS');

    const summary = runAllMutations(fixtureDir, {
      mutations: [m06],
      allowCustomCount: true,
    });
    assert.equal(summary.killed, 0, 'regex-only assertion must NOT earn killed credit for M06');
    assert.equal(summary.invalid, 1);
    assert.equal(summary.mutations[0].reason, 'MISSING_ERR_CODE_ASSERTION');
  } finally {
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  }
});
