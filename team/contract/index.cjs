'use strict';
/**
 * Shared Team Contract Enforcement Engine (Requirements 2, 3, 4, 5, 6 / I1–I6).
 * Single source of truth consumed thinly by:
 *  - team/lib/board.cjs (core board library)
 *  - team/dashboard/client.cjs -> public/team.html & dist/team.html (dashboard)
 *  - trusted-harness/run-harness.cjs & verify-events.cjs (authoritative harness)
 *  - team/team-gate.cjs (local/CI gate wrapper)
 *
 * Pure ECMAScript (zero I/O, browser-, vm-, and Node-safe).
 */

const spec = require('./spec.cjs');
const {
  ContractError,
  hasLoneSurrogate,
  utf8ByteLength,
  defineOwnField,
  parseJsonStrict,
  canonicalJson,
  cloneJsonValue,
} = require('./strict-json.cjs');
const {
  canonicalScopeEntry,
  scopeKey,
  scopeKeys,
  scopeOverlap,
  parseRfc3339,
  parseNow,
  validNow,
  validLeaseMinutes,
} = require('./primitives.cjs');
const {
  scanTextDetailed,
  scanText,
  scanJsonValueDetailed,
  scanJsonValue,
  scanRawContentDetailed,
  safeDiagnosticId,
} = require('./secret-scan.cjs');
const compiled = require('./compiled-validators.gen.cjs');

const ACTIVE_SET = new Set(spec.ACTIVE_STATUSES);
const HEARTBEAT_SET = new Set(spec.HEARTBEAT_STATUSES);
const LEASE_WATCH_SET = new Set(spec.LEASE_WATCH_STATUSES);
const HISTORY_EVENT_SET = new Set(spec.HISTORY_EVENTS);
const AGENT_ID_RE = new RegExp(spec.PATTERNS.agentId, 'u');
const LEASE_WARN_MS = 15 * 60 * 1000;

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function leaseExpired(task, now) {
  if (!task || task.status === 'review' || (!ACTIVE_SET.has(task.status) && task.status !== 'blocked')) {
    return false;
  }
  if (typeof task.leaseUntil !== 'string') return true;
  const ts = parseRfc3339(task.leaseUntil);
  const nowMs = parseNow(now);
  return !Number.isFinite(ts) || !Number.isFinite(nowMs) || ts <= nowMs;
}

function reservesScope(task, now) {
  return Boolean(task && ACTIVE_SET.has(task.status) && task.owner && !leaseExpired(task, now));
}

function requireBoard(board) {
  if (!isPlainObject(board) || !Array.isArray(board.agents) || !Array.isArray(board.tasks)) {
    throw new ContractError('INVALID_BOARD', 'contract', 'board', 'board must have agents[] and tasks[]');
  }
}

function getBoardRevision(board) {
  requireBoard(board);
  if (!Object.prototype.hasOwnProperty.call(board, 'revision') || board.revision === undefined) {
    return 0;
  }
  const rev = board.revision;
  if (typeof rev !== 'number' || !Number.isSafeInteger(rev) || rev < 0) {
    throw new ContractError(
      'INVALID_REVISION',
      'contract',
      'board.revision',
      'board.revision must be a non-negative integer',
    );
  }
  return rev;
}

function requireExactlyOneLead(agents, contextLabel) {
  const field = contextLabel || 'board.agents';
  if (!Array.isArray(agents)) {
    throw new ContractError('INVALID_LEAD_COUNT', 'contract', field, 'exactly one team_lead required, got 0');
  }
  const leads = [];
  for (let i = 0; i < agents.length; i += 1) {
    const a = agents[i];
    if (isPlainObject(a) && a.role === 'team_lead') {
      leads.push(a);
    }
  }
  if (leads.length !== 1) {
    throw new ContractError(
      'INVALID_LEAD_COUNT',
      'contract',
      field,
      `exactly one team_lead required, got ${leads.length}`,
    );
  }
  const lead = leads[0];
  if (typeof lead.id !== 'string' || !AGENT_ID_RE.test(lead.id) || hasLoneSurrogate(lead.id)) {
    throw new ContractError('INVALID_LEAD_ID', 'contract', field, 'team_lead id is invalid');
  }
  const sameIdCount = agents.filter((a) => isPlainObject(a) && a.id === lead.id).length;
  if (sameIdCount !== 1) {
    throw new ContractError(
      'DUPLICATE_LEAD_ID',
      'contract',
      field,
      'duplicate agent entry for team_lead id',
    );
  }
  return lead.id;
}

function requireAgent(board, agentId) {
  if (typeof agentId !== 'string' || !AGENT_ID_RE.test(agentId)) {
    throw new ContractError('UNKNOWN_AGENT', 'contract', 'agentId', 'unknown agent: ' + safeDiagnosticId(agentId));
  }
  const agent = board.agents.find((a) => a && a.id === agentId);
  if (!agent) {
    throw new ContractError('UNKNOWN_AGENT', 'contract', 'agentId', 'unknown agent: ' + safeDiagnosticId(agentId));
  }
  return agent;
}

function checkValidHandoffFields(handoff, phaseLabel) {
  if (!isPlainObject(handoff)) {
    throw new ContractError('INVALID_HANDOFF', 'contract', 'task.handoff', `handoff.summary required before ${phaseLabel}`);
  }
  const struct = compiled.validateHandoffStruct(handoff);
  if (!struct.ok) {
    throw new ContractError(struct.code, 'contract', struct.field, `handoff invalid (${struct.code})`);
  }
  for (const field of spec.HANDOFF_REQUIRED_FIELDS) {
    if (typeof handoff[field] !== 'string' || !handoff[field].trim()) {
      throw new ContractError('MISSING_HANDOFF_FIELD', 'contract', `handoff.${field}`, `handoff.${field} required before ${phaseLabel}`);
    }
  }
}

/**
 * Step 1 of Atomic Pipeline: prepareOperation (zero mutation of `board`).
 */
function prepareOperation(board, command, options) {
  const opts = options || {};
  requireBoard(board);
  requireExactlyOneLead(board.agents, 'board.agents');
  const baseRevision = getBoardRevision(board);
  if (!isPlainObject(command)) {
    throw new ContractError('INVALID_COMMAND', 'contract', 'command', 'command must be a plain object');
  }

  // Normalize positional `handoff: null` when not entering review, then enforce compiled command schema
  const normalizedCmd = {};
  for (const k of Object.getOwnPropertyNames(command)) {
    if (k === 'handoff' && command.handoff === null && command.status !== 'review') continue;
    if (command[k] !== undefined) defineOwnField(normalizedCmd, k, command[k]);
  }
  const cmdStruct = compiled.validateCommandStruct(normalizedCmd);
  if (!cmdStruct.ok) {
    // Preserve clear human-safe message for known fields while keeping structured code
    if (cmdStruct.field === 'command.now') {
      throw new ContractError('INVALID_NOW', 'contract', 'command.now', 'now must be a valid timestamp');
    }
    if (cmdStruct.field === 'command.leaseMinutes') {
      throw new ContractError('INVALID_LEASE_MINUTES', 'contract', 'command.leaseMinutes', 'leaseMinutes must be > 0');
    }
    if (cmdStruct.field === 'command.status') {
      if (command.status === 'done') {
        throw new ContractError('DONE_REQUIRES_CONFIRM', 'transition', 'command.status', 'done requires lead confirmation via confirmDone() from review');
      }
      throw new ContractError('BAD_STATUS', 'contract', 'command.status', 'bad status');
    }
    if (cmdStruct.field === 'command.agentId' || cmdStruct.field === 'command.by') {
      throw new ContractError('UNKNOWN_AGENT', 'contract', 'agentId', 'unknown agent: ' + safeDiagnosticId(command.agentId || command.by));
    }
    if (cmdStruct.field && cmdStruct.field.startsWith('handoff')) {
      throw new ContractError(cmdStruct.code, 'contract', cmdStruct.field, 'handoff.summary required before review');
    }
    throw new ContractError(cmdStruct.code, 'contract', cmdStruct.field, `invalid command at ${cmdStruct.field}`);
  }

  const secretHit = scanJsonValueDetailed(normalizedCmd);
  if (secretHit.detected) {
    throw new ContractError('SECRET_DETECTED', 'secret_scan', 'command', 'secret-like value rejected (content withheld)');
  }

  const rawNow = command.now !== undefined ? command.now : Date.now();
  if (!validNow(rawNow)) {
    throw new ContractError('INVALID_NOW', 'contract', 'command.now', 'now must be a valid timestamp');
  }
  const nowMs = parseNow(rawNow);
  const nowIso = new Date(nowMs).toISOString();
  const leaseMinutes = command.leaseMinutes !== undefined ? command.leaseMinutes : 120;
  const op = command.op;

  if (op === 'heartbeat') {
    if (!validLeaseMinutes(leaseMinutes)) {
      throw new ContractError('INVALID_LEASE_MINUTES', 'contract', 'command.leaseMinutes', 'leaseMinutes must be > 0');
    }
    const agentId = command.agentId !== undefined ? command.agentId : command.by;
    requireAgent(board, agentId);
    const nextLeaseIso = new Date(nowMs + leaseMinutes * 60000).toISOString();
    let renewed = 0;
    const nextTasks = board.tasks.map((t) => {
      if (t && HEARTBEAT_SET.has(t.status) && t.owner === agentId && !leaseExpired(t, nowMs)) {
        const cloned = cloneJsonValue(t);
        cloned.leaseUntil = nextLeaseIso;
        renewed += 1;
        return cloned;
      }
      return cloneJsonValue(t);
    });
    const hbNoop = renewed === 0;
    const nextRevision = hbNoop ? baseRevision : baseRevision + 1;
    const candidateBoard = cloneJsonValue(board);
    candidateBoard.tasks = nextTasks;
    if (!hbNoop) candidateBoard.revision = nextRevision;
    return {
      op: 'heartbeat',
      noop: hbNoop,
      renewed,
      taskIndex: -1,
      nowMs,
      baseRevision,
      nextRevision,
      committed: false,
      candidateBoard,
      nextTask: null,
      emittedEvent: null,
      validated: false,
    };
  }

  if (op === 'claim') {
    if (!validLeaseMinutes(leaseMinutes)) {
      throw new ContractError('INVALID_LEASE_MINUTES', 'contract', 'command.leaseMinutes', 'leaseMinutes must be > 0');
    }
    const taskId = command.taskId;
    const agentId = command.agentId !== undefined ? command.agentId : command.by;
    if (!opts.skipPreBoardValidate) {
      const preErrors = validateBoard(board, nowMs).filter((e) => {
        const m = /^scope conflict: (.+) vs (.+)$/.exec(e);
        return !m || m[1] === taskId || m[2] === taskId;
      });
      if (preErrors.length > 0) {
        throw new ContractError('INVALID_BOARD_STATE', 'contract', 'board', preErrors.join('; '));
      }
    }
    requireAgent(board, agentId);
    const taskIndex = board.tasks.findIndex((t) => t && t.id === taskId);
    if (taskIndex < 0) {
      throw new ContractError('UNKNOWN_TASK', 'contract', 'taskId', 'unknown task: ' + safeDiagnosticId(taskId));
    }
    const task = board.tasks[taskIndex];
    const expired = leaseExpired(task, nowMs);

    if (task.status === 'review') {
      throw new ContractError(
        'ILLEGAL_CLAIM_REVIEW',
        'transition',
        'task.status',
        `task ${safeDiagnosticId(taskId)} in status review cannot be claimed (awaiting lead confirmation)`,
      );
    }

    // Idempotent live re-claim for same owner on live claimed/in_progress
    if (
      (task.status === 'claimed' || task.status === 'in_progress') &&
      task.owner === agentId &&
      !expired &&
      !opts.expectReclaim &&
      !opts.rejectIdempotentInHistory
    ) {
      return {
        op: 'claim',
        noop: true,
        renewed: 0,
        taskIndex,
        nowMs,
        baseRevision,
        nextRevision: baseRevision,
        committed: false,
        candidateBoard: board,
        nextTask: null,
        emittedEvent: null,
        validated: false,
      };
    }

    if (ACTIVE_SET.has(task.status) && task.owner !== agentId && !expired) {
      throw new ContractError(
        'ALREADY_OWNED',
        'transition',
        'task.owner',
        `task ${safeDiagnosticId(taskId)} already owned by ${safeDiagnosticId(task.owner)}`,
      );
    }

    const matchedRule = spec.TRANSITION_TABLE.find((r) => {
      if (r.op !== 'claim' || !r.from.includes(task.status)) return false;
      if (r.requiresExpiredLease && !expired) return false;
      if (!r.requiresExpiredLease && opts.expectReclaim === true) return false;
      if (r.requiresExpiredLease && opts.expectReclaim === false) return false;
      return true;
    });

    if (!matchedRule) {
      const suffix = task.status === 'blocked'
        ? ' (blocked tasks keep their owner; lead/owner releases to ready)'
        : '';
      throw new ContractError(
        'ILLEGAL_CLAIM_STATUS',
        'transition',
        'task.status',
        `task ${safeDiagnosticId(taskId)} in status ${safeDiagnosticId(task.status)} cannot be claimed${suffix}`,
      );
    }

    if (
      matchedRule.recordsPreviousOwner &&
      opts.expectedPreviousOwner !== undefined &&
      opts.expectedPreviousOwner !== null &&
      opts.expectedPreviousOwner !== task.owner
    ) {
      throw new ContractError('PREVIOUS_OWNER_MISMATCH', 'transition', 'history.previousOwner', 'reclaim previousOwner does not match prior owner');
    }

    if (matchedRule.checksScopeClash) {
      const clash = board.tasks.find(
        (t, idx) => idx !== taskIndex && reservesScope(t, nowMs) && t.owner !== agentId && scopeOverlap(t.scope, task.scope),
      );
      if (clash) {
        throw new ContractError(
          'SCOPE_OVERLAP',
          'transition',
          'task.scope',
          `scope overlaps active task ${safeDiagnosticId(clash.id)} owned by ${safeDiagnosticId(clash.owner)}`,
        );
      }
    }

    if (!Array.isArray(task.scope) || task.scope.length === 0) {
      throw new ContractError('INVALID_SCOPE', 'contract', 'task.scope', 'invalid scope');
    }
    const canonScope = task.scope.map(canonicalScopeEntry);
    if (canonScope.includes(null)) {
      throw new ContractError('INVALID_SCOPE', 'contract', 'task.scope', 'invalid scope');
    }

    const previousOwner = matchedRule.recordsPreviousOwner ? task.owner : null;
    const emittedEvent = {
      at: nowIso,
      by: agentId,
      event: opts.preserveEventName || matchedRule.event,
      ...(previousOwner ? { previousOwner } : {}),
    };

    const nextTask = cloneJsonValue(task);
    nextTask.scope = canonScope;
    nextTask.owner = agentId;
    nextTask.status = matchedRule.to;
    nextTask.claimedAt = nowIso;
    nextTask.leaseUntil = new Date(nowMs + leaseMinutes * 60000).toISOString();
    nextTask.history = [...(Array.isArray(task.history) ? cloneJsonValue(task.history) : []), emittedEvent];

    const nextRevision = baseRevision + 1;
    const candidateBoard = cloneJsonValue(board);
    candidateBoard.tasks[taskIndex] = nextTask;
    candidateBoard.revision = nextRevision;

    return {
      op: 'claim',
      noop: false,
      renewed: 0,
      taskIndex,
      nowMs,
      baseRevision,
      nextRevision,
      committed: false,
      candidateBoard,
      nextTask,
      emittedEvent,
      validated: false,
    };
  }

  if (op === 'transition') {
    const taskId = command.taskId;
    const agentId = command.agentId !== undefined ? command.agentId : command.by;
    const status = command.status;
    const actor = requireAgent(board, agentId);
    const taskIndex = board.tasks.findIndex((t) => t && t.id === taskId);
    if (taskIndex < 0) {
      throw new ContractError('UNKNOWN_TASK', 'contract', 'taskId', 'unknown task: ' + safeDiagnosticId(taskId));
    }
    if (!spec.STATUSES.includes(status)) {
      throw new ContractError('BAD_STATUS', 'contract', 'command.status', 'bad status');
    }
    if (status === 'done') {
      throw new ContractError('DONE_REQUIRES_CONFIRM', 'transition', 'command.status', 'done requires lead confirmation via confirmDone() from review');
    }

    const task = board.tasks[taskIndex];
    const isLead = actor.role === 'team_lead';
    const expired = leaseExpired(task, nowMs);

    if (task.status === 'backlog' && status === 'ready') {
      if (!isLead) {
        throw new ContractError(
          'LEAD_REQUIRED',
          'transition',
          'agentId',
          `only the team_lead can move backlog -> ready, ${safeDiagnosticId(agentId)} is not lead`,
        );
      }
    } else if (!task.owner) {
      if (!(isLead && task.status === 'blocked' && status === 'ready')) {
        throw new ContractError(
          'NULL_OWNER',
          'transition',
          'task.owner',
          `task ${safeDiagnosticId(taskId)} has no owner (owner is null); claim it first`,
        );
      }
    } else if (
      task.owner !== agentId &&
      !(isLead && (task.status === 'review' || (status === 'ready' && (task.status === 'blocked' || expired))))
    ) {
      throw new ContractError(
        'NOT_TASK_OWNER',
        'transition',
        'agentId',
        `task ${safeDiagnosticId(taskId)} is owned by ${safeDiagnosticId(task.owner)}, not ${safeDiagnosticId(agentId)}`,
      );
    }

    if (expired && task.status !== 'review' && status !== 'ready') {
      throw new ContractError(
        'LEASE_EXPIRED',
        'transition',
        'task.leaseUntil',
        `task ${safeDiagnosticId(taskId)} lease expired; re-claim before transitioning`,
      );
    }

    const matchedRule = spec.TRANSITION_TABLE.find(
      (r) => r.op === 'transition' && r.from.includes(task.status) && r.to === status,
    );
    if (!matchedRule) {
      throw new ContractError(
        'ILLEGAL_TRANSITION',
        'transition',
        'command.status',
        `task ${safeDiagnosticId(taskId)}: transition ${safeDiagnosticId(task.status)} -> ${safeDiagnosticId(status)} not allowed`,
      );
    }

    // Enforce declarative rule.actor & rule.requiresLiveLease from TRANSITION_TABLE
    const actorAllowed =
      matchedRule.actor === 'team_lead' ? isLead
      : matchedRule.actor === 'owner' ? task.owner === agentId
      : matchedRule.actor === 'owner_or_lead' ? (task.owner === agentId || isLead)
      : matchedRule.actor === 'owner_or_lead_if_expired' ? (task.owner === agentId || (isLead && expired))
      : matchedRule.actor === 'owner_or_lead_any' ? (task.owner === agentId || isLead)
      : false;
    if (!actorAllowed) {
      throw new ContractError('UNAUTHORIZED_ACTOR', 'transition', 'agentId', 'actor not authorized for transition');
    }
    if (matchedRule.requiresLiveLease && expired) {
      throw new ContractError('LEASE_EXPIRED', 'transition', 'task.leaseUntil', `task ${safeDiagnosticId(taskId)} lease expired; re-claim before transitioning`);
    }

    const nextTask = cloneJsonValue(task);

    if (matchedRule.requiresHandoff) {
      checkValidHandoffFields(command.handoff, 'review');
      nextTask.handoff = {
        summary: command.handoff.summary,
        evidence: command.handoff.evidence,
        nextStep: command.handoff.nextStep,
        by: agentId,
        at: nowIso,
      };
    }

    if (matchedRule.checksScopeClash) {
      const clash = board.tasks.find(
        (t, idx) => idx !== taskIndex && reservesScope(t, nowMs) && t.owner !== nextTask.owner && scopeOverlap(t.scope, nextTask.scope),
      );
      if (clash) {
        throw new ContractError(
          'SCOPE_OVERLAP',
          'transition',
          'task.scope',
          `scope overlaps active task ${safeDiagnosticId(clash.id)} owned by ${safeDiagnosticId(clash.owner)}; resolve before rework`,
        );
      }
    }

    if (matchedRule.issuesLease) {
      if (!validLeaseMinutes(leaseMinutes)) {
        throw new ContractError('INVALID_LEASE_MINUTES', 'contract', 'command.leaseMinutes', 'leaseMinutes must be > 0');
      }
      nextTask.leaseUntil = new Date(nowMs + leaseMinutes * 60000).toISOString();
    }

    nextTask.status = matchedRule.to;
    if (matchedRule.clearsOwner) nextTask.owner = null;
    if (matchedRule.clearsLease) nextTask.leaseUntil = null;

    const emittedEvent = { at: nowIso, by: agentId, event: matchedRule.event };
    nextTask.history = [...(Array.isArray(task.history) ? cloneJsonValue(task.history) : []), emittedEvent];

    const nextRevision = baseRevision + 1;
    const candidateBoard = cloneJsonValue(board);
    candidateBoard.tasks[taskIndex] = nextTask;
    candidateBoard.revision = nextRevision;

    return {
      op: 'transition',
      noop: false,
      renewed: 0,
      taskIndex,
      nowMs,
      baseRevision,
      nextRevision,
      committed: false,
      candidateBoard,
      nextTask,
      emittedEvent,
      validated: false,
    };
  }

  if (op === 'confirmDone') {
    const taskId = command.taskId;
    const leadId = command.agentId !== undefined ? command.agentId : command.by;
    const actor = requireAgent(board, leadId);
    if (actor.role !== 'team_lead') {
      throw new ContractError(
        'LEAD_REQUIRED',
        'transition',
        'agentId',
        `only the team_lead can confirm done, ${safeDiagnosticId(leadId)} is ${safeDiagnosticId(actor.role)}`,
      );
    }
    const taskIndex = board.tasks.findIndex((t) => t && t.id === taskId);
    if (taskIndex < 0) {
      throw new ContractError('UNKNOWN_TASK', 'contract', 'taskId', 'unknown task: ' + safeDiagnosticId(taskId));
    }
    const task = board.tasks[taskIndex];
    if (task.status === 'done' && task.confirmedBy === leadId && !opts.rejectIdempotentInHistory) {
      return {
        op: 'confirmDone',
        noop: true,
        renewed: 0,
        taskIndex,
        nowMs,
        baseRevision,
        nextRevision: baseRevision,
        committed: false,
        candidateBoard: board,
        nextTask: null,
        emittedEvent: null,
        validated: false,
      };
    }

    const matchedRule = spec.TRANSITION_TABLE.find(
      (r) => r.op === 'confirmDone' && r.from.includes(task.status),
    );
    if (!matchedRule) {
      throw new ContractError(
        'ILLEGAL_CONFIRM_STATUS',
        'transition',
        'task.status',
        `task ${safeDiagnosticId(taskId)} must be in review to confirm done, got ${safeDiagnosticId(task.status)}`,
      );
    }
    if (!task.owner) {
      throw new ContractError(
        'NULL_OWNER',
        'transition',
        'task.owner',
        `task ${safeDiagnosticId(taskId)} has no owner (owner is null); cannot confirm done`,
      );
    }
    checkValidHandoffFields(task.handoff, 'done');

    const emittedEvent = { at: nowIso, by: leadId, event: matchedRule.event };
    const nextTask = cloneJsonValue(task);
    nextTask.status = matchedRule.to;
    nextTask.confirmedBy = leadId;
    nextTask.confirmedAt = nowIso;
    nextTask.selfConfirmed = task.owner === leadId;
    if (matchedRule.clearsLease) nextTask.leaseUntil = null;
    nextTask.history = [...(Array.isArray(task.history) ? cloneJsonValue(task.history) : []), emittedEvent];

    const nextRevision = baseRevision + 1;
    const candidateBoard = cloneJsonValue(board);
    candidateBoard.tasks[taskIndex] = nextTask;
    candidateBoard.revision = nextRevision;

    return {
      op: 'confirmDone',
      noop: false,
      renewed: 0,
      taskIndex,
      nowMs,
      baseRevision,
      nextRevision,
      committed: false,
      candidateBoard,
      nextTask,
      emittedEvent,
      validated: false,
    };
  }

  throw new ContractError('UNKNOWN_OPERATION', 'contract', 'command.op', 'unsupported operation');
}

let replayDepth = 0;

/**
 * Step 2 of Atomic Pipeline: validatePrepared (verifies post-state invariants
 * on the candidate copy before any mutation of caller state).
 */
function validatePrepared(prepared, options) {
  const opts = options || {};
  if (!isPlainObject(prepared) || typeof prepared.op !== 'string') {
    throw new ContractError('INVALID_PREPARED_STATE', 'contract', 'prepared', 'invalid prepared operation envelope');
  }
  requireBoard(prepared.candidateBoard);
  requireExactlyOneLead(prepared.candidateBoard.agents, 'board.agents');
  if (
    typeof prepared.baseRevision !== 'number' ||
    !Number.isSafeInteger(prepared.baseRevision) ||
    prepared.baseRevision < 0 ||
    typeof prepared.nextRevision !== 'number' ||
    !Number.isSafeInteger(prepared.nextRevision) ||
    prepared.nextRevision !== (prepared.noop ? prepared.baseRevision : prepared.baseRevision + 1)
  ) {
    throw new ContractError('INVALID_REVISION', 'contract', 'prepared.baseRevision', 'invalid prepared revision envelope');
  }
  if (prepared.committed === true) {
    throw new ContractError('STALE_BASE_REVISION', 'concurrency', 'board.revision', 'prepared operation was already committed');
  }
  if (prepared.noop) {
    prepared.validated = true;
    return prepared;
  }

  const secretHit = scanJsonValueDetailed(prepared.candidateBoard);
  if (secretHit.detected) {
    throw new ContractError('SECRET_DETECTED', 'secret_scan', 'board', 'secret-like value rejected (content withheld)');
  }

  if (prepared.nextTask) {
    const taskStruct = compiled.validateBoardTaskStruct(prepared.nextTask, options);
    if (!taskStruct.ok) {
      throw new ContractError(taskStruct.code, 'contract', taskStruct.field, `post-state task failed contract validation (${taskStruct.code})`);
    }
    const t = prepared.nextTask;
    const agentIds = new Set(
      prepared.candidateBoard.agents
        .filter((a) => a && typeof a.id === 'string')
        .map((a) => a.id),
    );
    if ((t.status === 'backlog' || t.status === 'ready') && (t.owner !== null || (t.leaseUntil !== null && t.leaseUntil !== undefined))) {
      throw new ContractError('POST_STATE_OWNER_LEASE', 'contract', 'task', 'backlog/ready post-state must have null owner and leaseUntil');
    }
    if ((ACTIVE_SET.has(t.status) || t.status === 'blocked' || t.status === 'done') && (!t.owner || !agentIds.has(t.owner))) {
      throw new ContractError('POST_STATE_MISSING_OWNER', 'contract', 'task.owner', 'post-state task missing valid owner');
    }
    if (ACTIVE_SET.has(t.status) && !Number.isFinite(parseRfc3339(t.leaseUntil))) {
      throw new ContractError('POST_STATE_INVALID_LEASE', 'contract', 'task.leaseUntil', 'active post-state requires valid RFC3339 leaseUntil');
    }
    if (t.status === 'done' && t.leaseUntil !== null) {
      throw new ContractError('POST_STATE_DONE_LEASE', 'contract', 'task.leaseUntil', 'done post-state must have leaseUntil null');
    }
    if (Array.isArray(t.history)) {
      let prev = -Infinity;
      for (const h of t.history) {
        const at = parseRfc3339(h.at);
        if (!Number.isFinite(at) || at < prev) {
          throw new ContractError('HISTORY_ORDER', 'contract', 'task.history', 'history events out of order');
        }
        prev = at;
      }
    }
    // Ensure no scope conflict involving the modified task
    if (reservesScope(t, prepared.nowMs)) {
      const clash = prepared.candidateBoard.tasks.find(
        (other, idx) =>
          idx !== prepared.taskIndex &&
          reservesScope(other, prepared.nowMs) &&
          other.owner !== t.owner &&
          scopeOverlap(other.scope, t.scope),
      );
      if (clash) {
        throw new ContractError('POST_STATE_SCOPE_CONFLICT', 'contract', 'task.scope', 'scope conflict in post-state');
      }
    }
  }

  // P1-1: Every accepted operation must leave the complete aggregate candidate
  // board canonically serializable, within the exact UTF-8 byte persistence cap,
  // strictly reloadable, structurally valid, and history-replayable before any
  // mutation or revision increment occurs.
  if (replayDepth === 0) {
    const canonicalText = canonicalJson(prepared.candidateBoard, 2) + '\n';
    const byteLength = utf8ByteLength(canonicalText);
    if (byteLength < 0) {
      throw new ContractError('INVALID_SURROGATE_ENCODING', 'strict_json', '$', 'Cannot serialize unpaired UTF-16 surrogate');
    }
    if (byteLength > spec.JSON_LIMITS.maxBytes) {
      throw new ContractError(
        'MAX_SIZE_EXCEEDED',
        'persistence',
        '$',
        `serialized board exceeds maximum byte limit (${spec.JSON_LIMITS.maxBytes} bytes)`,
      );
    }
    const reloaded = parseJsonStrict(canonicalText, {
      maxBytes: spec.JSON_LIMITS.maxBytes,
      maxDepth: spec.JSON_LIMITS.maxDepth,
    });
    requireExactlyOneLead(reloaded.agents, 'board.agents');
    const requireCanonicalScope = Boolean(opts.requireCanonicalScope);
    const boardStruct = compiled.validateBoardStruct(reloaded, { requireCanonicalScope });
    if (!boardStruct.ok) {
      throw new ContractError(
        boardStruct.code,
        'contract',
        boardStruct.field,
        `post-state board failed compiled contract at ${boardStruct.field}`,
      );
    }
    const validateNowMs = validNow(prepared.nowMs) ? prepared.nowMs : Date.now();
    const boardErrors = validateBoard(reloaded, validateNowMs, {
      requireVersion: Boolean(opts.requireVersion),
      requireCanonicalScope,
      requireRootHistory: Boolean(opts.requireRootHistory),
      allowActiveScopeConflicts: true,
    });
    if (boardErrors.length > 0) {
      throw new ContractError('BOARD_INVARIANT_VIOLATION', 'contract', 'board', boardErrors.join('; '));
    }
  }

  prepared.validated = true;
  return prepared;
}

/**
 * Step 3 of Atomic Pipeline: commitPrepared (infallible synchronous commit
 * with optimistic base-revision check and single-lead guard).
 */
function commitPrepared(board, prepared) {
  if (!prepared || prepared.validated !== true) {
    throw new ContractError('UNVALIDATED_COMMIT', 'contract', 'prepared', 'cannot commit unvalidated operation');
  }
  requireBoard(board);
  requireExactlyOneLead(board.agents, 'board.agents');
  requireBoard(prepared.candidateBoard);
  requireExactlyOneLead(prepared.candidateBoard.agents, 'board.agents');
  if (
    typeof prepared.baseRevision !== 'number' ||
    !Number.isSafeInteger(prepared.baseRevision) ||
    prepared.baseRevision < 0 ||
    typeof prepared.nextRevision !== 'number' ||
    !Number.isSafeInteger(prepared.nextRevision) ||
    prepared.nextRevision !== (prepared.noop ? prepared.baseRevision : prepared.baseRevision + 1)
  ) {
    throw new ContractError('INVALID_REVISION', 'contract', 'prepared.baseRevision', 'invalid prepared revision envelope');
  }
  if (prepared.committed === true) {
    throw new ContractError('STALE_BASE_REVISION', 'concurrency', 'board.revision', 'prepared operation was already committed');
  }
  const currentRevision = getBoardRevision(board);
  if (currentRevision !== prepared.baseRevision) {
    throw new ContractError(
      'STALE_BASE_REVISION',
      'concurrency',
      'board.revision',
      `stale base revision: expected ${prepared.baseRevision}, got ${currentRevision}`,
    );
  }
  if (prepared.noop) {
    prepared.committed = true;
    return prepared.op === 'heartbeat' ? 0 : board.tasks[prepared.taskIndex];
  }
  const prevRevision = board.revision;
  const hasOwnRevision = Object.prototype.hasOwnProperty.call(board, 'revision');
  if (prepared.op === 'heartbeat') {
    const prevLeases = [];
    try {
      for (let i = 0; i < board.tasks.length; i += 1) {
        const dst = board.tasks[i];
        const src = prepared.candidateBoard.tasks[i];
        if (dst && src && dst.leaseUntil !== src.leaseUntil) {
          prevLeases.push([dst, Object.prototype.hasOwnProperty.call(dst, 'leaseUntil'), dst.leaseUntil]);
          dst.leaseUntil = src.leaseUntil;
        }
      }
      board.revision = prepared.nextRevision;
      prepared.committed = true;
      return prepared.renewed;
    } catch (err) {
      for (let i = prevLeases.length - 1; i >= 0; i -= 1) {
        const [dst, hadOwn, prevVal] = prevLeases[i];
        try {
          if (hadOwn) dst.leaseUntil = prevVal;
          else delete dst.leaseUntil;
        } catch (_) { /* best-effort rollback */ }
      }
      try {
        if (hasOwnRevision) board.revision = prevRevision;
        else delete board.revision;
      } catch (_) { /* best-effort rollback */ }
      throw err;
    }
  }

  const target = board.tasks[prepared.taskIndex];
  const next = prepared.nextTask;
  const prevTargetSnapshot = cloneJsonValue(target);
  const prevTargetKeys = Object.getOwnPropertyNames(target);
  try {
    for (const key of prevTargetKeys) {
      if (!Object.prototype.hasOwnProperty.call(next, key)) {
        delete target[key];
      }
    }
    for (const key of Object.getOwnPropertyNames(next)) {
      defineOwnField(target, key, cloneJsonValue(next[key]));
    }
    board.revision = prepared.nextRevision;
    prepared.committed = true;
    return target;
  } catch (err) {
    // Best-effort restore of target object and board.revision so caller never sees half-committed state
    try {
      for (const key of Object.getOwnPropertyNames(target)) {
        if (!Object.prototype.hasOwnProperty.call(prevTargetSnapshot, key)) {
          delete target[key];
        }
      }
      for (const key of Object.getOwnPropertyNames(prevTargetSnapshot)) {
        defineOwnField(target, key, cloneJsonValue(prevTargetSnapshot[key]));
      }
    } catch (_) { /* best-effort rollback */ }
    try {
      if (hasOwnRevision) board.revision = prevRevision;
      else delete board.revision;
    } catch (_) { /* best-effort rollback */ }
    throw err;
  }
}

/**
 * Execute one operation atomically via prepareOperation -> validatePrepared -> commitPrepared.
 */
function executeOperation(board, command, options) {
  const prepared = prepareOperation(board, command, options);
  validatePrepared(prepared, options);
  return commitPrepared(board, prepared);
}

/**
 * Replay an explicit sequence of commands on a cloned copy of initialBoard
 * through the exact same executeOperation (prepare -> validate -> commit) path.
 * Atomic across the entire stream: if any command fails, initialBoard is untouched.
 */
function replayCommands(initialBoard, commands, options) {
  requireBoard(initialBoard);
  requireExactlyOneLead(initialBoard.agents, 'board.agents');
  getBoardRevision(initialBoard);
  if (!Array.isArray(commands)) {
    throw new ContractError('INVALID_COMMANDS', 'contract', 'commands', 'commands must be an array');
  }
  const workingBoard = cloneJsonValue(initialBoard);
  for (let idx = 0; idx < commands.length; idx += 1) {
    executeOperation(workingBoard, commands[idx], options);
  }
  return workingBoard;
}

/**
 * Replay persisted `task.history` through the exact same TRANSITION_TABLE and
 * prepareOperation -> validatePrepared -> commitPrepared path (I4).
 */
function replayTaskHistory(agents, task, leadId, options) {
  const opts = options || {};
  let verifiedLeadId;
  try {
    verifiedLeadId = requireExactlyOneLead(agents, 'agents');
  } catch (err) {
    return { ok: false, errors: [err && err.message ? err.message : 'exactly one team_lead required'] };
  }
  if (leadId !== verifiedLeadId) {
    return { ok: false, errors: ['leadId must match the single team_lead'] };
  }
  const history = Array.isArray(task && task.history) ? task.history : [];
  if (history.length === 0) {
    return { ok: true, errors: [] };
  }

  const canonScope = Array.isArray(task.scope) ? task.scope.map(canonicalScopeEntry) : null;
  if (!canonScope || canonScope.length === 0 || canonScope.includes(null)) {
    return { ok: false, errors: [`task ${safeDiagnosticId(task.id)}: invalid scope`] };
  }

  const first = history[0];
  const startsFromBacklog = first.event === 'ready' && first.by === leadId;
  const startsFromReady = first.event === 'claim' || first.event === 'claimed';
  const isRootHistory = startsFromBacklog || startsFromReady;

  const lastReadyIdx = history.map((h) => h && h.event).lastIndexOf('ready');
  const postReadyTail = lastReadyIdx >= 0 ? history.slice(lastReadyIdx + 1) : [];
  const hasPostReadyRootClaim =
    task.status === 'done' &&
    postReadyTail.length >= 4 &&
    (postReadyTail[0].event === 'claim' || postReadyTail[0].event === 'claimed');

  if (task.status === 'done' || opts.requireRootHistory) {
    if (!isRootHistory && !hasPostReadyRootClaim) {
      if (task.status === 'done') {
        const errs = [];
        const final = history[history.length - 1];
        if (!final || final.event !== 'done' || final.by !== leadId || !Number.isFinite(parseRfc3339(final.at))) {
          errs.push(`task ${safeDiagnosticId(task.id)}: done history must end with lead confirmation`);
        }
        errs.push(`task ${safeDiagnosticId(task.id)}: done history must show owner claim then review`);
        return { ok: false, errors: errs };
      }
      return { ok: false, errors: [`task ${safeDiagnosticId(task.id)}: history must start from root transition`] };
    }
  }

  function runFromInitialState(initialStatus, initialOwner, initialLease) {
    const simBoard = {
      agents: cloneJsonValue(agents),
      tasks: [
        {
          id: task.id,
          title: typeof task.title === 'string' && task.title.trim() ? task.title : 'Task',
          status: initialStatus,
          scope: [...canonScope],
          owner: initialOwner,
          leaseUntil: initialLease,
          history: [],
        },
      ],
    };

    let prevAt = -Infinity;
    for (let idx = 0; idx < history.length; idx += 1) {
      const h = history[idx];
      const atMs = parseRfc3339(h.at);
      if (!Number.isFinite(atMs) || atMs < prevAt) {
        return { ok: false, code: 'OUT_OF_ORDER', message: `task ${safeDiagnosticId(task.id)}: history events out of order` };
      }
      prevAt = atMs;

      const simTask = simBoard.tasks[0];
      replayDepth += 1;
      try {
        if (h.event === 'claim' || h.event === 'claimed') {
          executeOperation(
            simBoard,
            { op: 'claim', taskId: task.id, agentId: h.by, now: h.at, leaseMinutes: 120 },
            {
              skipPreBoardValidate: true,
              expectReclaim: false,
              rejectIdempotentInHistory: true,
              preserveEventName: h.event,
            },
          );
        } else if (h.event === 'reclaim') {
          // Prior active lease expired before atMs
          if (simTask.status === 'claimed' || simTask.status === 'in_progress') {
            simTask.leaseUntil = new Date(atMs - 1).toISOString();
          }
          executeOperation(
            simBoard,
            { op: 'claim', taskId: task.id, agentId: h.by, now: h.at, leaseMinutes: 120 },
            {
              skipPreBoardValidate: true,
              expectReclaim: true,
              expectedPreviousOwner: h.previousOwner,
              rejectIdempotentInHistory: true,
            },
          );
        } else if (h.event === 'done') {
          executeOperation(
            simBoard,
            { op: 'confirmDone', taskId: task.id, agentId: h.by, now: h.at },
            { skipPreBoardValidate: true, rejectIdempotentInHistory: true },
          );
        } else {
          // Same-owner live transitions may have had intermediate heartbeats
          if (
            (simTask.status === 'claimed' || simTask.status === 'in_progress' || simTask.status === 'blocked') &&
            simTask.owner === h.by
          ) {
            simTask.leaseUntil = new Date(atMs + 120 * 60000).toISOString();
          } else if (
            (simTask.status === 'claimed' || simTask.status === 'in_progress') &&
            simTask.owner !== h.by
          ) {
            // Lead rescue release of an expired active task
            simTask.leaseUntil = new Date(atMs - 1).toISOString();
          }
          const replayHandoff = h.event === 'review'
            ? (isPlainObject(task.handoff) &&
                spec.HANDOFF_REQUIRED_FIELDS.every((f) => typeof task.handoff[f] === 'string' && task.handoff[f].trim())
              ? {
                  summary: task.handoff.summary,
                  evidence: task.handoff.evidence,
                  nextStep: task.handoff.nextStep,
                }
              : { summary: 'replayed', evidence: 'replayed', nextStep: 'replayed' })
            : undefined;
          executeOperation(
            simBoard,
            {
              op: 'transition',
              taskId: task.id,
              agentId: h.by,
              status: h.event,
              ...(replayHandoff ? { handoff: replayHandoff } : {}),
              now: h.at,
              leaseMinutes: 120,
            },
            { skipPreBoardValidate: true },
          );
        }
      } catch (err) {
        return { ok: false, code: err && err.code ? err.code : 'REPLAY_STEP_FAILED', message: err && err.message ? err.message : 'history replay failed' };
      } finally {
        replayDepth -= 1;
      }
    }

    const finalSim = simBoard.tasks[0];
    if (finalSim.status !== task.status) {
      return { ok: false, code: 'REPLAY_STATUS_MISMATCH', message: `task ${safeDiagnosticId(task.id)}: status does not match replayed history` };
    }
    const expectedOwner = task.owner === undefined ? null : task.owner;
    if (finalSim.owner !== expectedOwner) {
      return { ok: false, code: 'REPLAY_OWNER_MISMATCH', message: `task ${safeDiagnosticId(task.id)}: owner does not match replayed history` };
    }
    return { ok: true, finalTask: finalSim };
  }

  if (isRootHistory || task.status === 'done') {
    const errors = [];
    if (task.status === 'done') {
      const claimStart = isRootHistory ? 0 : lastReadyIdx + 1;
      const final = history[history.length - 1];
      const doneCount = history.filter((h) => h && h.event === 'done').length;
      const reviewIndex = history.map((h) => h && h.event).lastIndexOf('review');
      const review = reviewIndex >= 0 ? history[reviewIndex] : null;
      const claimed = history.slice(claimStart, Math.max(reviewIndex, claimStart)).some(
        (h) => h && (h.event === 'claim' || h.event === 'reclaim' || h.event === 'claimed') && h.by === task.owner,
      );
      if (!final || final.event !== 'done' || final.by !== leadId || !Number.isFinite(parseRfc3339(final.at))) {
        errors.push(`task ${safeDiagnosticId(task.id)}: done history must end with lead confirmation`);
      }
      if (!review || review.by !== task.owner || !claimed) {
        errors.push(`task ${safeDiagnosticId(task.id)}: done history must show owner claim then review`);
      }
      if (doneCount > 1) {
        errors.push(`task ${safeDiagnosticId(task.id)}: done history must not have duplicate done events`);
      }
      if (reviewIndex >= 0 && reviewIndex !== history.length - 2) {
        errors.push(`task ${safeDiagnosticId(task.id)}: done history must not have intervening events between review and done`);
      }
    }

    const initialStatus = startsFromBacklog ? 'backlog' : 'ready';
    const replayRes = isRootHistory
      ? runFromInitialState(initialStatus, null, null)
      : (() => {
          const firstAtMs = parseRfc3339(first.at);
          const activeLease = Number.isFinite(firstAtMs) ? new Date(firstAtMs + 120 * 60000).toISOString() : null;
          const candidateStarts = [
            ['backlog', null, null],
            ['ready', null, null],
            ['claimed', first.by, activeLease],
            ['in_progress', first.by, activeLease],
            ['blocked', first.by, activeLease],
            ['review', first.by, activeLease],
          ];
          for (const [st, ow, ls] of candidateStarts) {
            if ((st === 'claimed' || st === 'in_progress' || st === 'blocked' || st === 'review') && !ow) continue;
            const res = runFromInitialState(st, ow, ls);
            if (res.ok || res.code === 'OUT_OF_ORDER') return res;
          }
          return { ok: false, code: 'NO_LEGAL_PATH', message: 'history does not match any legal transition path' };
        })();
    if (!replayRes.ok) {
      if (errors.length === 0) {
        errors.push(`task ${safeDiagnosticId(task.id)}: history replay failed (${replayRes.message})`);
      }
      return { ok: false, errors };
    }
    if (errors.length > 0) {
      return { ok: false, errors };
    }
    if (task.status === 'done') {
      const sim = replayRes.finalTask;
      if (
        !Number.isFinite(parseRfc3339(task.confirmedAt)) ||
        parseRfc3339(task.confirmedAt) !== parseRfc3339(sim.confirmedAt)
      ) {
        errors.push(`task ${safeDiagnosticId(task.id)}: confirmedAt must match final done history event`);
      }
      if (task.selfConfirmed !== sim.selfConfirmed) {
        errors.push(`task ${safeDiagnosticId(task.id)}: selfConfirmed must match owner/team_lead`);
      }
      if (errors.length > 0) return { ok: false, errors };
    }
    return { ok: true, errors: [] };
  }

  // Partial-tail history (in-memory unit test mocks where mid-flight task had no initial history):
  // Still must replay legally through prepareOperation -> validatePrepared -> commitPrepared
  // from at least one valid predecessor state in TRANSITION_TABLE.
  const firstAtMs = parseRfc3339(first.at);
  const activeLease = Number.isFinite(firstAtMs) ? new Date(firstAtMs + 120 * 60000).toISOString() : null;
  const candidateStarts = [
    ['backlog', null, null],
    ['ready', null, null],
    ['claimed', first.by, activeLease],
    ['in_progress', first.by, activeLease],
    ['blocked', first.by, activeLease],
    ['review', task.owner || first.by, activeLease],
  ];
  for (const [st, ow, ls] of candidateStarts) {
    if ((st === 'claimed' || st === 'in_progress' || st === 'blocked' || st === 'review') && !ow) continue;
    const res = runFromInitialState(st, ow, ls);
    if (res.ok) return { ok: true, errors: [] };
    if (res.code === 'OUT_OF_ORDER') {
      return { ok: false, errors: [res.message] };
    }
  }
  return { ok: false, errors: [`task ${safeDiagnosticId(task.id)}: history does not match any legal transition path`] };
}

/**
 * Full board contract validator (I1–I6).
 * Runs compiled closed-object structural checks, secret scan, cross-field invariants,
 * scope conflict checks, and unified transition-table history replay.
 */
function validateBoard(board, now = Date.now(), options) {
  const opts = options || {};
  const errors = [];
  if (!validNow(now)) return ['now must be a valid timestamp'];
  const nowMs = parseNow(now);

  if (!isPlainObject(board) || !Array.isArray(board.agents) || !Array.isArray(board.tasks)) {
    return ['board must have agents[] and tasks[]'];
  }

  const secretHit = scanJsonValueDetailed(board);
  if (secretHit.detected) {
    errors.push('board contains secret-like value (content withheld)');
  }

  if (opts.requireVersion && board.version !== spec.CONTRACT_VERSION) {
    errors.push('board.version must be 1');
  } else if (board.version !== undefined && board.version !== spec.CONTRACT_VERSION) {
    errors.push('board.version must be 1');
  }

  if (
    Object.prototype.hasOwnProperty.call(board, 'revision') &&
    board.revision !== undefined &&
    (typeof board.revision !== 'number' || !Number.isSafeInteger(board.revision) || board.revision < 0)
  ) {
    errors.push('board.revision must be a non-negative integer');
  }

  // Check closed board keys
  for (const k of Object.getOwnPropertyNames(board)) {
    if (hasLoneSurrogate(k) || !['version', 'revision', 'agents', 'tasks'].includes(k)) {
      errors.push('board has unknown or invalid field');
      break;
    }
  }

  const agentIds = new Set();
  let leads = 0;
  for (const a of board.agents) {
    if (!isPlainObject(a) || typeof a.id !== 'string' || !AGENT_ID_RE.test(a.id) || hasLoneSurrogate(a.id)) {
      errors.push('agent bad id');
      continue;
    }
    const aStruct = compiled.validateBoardStruct({ agents: [a], tasks: [] });
    if (!aStruct.ok && aStruct.code === 'UNKNOWN_FIELD') {
      errors.push(`agent ${safeDiagnosticId(a.id)}: unknown field`);
    }
    if (agentIds.has(a.id)) errors.push(`duplicate agent: ${safeDiagnosticId(a.id)}`);
    agentIds.add(a.id);
    if (!spec.ROLES.includes(a.role)) errors.push(`agent ${safeDiagnosticId(a.id)}: bad role`);
    if (a.role === 'team_lead') leads += 1;
  }
  if (leads !== 1) errors.push(`exactly one team_lead required, got ${leads}`);
  const leadAgent = board.agents.find((a) => isPlainObject(a) && a.role === 'team_lead' && typeof a.id === 'string' && AGENT_ID_RE.test(a.id));
  const leadId = leadAgent ? leadAgent.id : null;

  const taskIds = new Set();
  const validAgentsForReplay = [];
  if (leads === 1 && errors.every((e) => !e.startsWith('agent ') && !e.startsWith('duplicate agent'))) {
    for (const a of board.agents) validAgentsForReplay.push({ id: a.id, role: a.role });
  }

  for (const t of board.tasks) {
    if (!isPlainObject(t) || typeof t.id !== 'string' || !t.id.trim() || hasLoneSurrogate(t.id)) {
      errors.push('task missing id');
      continue;
    }
    const tid = safeDiagnosticId(t.id);
    if (taskIds.has(t.id)) errors.push(`duplicate task: ${tid}`);
    taskIds.add(t.id);

    // Closed-object unknown-field check via compiled validator metadata
    const tStruct = compiled.validateBoardTaskStruct(t, { requireCanonicalScope: Boolean(opts.requireCanonicalScope) });
    if (!tStruct.ok && (tStruct.code === 'UNKNOWN_FIELD' || tStruct.code === 'INVALID_SURROGATE_KEY')) {
      errors.push(`task ${tid}: unknown or invalid field at ${tStruct.field}`);
    }

    if (!spec.STATUSES.includes(t.status)) errors.push(`task ${tid}: bad status`);
    if (typeof t.title !== 'string' || !t.title.trim() || hasLoneSurrogate(t.title)) {
      errors.push(`task ${tid}: title must be a non-empty string`);
    }

    if (t.owner !== null && t.owner !== undefined) {
      if (typeof t.owner !== 'string' || !t.owner.trim() || !AGENT_ID_RE.test(t.owner)) {
        errors.push(`task ${tid}: owner must be an agent id or null`);
      } else if (!agentIds.has(t.owner)) {
        errors.push(`task ${tid}: unknown owner ${safeDiagnosticId(t.owner)}`);
      }
    }

    if (ACTIVE_SET.has(t.status) && !t.owner) errors.push(`task ${tid}: active without owner (owner is null)`);
    if (t.status === 'blocked' && !t.owner) errors.push(`task ${tid}: blocked without owner (owner is null)`);
    if ((t.status === 'backlog' || t.status === 'ready') && t.owner != null) {
      errors.push(`task ${tid}: ${t.status} task must have owner null`);
    }
    if (
      ((t.status === 'backlog' || t.status === 'ready') && t.leaseUntil != null) ||
      (t.status === 'done' && t.leaseUntil !== null)
    ) {
      errors.push(`task ${tid}: ${t.status} task must have leaseUntil null`);
    }
    if (ACTIVE_SET.has(t.status) && !Number.isFinite(parseRfc3339(t.leaseUntil))) {
      errors.push(`task ${tid}: active without valid leaseUntil`);
    }
    if (t.leaseUntil != null && !Number.isFinite(parseRfc3339(t.leaseUntil))) {
      errors.push(`task ${tid}: leaseUntil is not a valid date-time`);
    }
    if (t.claimedAt != null && !Number.isFinite(parseRfc3339(t.claimedAt))) {
      errors.push(`task ${tid}: invalid claimedAt`);
    }
    if (t.confirmedAt !== undefined && !Number.isFinite(parseRfc3339(t.confirmedAt))) {
      errors.push(`task ${tid}: invalid confirmedAt`);
    }
    if (t.confirmedBy !== undefined && (typeof t.confirmedBy !== 'string' || !AGENT_ID_RE.test(t.confirmedBy))) {
      errors.push(`task ${tid}: invalid confirmedBy`);
    }
    if (t.selfConfirmed !== undefined && typeof t.selfConfirmed !== 'boolean') {
      errors.push(`task ${tid}: selfConfirmed must be a boolean`);
    }
    if (t.project !== undefined && (typeof t.project !== 'string' || !AGENT_ID_RE.test(t.project))) {
      errors.push(`task ${tid}: project must be a valid project id`);
    }
    if (
      t.acceptance !== undefined &&
      (!Array.isArray(t.acceptance) || t.acceptance.some((x) => typeof x !== 'string' || hasLoneSurrogate(x)))
    ) {
      errors.push(`task ${tid}: acceptance must be string[]`);
    }

    // Scope validation
    if (!Array.isArray(t.scope) || t.scope.length === 0) {
      errors.push(`task ${tid}: scope[] required`);
    } else {
      const seen = new Set();
      for (const entry of t.scope) {
        const canon = canonicalScopeEntry(entry);
        const key = scopeKey(entry);
        if (key === null) {
          errors.push(`task ${tid}: invalid scope entry`);
        } else if (seen.has(key)) {
          errors.push(`task ${tid}: duplicate scope entry`);
        } else {
          seen.add(key);
          if (opts.requireCanonicalScope && canon !== entry) {
            errors.push(`task ${tid}: task scope entry not canonical`);
          }
        }
      }
    }

    // History structural & ordering validation
    let historyShapeOk = true;
    if (t.history !== undefined && !Array.isArray(t.history)) {
      errors.push(`task ${tid}: history must be an array`);
      historyShapeOk = false;
    } else if (Array.isArray(t.history)) {
      let previousAt = -Infinity;
      for (const h of t.history) {
        const hStruct = compiled.validateHistoryEventStruct(h);
        if (!hStruct.ok || !HISTORY_EVENT_SET.has(h.event) || !agentIds.has(h.by)) {
          errors.push(`task ${tid}: history event must have valid at/by/event`);
          historyShapeOk = false;
          break;
        }
        const at = parseRfc3339(h.at);
        if (at < previousAt) {
          errors.push(`task ${tid}: history events out of order`);
          historyShapeOk = false;
          break;
        }
        previousAt = at;
      }
    }

    // Handoff validation
    if (t.handoff !== undefined) {
      if (!isPlainObject(t.handoff)) {
        errors.push(`task ${tid}: handoff must be an object`);
      } else {
        const hStruct = compiled.validateHandoffStruct(t.handoff);
        if (!hStruct.ok) {
          if (hStruct.field && hStruct.field.startsWith('handoff.')) {
            errors.push(`task ${tid}: ${hStruct.field} invalid`);
          } else {
            errors.push(`task ${tid}: handoff invalid (${hStruct.code})`);
          }
        }
      }
    }
    if (t.status === 'review' || t.status === 'done') {
      for (const field of spec.HANDOFF_REQUIRED_FIELDS) {
        if (!isPlainObject(t.handoff) || typeof t.handoff[field] !== 'string' || !t.handoff[field].trim()) {
          errors.push(`task ${tid}: handoff.${field} required in ${t.status}`);
        }
      }
    }

    if (t.status === 'done') {
      if (!t.owner) errors.push(`task ${tid}: done without owner (owner is null)`);
      if (!Array.isArray(t.history) || t.history.length === 0) {
        errors.push(`task ${tid}: done without history`);
      }
      if (t.confirmedBy !== leadId) {
        errors.push(`task ${tid}: done without lead confirmation`);
      }
      const final = Array.isArray(t.history) && t.history.length > 0 ? t.history[t.history.length - 1] : null;
      if (
        !Number.isFinite(parseRfc3339(t.confirmedAt)) ||
        !final ||
        !isPlainObject(final) ||
        parseRfc3339(t.confirmedAt) !== parseRfc3339(final.at)
      ) {
        errors.push(`task ${tid}: confirmedAt must match final done history event`);
      }
      if (t.selfConfirmed !== (t.owner === leadId)) {
        errors.push(`task ${tid}: selfConfirmed must match owner/team_lead`);
      }
    } else if (t.confirmedBy !== undefined || t.confirmedAt !== undefined || t.selfConfirmed !== undefined) {
      errors.push(`task ${tid}: confirmation fields are only valid when done`);
    }

    // Unified transition-table history replay (I4)
    if (
      historyShapeOk &&
      validAgentsForReplay.length > 0 &&
      Array.isArray(t.history) &&
      t.history.length > 0 &&
      spec.STATUSES.includes(t.status)
    ) {
      const replay = replayTaskHistory(validAgentsForReplay, t, leadId, {
        requireRootHistory: Boolean(opts.requireRootHistory),
      });
      if (!replay.ok) {
        for (const msg of replay.errors) {
          if (!errors.includes(msg)) errors.push(msg);
        }
      }
    }

    // Final compiled struct assertion so no schema rule can be missed
    if (errors.length === 0 && !tStruct.ok) {
      errors.push(`task ${tid}: compiled contract violation (${tStruct.code} at ${tStruct.field})`);
    }
  }

  // Final board-level compiled struct assertion
  if (errors.length === 0) {
    const bStruct = compiled.validateBoardStruct(board, {
      requireCanonicalScope: Boolean(opts.requireCanonicalScope),
    });
    if (!bStruct.ok) {
      errors.push(`board compiled contract violation (${bStruct.code} at ${bStruct.field})`);
    }
  }

  // Scope conflict check across live scope-reserving tasks of different owners
  if (!opts.allowActiveScopeConflicts) {
    const active = board.tasks.filter((t) => isPlainObject(t) && reservesScope(t, nowMs));
    for (let i = 0; i < active.length; i += 1) {
      for (let j = i + 1; j < active.length; j += 1) {
        if (active[i].owner !== active[j].owner && scopeOverlap(active[i].scope, active[j].scope)) {
          errors.push(`scope conflict: ${safeDiagnosticId(active[i].id)} vs ${safeDiagnosticId(active[j].id)}`);
        }
      }
    }
  }

  return errors;
}

/**
 * Registry contract validator (I1, I5, I6). Returns null if valid, or fixed field label.
 */
function validateRegistryContract(reg) {
  if (!isPlainObject(reg)) return 'registry';
  if (scanJsonValue(reg)) return 'registry.secret';
  const struct = compiled.validateRegistryStruct(reg);
  if (!struct.ok) return struct.field || 'registry';

  const seenAgents = new Set();
  for (const a of reg.agents) {
    if (seenAgents.has(a.id)) return 'registry.agents[].id';
    seenAgents.add(a.id);
  }
  const leads = reg.agents.filter((a) => a.role === 'team_lead');
  if (leads.length !== 1) return 'registry.agents team_lead count';
  if (reg.teamLead !== leads[0].id) return 'registry.teamLead';

  const seenProjects = new Set();
  for (const p of reg.projects) {
    if (seenProjects.has(p.id)) return 'registry.projects[].id';
    seenProjects.add(p.id);
    if (!p.name.trim()) return 'registry.projects[].name';
    if (p.owner !== undefined && !seenAgents.has(p.owner)) return 'registry.projects[].owner';
    if (p.repo !== undefined && p.repo !== '' && p.repo.trim() !== p.repo) return 'registry.projects[].repo';
  }
  return null;
}

/**
 * Combined live board + registry pair validator (I1–I6).
 * Returns null when valid, or a fixed non-sensitive field label on failure.
 */
function validateLivePair(board, reg, now = Date.now(), options) {
  const opts = options || {};
  if (!isPlainObject(board)) return 'board';
  if (scanJsonValue(board)) return 'board.secret';
  const bStruct = compiled.validateBoardStruct(board, { requireCanonicalScope: true });
  if (!bStruct.ok) return 'board schema';
  if (board.version !== spec.CONTRACT_VERSION) return 'board.version';

  const regField = validateRegistryContract(reg);
  if (regField !== null) return regField;

  try {
    requireExactlyOneLead(board.agents, 'board.agents');
  } catch (_) {
    return 'board.agents team_lead count';
  }
  try {
    requireExactlyOneLead(reg.agents, 'registry.agents');
  } catch (_) {
    return 'registry.agents team_lead count';
  }

  const boardMap = new Map(board.agents.map((a) => [a.id, a.role]));
  const regMap = new Map(reg.agents.map((a) => [a.id, a.role]));
  if (boardMap.size !== regMap.size || board.agents.length !== reg.agents.length) {
    return 'board.agents vs registry.agents count';
  }
  for (const [id, role] of regMap) {
    if (boardMap.get(id) !== role) return 'board.agents/registry.agents id+role match';
  }

  const projectIds = new Set(reg.projects.map((p) => p.id));
  for (const t of board.tasks) {
    if (!projectIds.has(t.project)) return 'board.tasks[].project';
    for (const entry of t.scope) {
      if (canonicalScopeEntry(entry) !== entry) return 'board.tasks[].scope entry not canonical';
    }
  }

  const coreErrors = validateBoard(board, now, {
    requireVersion: true,
    requireCanonicalScope: true,
    requireRootHistory: opts.requireRootHistory !== false,
    allowActiveScopeConflicts: Boolean(opts.allowActiveScopeConflicts),
  });
  if (coreErrors.length > 0) {
    return `board validateBoard (${coreErrors.length} error(s), values withheld)`;
  }
  return null;
}

/**
 * Strict JSON boundary intake helpers (I5 + I6).
 */
function parseBoardStrict(rawInput, now = Date.now(), options) {
  const opts = options || {};
  const parsed = parseJsonStrict(rawInput, opts);
  const secretHit = scanJsonValueDetailed(parsed);
  if (secretHit.detected) {
    throw new ContractError('SECRET_DETECTED', 'secret_scan', 'board', 'secret-like value rejected (content withheld)');
  }
  const struct = compiled.validateBoardStruct(parsed, {
    requireCanonicalScope: opts.requireCanonicalScope !== false,
  });
  if (!struct.ok) {
    throw new ContractError(struct.code, 'contract', struct.field, `board failed compiled contract at ${struct.field}`);
  }
  const errors = validateBoard(parsed, now, {
    requireVersion: opts.requireVersion !== false,
    requireCanonicalScope: opts.requireCanonicalScope !== false,
    requireRootHistory: opts.requireRootHistory !== false,
    allowActiveScopeConflicts: Boolean(opts.allowActiveScopeConflicts),
  });
  if (errors.length > 0) {
    throw new ContractError('BOARD_INVARIANT_VIOLATION', 'contract', 'board', errors.join('; '));
  }
  return parsed;
}

function parseRegistryStrict(rawInput, options) {
  const parsed = parseJsonStrict(rawInput, options);
  const secretHit = scanJsonValueDetailed(parsed);
  if (secretHit.detected) {
    throw new ContractError('SECRET_DETECTED', 'secret_scan', 'registry', 'secret-like value rejected (content withheld)');
  }
  const field = validateRegistryContract(parsed);
  if (field !== null) {
    throw new ContractError('REGISTRY_INVARIANT_VIOLATION', 'contract', field, `registry failed contract at ${field}`);
  }
  return parsed;
}

function parseLivePairStrict(rawBoardInput, rawRegistryInput, now = Date.now(), options) {
  const opts = options || {};
  const board = parseJsonStrict(rawBoardInput, opts);
  const registry = parseJsonStrict(rawRegistryInput, opts);
  if (scanJsonValue(board) || scanJsonValue(registry)) {
    throw new ContractError('SECRET_DETECTED', 'secret_scan', 'live_pair', 'secret-like value rejected (content withheld)');
  }
  const field = validateLivePair(board, registry, now, opts);
  if (field !== null) {
    throw new ContractError('LIVE_PAIR_VIOLATION', 'contract', field, `live validation failed at field: ${field}`);
  }
  return { board, registry };
}

function parseCommandStrict(rawInput, options) {
  const parsed = parseJsonStrict(rawInput, options);
  const secretHit = scanJsonValueDetailed(parsed);
  if (secretHit.detected) {
    throw new ContractError('SECRET_DETECTED', 'secret_scan', 'command', 'secret-like value rejected (content withheld)');
  }
  const struct = compiled.validateCommandStruct(parsed);
  if (!struct.ok) {
    throw new ContractError(struct.code, 'contract', struct.field, `command failed compiled contract at ${struct.field}`);
  }
  return parsed;
}

function parseHarnessEventStrict(rawInput, options) {
  const parsed = parseJsonStrict(rawInput, options);
  const secretHit = scanJsonValueDetailed(parsed);
  if (secretHit.detected) {
    throw new ContractError('SECRET_DETECTED', 'secret_scan', 'harnessEvent', 'harness event contains secret-like value');
  }
  const struct = compiled.validateHarnessEventStruct(parsed);
  if (!struct.ok) {
    throw new ContractError(struct.code, 'contract', struct.field, `harness event failed compiled contract at ${struct.field}`);
  }
  return parsed;
}

/**
 * Shared supervision lease state & alert evaluator used directly by the
 * dashboard bundle so UI alerts never diverge from core rules (I2, I3, I7).
 */
function getLeaseState(task, nowMs) {
  if (!task || task.leaseUntil === null || task.leaseUntil === undefined) {
    return { state: 'none', label: 'lease: none' };
  }
  const ts = parseRfc3339(task.leaseUntil);
  if (!Number.isFinite(ts)) {
    return { state: 'invalid', label: 'lease: invalid' };
  }
  if (ts <= nowMs) {
    return { state: 'expired', label: 'lease: expired' };
  }
  if (ts - nowMs <= LEASE_WARN_MS) {
    return {
      state: 'expiring',
      label: 'lease: expiring in ' + Math.max(1, Math.ceil((ts - nowMs) / 60000)) + 'm',
    };
  }
  return { state: 'live', label: 'lease: live' };
}

function computeSupervisionAlerts(board, nowMs) {
  const alerts = [];
  const agents = Array.isArray(board && board.agents) ? board.agents : [];
  const tasks = Array.isArray(board && board.tasks) ? board.tasks : [];

  const leadCount = agents.filter((a) => a && a.role === 'team_lead').length;
  if (leadCount !== 1) {
    alerts.push({
      level: 'danger',
      text: 'Team lead count must be exactly 1 (found ' + leadCount + ').',
    });
  }

  const seenAgentIds = new Set();
  for (const a of agents) {
    if (!a || typeof a !== 'object' || typeof a.id !== 'string' || !a.id) continue;
    if (seenAgentIds.has(a.id)) {
      alerts.push({ level: 'danger', text: 'Duplicate agent id: ' + safeDiagnosticId(a.id) + '.' });
    }
    seenAgentIds.add(a.id);
  }

  const seenTaskIds = new Set();
  for (const t of tasks) {
    if (!t || typeof t !== 'object') continue;
    const id = safeDiagnosticId(t.id || 'no-id');
    if (typeof t.id === 'string' && t.id) {
      if (seenTaskIds.has(t.id)) {
        alerts.push({ level: 'danger', text: 'Duplicate task id: ' + id + '.' });
      }
      seenTaskIds.add(t.id);
    }

    if (typeof t.status !== 'string' || !spec.STATUSES.includes(t.status)) {
      alerts.push({ level: 'danger', text: 'Task ' + id + ' has invalid status.' });
    }
    if (t.status === 'ready' && (t.owner === null || t.owner === undefined || t.owner === '')) {
      alerts.push({ level: 'warn', text: 'Task ' + id + ' is ready but unclaimed (owner: null).' });
    }
    if ((ACTIVE_SET.has(t.status) || t.status === 'blocked') && !t.owner) {
      alerts.push({ level: 'danger', text: 'Active task ' + id + ' (' + t.status + ') has no owner.' });
    }
    if ((t.status === 'ready' || t.status === 'backlog') && t.owner !== null && t.owner !== undefined) {
      alerts.push({ level: 'danger', text: 'Task ' + id + ' is ' + t.status + ' but owner is not null.' });
    }
    if ((t.status === 'ready' || t.status === 'backlog' || t.status === 'done') && t.leaseUntil !== null && t.leaseUntil !== undefined) {
      alerts.push({ level: 'danger', text: 'Task ' + id + ' is ' + t.status + ' but leaseUntil is not null.' });
    }
    if (t.status === 'review') {
      const h = t.handoff;
      if (!isPlainObject(h) || !String(h.summary || '').trim() || !String(h.evidence || '').trim() || !String(h.nextStep || '').trim()) {
        alerts.push({
          level: 'danger',
          text: 'Task ' + id + ' is in review without complete handoff (summary/evidence/nextStep).',
        });
      }
    }
    if (t.owner !== null && t.owner !== undefined && !seenAgentIds.has(t.owner)) {
      alerts.push({ level: 'danger', text: 'Task ' + id + ' has unknown owner: ' + safeDiagnosticId(t.owner) + '.' });
    }
    if (scopeKeys(t.scope) === null) {
      alerts.push({ level: 'danger', text: 'Task ' + id + ' has empty/invalid scope — contract rejects this board.' });
    }

    if (t.status === 'review') {
      // review never expires, waits on lead
      alerts.push({ level: 'warn', text: 'Task ' + id + ' awaiting lead confirmation (review).' });
    } else if (LEASE_WATCH_SET.has(t.status)) {
      const lease = getLeaseState(t, nowMs);
      if (t.status === 'blocked' && lease.state === 'none') {
        alerts.push({
          level: 'warn',
          text: 'Blocked task ' + id + ' has no leaseUntil — does not reserve scope; not reclaimable, lead/owner release to ready.',
        });
      } else if (lease.state === 'invalid' || lease.state === 'none') {
        alerts.push({
          level: 'danger',
          text: 'Task ' + id + ' (' + t.status + ') has ' + lease.state + ' leaseUntil — malformed board.',
        });
      } else if (t.status === 'blocked' && lease.state === 'expired') {
        alerts.push({
          level: 'warn',
          text: 'Blocked task ' + id + ' lease expired — lead/owner release to ready; blocked is not reclaimable and does not reserve scope.',
        });
      } else if (t.status === 'blocked') {
        alerts.push({
          level: 'warn',
          text: 'Blocked task ' + id + ' (' + lease.label + ') — owner waiting; heartbeat by owner or lead/owner release to ready; not reclaimable and does not reserve scope.',
        });
      } else if (lease.state === 'expired' && t.status === 'in_progress') {
        alerts.push({
          level: 'warn',
          text: 'Task ' + id + ' (in_progress) lease overdue — reclaim needed (heartbeat cannot revive a dead lease).',
        });
      } else if (lease.state === 'expired') {
        alerts.push({
          level: 'danger',
          text: 'Active task ' + id + ' (' + t.status + ') lease expired — reclaim needed (heartbeat cannot revive a dead lease).',
        });
      } else if (lease.state === 'expiring') {
        alerts.push({
          level: 'warn',
          text: 'Task ' + id + ' (' + t.status + ') ' + lease.label + ' — heartbeat soon.',
        });
      }
    }
  }

  const activeTasks = tasks.filter((t) => isPlainObject(t) && reservesScope(t, nowMs));
  for (let i = 0; i < activeTasks.length; i += 1) {
    for (let j = i + 1; j < activeTasks.length; j += 1) {
      if (activeTasks[i].owner !== activeTasks[j].owner && scopeOverlap(activeTasks[i].scope, activeTasks[j].scope)) {
        alerts.push({
          level: 'danger',
          text: 'Scope overlap between active tasks ' + safeDiagnosticId(activeTasks[i].id) + ' and ' + safeDiagnosticId(activeTasks[j].id) + '.',
        });
      }
    }
  }

  return alerts;
}

// Thin convenience API matching team/lib/board.cjs signatures
function claimTask(board, taskId, agentId, now = Date.now(), leaseMinutes = 120) {
  requireBoard(board);
  return executeOperation(board, { op: 'claim', taskId, agentId, now, leaseMinutes });
}

function heartbeat(board, agentId, now = Date.now(), leaseMinutes = 120) {
  requireBoard(board);
  return executeOperation(board, { op: 'heartbeat', agentId, now, leaseMinutes });
}

function transition(board, taskId, agentId, status, handoff, now = Date.now(), leaseMinutes = 120) {
  requireBoard(board);
  return executeOperation(board, { op: 'transition', taskId, agentId, status, handoff, now, leaseMinutes });
}

function confirmDone(board, taskIdOrOpts, leadId, now = Date.now()) {
  requireBoard(board);
  let taskId = taskIdOrOpts;
  let actorId = leadId;
  let ts = now;
  if (isPlainObject(taskIdOrOpts)) {
    taskId = taskIdOrOpts.taskId;
    actorId = taskIdOrOpts.by !== undefined ? taskIdOrOpts.by : taskIdOrOpts.agentId;
    ts = taskIdOrOpts.now !== undefined ? taskIdOrOpts.now : Date.now();
  }
  return executeOperation(board, { op: 'confirmDone', taskId, agentId: actorId, now: ts });
}

module.exports = {
  spec,
  compiled,
  ContractError,
  LEASE_WARN_MS,
  STATUSES: spec.STATUSES,
  DASHBOARD_STATUS_ORDER: spec.DASHBOARD_STATUS_ORDER,
  TRANSITION_TABLE: spec.TRANSITION_TABLE,
  TRANSITIONS_BY_FROM: spec.TRANSITIONS_BY_FROM,
  hasLoneSurrogate,
  parseJsonStrict,
  canonicalJson,
  cloneJsonValue,
  canonicalScopeEntry,
  scopeKey,
  scopeKeys,
  scopeOverlap,
  parseRfc3339,
  parseNow,
  validNow,
  validLeaseMinutes,
  leaseExpired,
  reservesScope,
  scanTextDetailed,
  scanText,
  scanJsonValueDetailed,
  scanJsonValue,
  scanRawContentDetailed,
  safeDiagnosticId,
  getBoardRevision,
  requireExactlyOneLead,
  prepareOperation,
  validatePrepared,
  commitPrepared,
  executeOperation,
  replayCommands,
  replayTaskHistory,
  validateBoard,
  validateBoardContract: validateBoard,
  validateRegistryContract,
  validateLivePair,
  parseBoardStrict,
  parseRegistryStrict,
  parseLivePairStrict,
  parseCommandStrict,
  parseHarnessEventStrict,
  getLeaseState,
  computeSupervisionAlerts,
  claimTask,
  heartbeat,
  transition,
  confirmDone,
};
