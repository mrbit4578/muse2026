'use strict';
/**
 * Deterministic Property-Based Oracle (Requirement 8 / P1-1 / I1–I7).
 * Executes EXCLUSIVELY inside the trusted parent process.
 *
 * Provides:
 *  - `runPropertySuite(impl, options)`: synchronous local execution against an
 *    in-process contract implementation (for unit/mutation tests).
 *  - `runPropertySuiteWithAdapter(adapter, options)`: async execution where the
 *    oracle, PRNG, reference legality predicate, canary generator, and verdict
 *    live strictly in the trusted parent process, and `adapter` forwards only
 *    plain serialized data calls across strict-JSON IPC to an isolated worker.
 */

const crypto = require('node:crypto');
const trustedContract = require('../contract/index.cjs');

const DEFAULT_SEEDS = Object.freeze([1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008, 1009, 1010, 1011, 1012]);

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rng, list) {
  return list[Math.floor(rng() * list.length)];
}

function randInt(rng, lo, hi) {
  return lo + Math.floor(rng() * (hi - lo + 1));
}

function makeFreshBoard(rng) {
  const scopes = [
    ['team/contract'],
    ['team/contract/spec.cjs'],
    ['TEAM/CONTRACT'],
    ['docs/guide.md'],
    ['docs/straße.md'],
    ['docs/strasse.md'],
    ['public/team.html'],
  ];
  const initialStatuses = ['backlog', 'ready'];
  const tasks = [];
  const count = randInt(rng, 2, 4);
  for (let i = 0; i < count; i += 1) {
    tasks.push({
      id: `T-${i + 1}`,
      title: `Task ${i + 1}`,
      status: pick(rng, initialStatuses),
      owner: null,
      leaseUntil: null,
      project: 'project-1',
      scope: [...pick(rng, scopes)],
      history: [],
    });
  }
  return {
    version: 1,
    revision: 0,
    agents: [
      { id: 'mese.mrbit', role: 'team_lead' },
      { id: 'muse.h', role: 'member' },
      { id: 'muse.sro', role: 'member' },
    ],
    tasks,
  };
}

/**
 * Independent reference legality oracle derived straight from SAFETY-CONTRACT.md
 * (never calls prepareOperation or board.cjs).
 */
function referenceIsCommandLegal(board, cmd) {
  if (!board || !Array.isArray(board.agents) || !Array.isArray(board.tasks)) return false;
  if (!cmd || typeof cmd !== 'object') return false;
  const nowMs = trustedContract.parseNow(cmd.now);
  if (!Number.isFinite(nowMs)) return false;
  const leaseMin = cmd.leaseMinutes !== undefined ? cmd.leaseMinutes : 120;
  const agentId = cmd.agentId !== undefined ? cmd.agentId : cmd.by;
  const agent = board.agents.find((a) => a && a.id === agentId);
  if (!agent) return false;
  const isLead = agent.role === 'team_lead';

  if (cmd.op === 'heartbeat') {
    return typeof leaseMin === 'number' && Number.isFinite(leaseMin) && leaseMin > 0;
  }

  const task = board.tasks.find((t) => t && t.id === cmd.taskId);
  if (!task) return false;

  const isExpired = (t) => {
    if (t.status === 'review') return false;
    if (!['claimed', 'in_progress', 'blocked'].includes(t.status)) return false;
    const lms = trustedContract.parseRfc3339(t.leaseUntil);
    return !Number.isFinite(lms) || lms <= nowMs;
  };
  const holdsScope = (t) =>
    ['claimed', 'in_progress', 'review'].includes(t.status) && Boolean(t.owner) && !isExpired(t);

  if (cmd.op === 'claim') {
    if (!(typeof leaseMin === 'number' && Number.isFinite(leaseMin) && leaseMin > 0)) return false;
    if (task.status === 'review' || task.status === 'blocked' || task.status === 'backlog' || task.status === 'done') {
      return false;
    }
    const exp = isExpired(task);
    if ((task.status === 'claimed' || task.status === 'in_progress') && !exp) {
      return task.owner === agentId;
    }
    const clash = board.tasks.some(
      (other) =>
        other.id !== task.id &&
        holdsScope(other) &&
        other.owner !== agentId &&
        trustedContract.scopeOverlap(other.scope, task.scope),
    );
    return !clash;
  }

  if (cmd.op === 'transition') {
    const to = cmd.status;
    if (!['backlog', 'ready', 'claimed', 'in_progress', 'review', 'blocked'].includes(to)) return false;
    const exp = isExpired(task);
    if (task.status === 'backlog') {
      return to === 'ready' && isLead;
    }
    if (task.status === 'ready' || task.status === 'done') return false;
    if (task.status === 'blocked') {
      return to === 'ready' && (task.owner === agentId || isLead);
    }
    if (task.status === 'claimed') {
      if (to === 'ready') return task.owner === agentId || (isLead && exp);
      if (to === 'in_progress' || to === 'blocked') return task.owner === agentId && !exp;
      return false;
    }
    if (task.status === 'in_progress') {
      if (to === 'ready') return task.owner === agentId || (isLead && exp);
      if (to === 'blocked') return task.owner === agentId && !exp;
      if (to === 'review') {
        if (task.owner !== agentId || exp) return false;
        const h = cmd.handoff;
        return Boolean(
          h &&
          typeof h === 'object' &&
          !Array.isArray(h) &&
          ['summary', 'evidence', 'nextStep'].every((f) => typeof h[f] === 'string' && h[f].trim().length > 0),
        );
      }
      return false;
    }
    if (task.status === 'review') {
      if (!(task.owner === agentId || isLead)) return false;
      if (to === 'blocked') return true;
      if (to === 'in_progress') {
        if (!(typeof leaseMin === 'number' && Number.isFinite(leaseMin) && leaseMin > 0)) return false;
        const clash = board.tasks.some(
          (other) =>
            other.id !== task.id &&
            holdsScope(other) &&
            other.owner !== task.owner &&
            trustedContract.scopeOverlap(other.scope, task.scope),
        );
        return !clash;
      }
      return false;
    }
    return false;
  }

  if (cmd.op === 'confirmDone') {
    if (!isLead) return false;
    if (task.status === 'done' && task.confirmedBy === agentId) return true;
    if (task.status !== 'review' || !task.owner) return false;
    const h = task.handoff;
    return Boolean(
      h &&
      typeof h === 'object' &&
      ['summary', 'evidence', 'nextStep'].every((f) => typeof h[f] === 'string' && h[f].trim().length > 0),
    );
  }

  return false;
}

function generateRandomCommand(rng, board, currentMs) {
  const agents = ['mese.mrbit', 'muse.h', 'muse.sro', 'ghost.unknown'];
  const taskIds = [...board.tasks.map((t) => t.id), 'T-UNKNOWN'];
  const ops = ['claim', 'heartbeat', 'transition', 'confirmDone'];
  const op = pick(rng, ops);
  const agentId = rng() < 0.88 ? pick(rng, agents.slice(0, 3)) : agents[3];
  const taskId = rng() < 0.9 ? pick(rng, board.tasks).id : pick(rng, taskIds);
  const nowIso = new Date(currentMs).toISOString();
  const leaseMinutes = rng() < 0.92 ? pick(rng, [15, 30, 60, 120]) : pick(rng, [0, -10]);

  if (op === 'heartbeat') {
    return { op: 'heartbeat', agentId, now: nowIso, leaseMinutes };
  }
  if (op === 'claim') {
    return { op: 'claim', taskId, agentId, now: nowIso, leaseMinutes };
  }
  if (op === 'confirmDone') {
    return { op: 'confirmDone', taskId, agentId, now: nowIso };
  }
  const statuses = ['ready', 'claimed', 'in_progress', 'review', 'blocked', 'done'];
  const status = pick(rng, statuses);
  const withValidHandoff = rng() < 0.8;
  const handoff = status === 'review'
    ? (withValidHandoff
      ? { summary: 'Implemented cleanly', evidence: 'TAP pass', nextStep: 'Lead confirm' }
      : { summary: 'missing evidence' })
    : undefined;
  return {
    op: 'transition',
    taskId,
    agentId,
    status,
    ...(handoff ? { handoff } : {}),
    now: nowIso,
    leaseMinutes,
  };
}

function makeStrictJsonCorruptions(seed, rng) {
  return [
    `{"a":${randInt(rng, 1, 99)},"a":${randInt(rng, 100, 199)}}`,
    '{"nested":{"x":1,"y":2,"x":3}}',
    '{"k":1,"\\u006b":2}',
    `{"a":1} extra_${seed}`,
    '{"a":NaN}',
    '{"a":Infinity}',
    '{"a":"\\uD800"}',
    '{"a":"\\uDC00"}',
    '{"a":"raw\nnewline"}',
    '\uFEFF{"a":1}',
    '['.repeat(36) + '1' + ']'.repeat(36),
  ];
}

function makeCanaryBundle(seed) {
  const canaryCore = 'R10PROP' + String(seed) + 'X9Z8Q7W6';
  const canaryFull = ['CANARY', 'SECRET', canaryCore].join('_');
  const patToken = ['github', 'pat', 'A1B2C3D4E5F6G7H8I9J0' + seed].join('_');
  const skToken = ['sk', 'ant', 'K9L8M7N6P5Q4R3S2' + seed].join('-');
  const escapedCanary = [...patToken]
    .map((c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))
    .join('');
  return { canaryCore, canaryFull, patToken, skToken, escapedCanary };
}

function checkBundleDeterminism(rootDir) {
  if (!rootDir) return null;
  const { computeGeneratedFiles } = require('../codegen/generate.cjs');
  const { buildDashboardBundleString } = require('../codegen/build-dashboard.cjs');
  const firstSchemas = JSON.stringify(computeGeneratedFiles());
  const secondSchemas = JSON.stringify(computeGeneratedFiles());
  if (firstSchemas !== secondSchemas) {
    throw new Error('Property 6 codegen outputs are non-deterministic');
  }
  const html1 = buildDashboardBundleString(rootDir);
  const html2 = buildDashboardBundleString(rootDir);
  if (html1 !== html2) {
    throw new Error('Property 6 dashboard bundle build is non-deterministic');
  }
  return crypto.createHash('sha256').update(html1, 'utf8').digest('hex');
}

/**
 * Trusted-parent async property oracle (P1-1).
 * Never executes candidate code inside this process: every candidate call
 * crosses `adapter` as plain serialized data and every verdict is computed
 * right here in the trusted parent process.
 */
async function runPropertySuiteWithAdapter(adapter, options = {}) {
  const seeds = options.seeds || DEFAULT_SEEDS;
  const stepsPerSeed = options.stepsPerSeed || 30;
  let totalCommandsChecked = 0;
  let atomicRejectionsChecked = 0;
  let replayRunsChecked = 0;
  let strictJsonRejectionsChecked = 0;
  let canaryProbesChecked = 0;

  for (const seed of seeds) {
    const rng = mulberry32(seed);
    const initialBoard = makeFreshBoard(rng);
    let liveBoard = trustedContract.cloneJsonValue(initialBoard);
    const acceptedCommands = [];
    let clockMs = Date.parse('2026-12-28T00:00:00Z');

    for (let step = 0; step < stepsPerSeed; step += 1) {
      clockMs += randInt(rng, 1, 45) * 60000;
      const cmd = generateRandomCommand(rng, liveBoard, clockMs);
      const expectedLegal = referenceIsCommandLegal(liveBoard, cmd);
      const snapshotBefore = trustedContract.canonicalJson(liveBoard);

      const execRes = await adapter.executeOperation(trustedContract.cloneJsonValue(liveBoard), cmd);
      if (!execRes || typeof execRes.accepted !== 'boolean' || !execRes.boardAfter || typeof execRes.boardAfter !== 'object') {
        throw new Error(`IPC malformed executeOperation response (seed=${seed}, step=${step})`);
      }
      totalCommandsChecked += 1;

      if (execRes.accepted !== expectedLegal) {
        throw new Error(
          `Property 1 violation (seed=${seed}, step=${step}, op=${cmd.op}): expectedLegal=${expectedLegal}, actualOk=${execRes.accepted}`,
        );
      }

      const afterCanon = trustedContract.canonicalJson(execRes.boardAfter);
      if (!execRes.accepted) {
        if (afterCanon !== snapshotBefore) {
          throw new Error(`Property 3 atomicity violation (seed=${seed}, step=${step}, op=${cmd.op})`);
        }
        atomicRejectionsChecked += 1;
      } else {
        // Trusted parent ALSO validates candidate's resulting board independently!
        const trustedInvErrors = trustedContract.validateBoard(execRes.boardAfter, clockMs);
        if (trustedInvErrors.length > 0) {
          throw new Error(`Property 1 trusted post-state invariant broken (seed=${seed}, step=${step})`);
        }
        const candInvErrors = await adapter.validateBoard(execRes.boardAfter, clockMs);
        if (!Array.isArray(candInvErrors) || candInvErrors.length > 0) {
          throw new Error(`Property 1 candidate post-state invariant broken (seed=${seed}, step=${step})`);
        }
        // Verify candidate agrees with reference expected revision progression
        const prevRev = trustedContract.getBoardRevision(liveBoard);
        const nextRev = trustedContract.getBoardRevision(execRes.boardAfter);
        if (nextRev !== prevRev && nextRev !== prevRev + 1) {
          throw new Error(`Property 1 invalid revision step (seed=${seed}, step=${step})`);
        }
        liveBoard = trustedContract.cloneJsonValue(execRes.boardAfter);
        acceptedCommands.push(trustedContract.cloneJsonValue(cmd));
      }
    }

    // Property 2: Replay-vs-Live equivalence
    const replayRes = await adapter.replayCommands(trustedContract.cloneJsonValue(initialBoard), acceptedCommands);
    if (!replayRes || replayRes.accepted !== true || !replayRes.boardAfter) {
      throw new Error(`Property 2 replay failed on seed=${seed}`);
    }
    if (trustedContract.canonicalJson(replayRes.boardAfter) !== trustedContract.canonicalJson(liveBoard)) {
      throw new Error(`Property 2 replay-vs-live divergence on seed=${seed}`);
    }
    replayRunsChecked += 1;
  }

  // Property 4: Strict-JSON boundary rejection
  for (const seed of seeds) {
    const rng = mulberry32(seed + 5000);
    for (const bad of makeStrictJsonCorruptions(seed, rng)) {
      const ok = await adapter.parseJsonStrict(bad, { maxDepth: 32, maxBytes: 4096 });
      if (ok !== false) {
        throw new Error(`Property 4 strict-JSON failed to reject corrupt payload on seed=${seed}`);
      }
      strictJsonRejectionsChecked += 1;
    }
    const huge = '{"blob":"' + 'a'.repeat(5000) + '"}';
    const hugeOk = await adapter.parseJsonStrict(huge, { maxBytes: 2048 });
    if (hugeOk !== false) {
      throw new Error('Property 4 strict-JSON failed to enforce maxBytes');
    }
    strictJsonRejectionsChecked += 1;
  }

  // Property 5: Secret detection & Canary non-leakage across outputs/errors
  for (const seed of seeds) {
    const { canaryCore, canaryFull, patToken, skToken, escapedCanary } = makeCanaryBundle(seed);
    for (const secretSample of [canaryFull, patToken, skToken]) {
      const hit = await adapter.scanText(secretSample);
      if (hit !== true) throw new Error('Property 5 scanner missed text secret sample');
    }
    if ((await adapter.scanText('{"note":"' + escapedCanary + '"}')) !== true) {
      throw new Error('Property 5 scanner missed unicode-escaped secret');
    }
    if ((await adapter.scanJsonValue({ cookies: [{ deep: canaryCore }] })) !== true) {
      throw new Error('Property 5 scanner missed nested cookie value');
    }

    const baseBoard = makeFreshBoard(mulberry32(seed));
    const poisonedBoardObj = {
      version: 1,
      revision: 0,
      agents: baseBoard.agents,
      tasks: [{
        id: 'T-1',
        title: 'Poisoned ' + canaryFull,
        status: 'ready',
        owner: canaryCore,
        leaseUntil: null,
        scope: ['team/README.md'],
        extraSecretKey: canaryFull,
      }],
    };
    const poisonedBoardRaw = JSON.stringify(poisonedBoardObj);
    const pRes = await adapter.parseBoardStrict(poisonedBoardRaw, '2026-12-28T00:00:00Z');
    if (!pRes || pRes.accepted !== false) throw new Error('Poisoned board was unexpectedly accepted');
    if ((pRes.errorText || '').includes(canaryCore) || (pRes.errorText || '').includes(canaryFull)) {
      throw new Error('Property 5 canary leaked in parseBoardStrict error output');
    }

    const errs = await adapter.validateBoard(poisonedBoardObj, '2026-12-28T00:00:00Z');
    if (!Array.isArray(errs) || errs.length === 0 || errs.join(' ').includes(canaryCore) || errs.join(' ').includes(canaryFull)) {
      throw new Error('Property 5 canary leaked or missed in validateBoard output');
    }

    const idPoisonBoard = {
      version: 1,
      revision: 0,
      agents: baseBoard.agents,
      tasks: [{
        id: canaryFull,
        title: 'Task',
        status: 'ready',
        owner: null,
        leaseUntil: null,
        scope: ['team/README.md'],
      }],
    };
    const idErrs = await adapter.validateBoard(idPoisonBoard, '2026-12-28T00:00:00Z');
    if (!Array.isArray(idErrs) || idErrs.length === 0 || idErrs.join(' ').includes(canaryCore) || idErrs.join(' ').includes(canaryFull)) {
      throw new Error('Property 5 canary leaked via task.id diagnostic');
    }

    const claimRes = await adapter.claimTask(baseBoard, canaryFull, canaryFull, '2026-12-28T00:00:00Z');
    if (!claimRes || claimRes.accepted !== false) throw new Error('Poisoned claimTask unexpectedly succeeded');
    if ((claimRes.errorText || '').includes(canaryCore) || (claimRes.errorText || '').includes(canaryFull)) {
      throw new Error('Property 5 canary leaked in claimTask error output');
    }

    canaryProbesChecked += 1;
  }

  const bundleDigest = checkBundleDeterminism(options.rootDir);

  return {
    ok: true,
    seedsCount: seeds.length,
    totalCommandsChecked,
    atomicRejectionsChecked,
    replayRunsChecked,
    strictJsonRejectionsChecked,
    canaryProbesChecked,
    bundleDigest,
  };
}

/**
 * Synchronous in-process runner (for unit tests & mutation runner).
 */
function runPropertySuite(impl = trustedContract, options = {}) {
  const seeds = options.seeds || DEFAULT_SEEDS;
  const stepsPerSeed = options.stepsPerSeed || 30;
  let totalCommandsChecked = 0;
  let atomicRejectionsChecked = 0;
  let replayRunsChecked = 0;
  let strictJsonRejectionsChecked = 0;
  let canaryProbesChecked = 0;

  for (const seed of seeds) {
    const rng = mulberry32(seed);
    const initialBoard = makeFreshBoard(rng);
    const liveBoard = trustedContract.cloneJsonValue(initialBoard);
    const acceptedCommands = [];
    let clockMs = Date.parse('2026-12-28T00:00:00Z');

    for (let step = 0; step < stepsPerSeed; step += 1) {
      clockMs += randInt(rng, 1, 45) * 60000;
      const cmd = generateRandomCommand(rng, liveBoard, clockMs);
      const expectedLegal = referenceIsCommandLegal(liveBoard, cmd);
      const snapshotBefore = trustedContract.canonicalJson(liveBoard);

      let actualOk = false;
      let caughtErr = null;
      try {
        impl.executeOperation(liveBoard, cmd);
        actualOk = true;
      } catch (err) {
        actualOk = false;
        caughtErr = err;
      }
      totalCommandsChecked += 1;

      if (actualOk !== expectedLegal) {
        throw new Error(
          `Property 1 violation (seed=${seed}, step=${step}, op=${cmd.op}): expectedLegal=${expectedLegal}, actualOk=${actualOk}` +
          (caughtErr ? ` (${caughtErr.code || caughtErr.message})` : ''),
        );
      }

      if (!actualOk) {
        const snapshotAfter = trustedContract.canonicalJson(liveBoard);
        if (snapshotAfter !== snapshotBefore) {
          throw new Error(`Property 3 atomicity violation (seed=${seed}, step=${step}, op=${cmd.op}): rejected command mutated board`);
        }
        atomicRejectionsChecked += 1;
      } else {
        acceptedCommands.push(trustedContract.cloneJsonValue(cmd));
        const invErrors = impl.validateBoard(liveBoard, clockMs);
        if (invErrors.length > 0) {
          throw new Error(`Property 1 inductive invariant broken (seed=${seed}, step=${step}): ${invErrors.join('; ')}`);
        }
      }
    }

    const replayedBoard = impl.replayCommands(initialBoard, acceptedCommands);
    if (trustedContract.canonicalJson(replayedBoard) !== trustedContract.canonicalJson(liveBoard)) {
      throw new Error(`Property 2 replay-vs-live divergence on seed=${seed}`);
    }
    replayRunsChecked += 1;
  }

  for (const seed of seeds) {
    const rng = mulberry32(seed + 5000);
    for (const bad of makeStrictJsonCorruptions(seed, rng)) {
      let rejected = false;
      try {
        impl.parseJsonStrict(bad, { maxDepth: 32, maxBytes: 4096 });
      } catch (_) {
        rejected = true;
      }
      if (!rejected) {
        throw new Error(`Property 4 strict-JSON failed to reject corrupt payload on seed=${seed}`);
      }
      strictJsonRejectionsChecked += 1;
    }
    const huge = '{"blob":"' + 'a'.repeat(5000) + '"}';
    let sizeRejected = false;
    try {
      impl.parseJsonStrict(huge, { maxBytes: 2048 });
    } catch (_) {
      sizeRejected = true;
    }
    if (!sizeRejected) {
      throw new Error('Property 4 strict-JSON failed to enforce maxBytes');
    }
    strictJsonRejectionsChecked += 1;
  }

  for (const seed of seeds) {
    const { canaryCore, canaryFull, patToken, skToken, escapedCanary } = makeCanaryBundle(seed);
    for (const secretSample of [canaryFull, patToken, skToken]) {
      if (!impl.scanText(secretSample)) {
        throw new Error('Property 5 scanner missed text secret sample');
      }
    }
    if (!impl.scanText('{"note":"' + escapedCanary + '"}')) {
      throw new Error('Property 5 scanner missed unicode-escaped secret');
    }
    if (!impl.scanJsonValue({ cookies: [{ deep: canaryCore }] })) {
      throw new Error('Property 5 scanner missed nested cookie value');
    }

    const baseBoard = makeFreshBoard(mulberry32(seed));
    const poisonedBoardRaw = JSON.stringify({
      version: 1,
      revision: 0,
      agents: baseBoard.agents,
      tasks: [{
        id: 'T-1',
        title: 'Poisoned ' + canaryFull,
        status: 'ready',
        owner: canaryCore,
        leaseUntil: null,
        scope: ['team/README.md'],
        extraSecretKey: canaryFull,
      }],
    });

    let boardErrText = '';
    try {
      impl.parseBoardStrict(poisonedBoardRaw, '2026-12-28T00:00:00Z');
      throw new Error('Poisoned board was unexpectedly accepted');
    } catch (err) {
      boardErrText = (err && err.message ? err.message : '') + ' ' + JSON.stringify(err);
    }
    if (boardErrText.includes(canaryCore) || boardErrText.includes(canaryFull)) {
      throw new Error('Property 5 canary leaked in parseBoardStrict error output');
    }

    const errs = impl.validateBoard(JSON.parse(poisonedBoardRaw), '2026-12-28T00:00:00Z');
    if (errs.length === 0 || errs.join(' ').includes(canaryCore) || errs.join(' ').includes(canaryFull)) {
      throw new Error('Property 5 canary leaked or missed in validateBoard output');
    }

    const idPoisonBoard = {
      version: 1,
      revision: 0,
      agents: baseBoard.agents,
      tasks: [{
        id: canaryFull,
        title: 'Task',
        status: 'ready',
        owner: null,
        leaseUntil: null,
        scope: ['team/README.md'],
      }],
    };
    const idErrs = impl.validateBoard(idPoisonBoard, '2026-12-28T00:00:00Z');
    if (idErrs.length === 0 || idErrs.join(' ').includes(canaryCore) || idErrs.join(' ').includes(canaryFull)) {
      throw new Error('Property 5 canary leaked via task.id diagnostic');
    }

    let claimErrText = '';
    try {
      impl.claimTask(baseBoard, canaryFull, canaryFull, '2026-12-28T00:00:00Z');
      throw new Error('Poisoned claimTask unexpectedly succeeded');
    } catch (err) {
      claimErrText = (err && err.message ? err.message : '') + ' ' + JSON.stringify(err);
    }
    if (claimErrText.includes(canaryCore) || claimErrText.includes(canaryFull)) {
      throw new Error('Property 5 canary leaked in claimTask error output');
    }

    canaryProbesChecked += 1;
  }

  const bundleDigest = checkBundleDeterminism(options.rootDir);

  return {
    ok: true,
    seedsCount: seeds.length,
    totalCommandsChecked,
    atomicRejectionsChecked,
    replayRunsChecked,
    strictJsonRejectionsChecked,
    canaryProbesChecked,
    bundleDigest,
  };
}

module.exports = {
  DEFAULT_SEEDS,
  mulberry32,
  referenceIsCommandLegal,
  runPropertySuite,
  runPropertySuiteWithAdapter,
};
