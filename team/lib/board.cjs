'use strict';
/**
 * Team board core — pure functions, no I/O, no secrets.
 * Invariants:
 *  - a task has at most one active owner; owner is null only when not active;
 *  - overlapping file scopes cannot be actively claimed by two different
 *    agents at the same time (comparison on canonical scope);
 *  - an expired lease is dead: heartbeat/transition cannot resurrect it,
 *    the task must be re-claimed (claimed/in_progress only: `review` waits
 *    on the lead and `blocked` keeps its owner, neither can be hijacked
 *    by claiming after the lease lapses);
 *  - scope checks fail closed: an empty/invalid scope overlaps everything;
 *  - `done` is only reached from `review` via confirmDone() by the lead.
 */
const STATUSES = ['backlog', 'ready', 'claimed', 'in_progress', 'review', 'done', 'blocked'];
const ACTIVE = new Set(['claimed', 'in_progress', 'review']);
const CLAIMABLE = new Set(['ready']); // + expired claimed/in_progress (reclaim)
const TEAM = ['muse.mrbit', 'muse.h', 'muse.sro'];
const BOARD_SOURCE = 'team/board.json';

function canonicalId(value) {
  if (typeof value !== 'string') return null;
  const id = value.trim().toLowerCase();
  if (id === 'mese.mrbit') return 'muse.mrbit'; // legacy registry spelling
  return TEAM.includes(id) ? id : null;
}

/**
 * Canonical form of one scope entry, preserving case for display.
 * Returns null when the entry is not a usable repo-relative path:
 * empty, absolute, drive-letter, `.`/`..` segments, or glob wildcards
 * (wildcards make overlap undecidable, so they are rejected outright).
 */
function canonicalScopeEntry(entry) {
  if (typeof entry !== 'string') return null;
  // NFKC folds fullwidth/compatibility forms so they cannot bypass overlap.
  let s = entry.normalize('NFKC').trim().replace(/\\/g, '/');
  if (!s || /[\0-\x1f\x7f]/.test(s) || /[*?[\]{}:]/.test(s)) return null;
  if (s.startsWith('/') || /^[a-zA-Z]:/.test(s)) return null;
  s = s.replace(/\/{2,}/g, '/').replace(/\/+$/, '');
  if (!s || s === '.') return null;
  const rawSegments = s.split('/');
  if (rawSegments.some((seg) => seg === '..')) return null;
  const segments = rawSegments.filter((seg) => seg !== '' && seg !== '.');
  if (segments.length === 0) return null;
  // Windows strips a trailing dot/space per segment and treats ':' as an
  // alternate-data-stream separator: reject both so 'team./lib' or
  // 'team /lib' cannot alias 'team/lib' past the overlap check.
  if (segments.some((seg) => /[. ]$/.test(seg))) return null;
  return segments.join('/');
}

/** Comparison key: canonical + case-insensitive (safe across filesystems). */
function scopeKey(entry) {
  const c = canonicalScopeEntry(entry);
  // Case-insensitive on every filesystem; ß folds to ss like casefolding.
  return c === null ? null : c.toLowerCase().replace(/ß/g, 'ss');
}

function scopeKeys(scope) {
  if (!Array.isArray(scope) || scope.length === 0) return null;
  const keys = scope.map(scopeKey);
  return keys.includes(null) ? null : keys;
}

/**
 * Fail closed: an empty, non-array or invalid scope is unknown territory,
 * so it overlaps everything instead of silently overlapping nothing.
 */
function scopeOverlap(a, b) {
  const keysA = scopeKeys(a);
  const keysB = scopeKeys(b);
  if (keysA === null || keysB === null) return true;
  return keysA.some((p) => keysB.some((q) => p === q || p.startsWith(q + '/') || q.startsWith(p + '/')));
}

function leaseExpired(task, now) {
  // `review` never expires: it waits on the lead, keeps its scope reserved,
  // and only the lead (confirm/rework/blocked) or its owner moves it on.
  // Letting it lapse would free the scope, then rework would resurrect a
  // second overlapping owner and wedge the board in scope conflict.
  if (!task || task.status === 'review'
    || (!ACTIVE.has(task.status) && task.status !== 'blocked')) return false;
  if (typeof task.leaseUntil !== 'string') return true;
  const ts = Date.parse(task.leaseUntil);
  return !Number.isFinite(ts) || ts <= now;
}

function validLeaseMinutes(leaseMinutes) {
  return Number.isFinite(leaseMinutes) && leaseMinutes > 0;
}

function validNow(now) {
  return Number.isFinite(now);
}

// The publisher supplies the board version and its freshness deadline (epoch ms).
// Lease renewal must never extend the lifetime of the board snapshot.
function controlErrors(board, now) {
  const errors = [];
  if (!board || !Array.isArray(board.agents) || !Array.isArray(board.tasks)) {
    return ['board must have agents[] and tasks[]'];
  }
  if (!validNow(now)) errors.push('now must be a valid timestamp');
  if (!Array.isArray(board.sources) || board.sources.length !== 1
    || board.sources[0] !== BOARD_SOURCE || Object.hasOwn(board, 'source')) {
    errors.push(`exactly one board source required: ${BOARD_SOURCE}`);
  }
  if (!Number.isSafeInteger(board.version) || board.version < 1) errors.push('invalid board version');
  if (!Number.isFinite(board.freshUntil) || board.freshUntil <= now
    || board.stale || board.sample || board.connected === false) {
    errors.push('stale or unavailable board: writes locked');
  }
  const agentIds = new Set();
  let leads = 0;
  for (const a of board.agents) {
    const id = canonicalId(a?.id);
    if (!id) {
      errors.push(`unknown agent: ${a?.id}`);
      continue;
    }
    if (agentIds.has(id)) errors.push(`duplicate agent: ${id}`);
    agentIds.add(id);
    const role = id === 'muse.mrbit' ? 'team_lead' : 'member';
    if (a.role !== role) errors.push(`agent ${id}: bad role ${a.role}`);
    if (a.role === 'team_lead') leads += 1;
  }
  if (leads !== 1) errors.push(`exactly one team_lead required, got ${leads}`);
  for (const t of board.tasks) {
    if (t?.owner == null) continue;
    if (typeof t.owner !== 'string' || !t.owner.trim()) {
      errors.push(`task ${t.id}: owner must be an agent id or null`);
    } else if (!agentIds.has(canonicalId(t.owner))) {
      errors.push(`task ${t.id}: unknown owner ${t.owner}`);
    }
  }
  return errors;
}

function validateBoard(board, now = Date.now()) {
  const errors = controlErrors(board, now);
  if (errors.length) return errors;

  const taskIds = new Set();
  for (const t of board.tasks) {
    if (!t || typeof t.id !== 'string' || !t.id.trim()) { errors.push('task missing id'); continue; }
    if (taskIds.has(t.id)) errors.push(`duplicate task: ${t.id}`);
    taskIds.add(t.id);
    if (!STATUSES.includes(t.status)) errors.push(`task ${t.id}: bad status ${t.status}`);
    if (ACTIVE.has(t.status) && !t.owner) errors.push(`task ${t.id}: active without owner (owner is null)`);
    if (t.status === 'blocked' && !t.owner) errors.push(`task ${t.id}: blocked without owner (owner is null)`);
    if ((t.status === 'backlog' || t.status === 'ready') && t.owner != null) {
      errors.push(`task ${t.id}: ${t.status} task must have owner null, got ${t.owner}`);
    }
    if ((t.status === 'backlog' || t.status === 'ready') && t.leaseUntil != null) {
      errors.push(`task ${t.id}: ${t.status} task must have leaseUntil null`);
    }
    if (ACTIVE.has(t.status) && !Number.isFinite(Date.parse(t.leaseUntil || ''))) {
      errors.push(`task ${t.id}: active without valid leaseUntil`);
    }
    if (t.leaseUntil != null && !Number.isFinite(Date.parse(t.leaseUntil))) {
      errors.push(`task ${t.id}: leaseUntil is not a valid date-time`);
    }
    // scope: non-empty list of canonical repo-relative paths, no duplicates.
    if (!Array.isArray(t.scope) || t.scope.length === 0) {
      errors.push(`task ${t.id}: scope[] required`);
    } else {
      const seen = new Set();
      for (const entry of t.scope) {
        const key = scopeKey(entry);
        if (key === null) errors.push(`task ${t.id}: invalid scope entry ${JSON.stringify(entry)}`);
        else if (seen.has(key)) errors.push(`task ${t.id}: duplicate scope entry ${entry}`);
        else seen.add(key);
      }
    }
    if (t.history !== undefined && !Array.isArray(t.history)) errors.push(`task ${t.id}: history must be an array`);
    if (t.status === 'review' || t.status === 'done') {
      for (const field of ['summary', 'evidence', 'nextStep']) {
        if (!t.handoff || !String(t.handoff[field] || '').trim()) {
          errors.push(`task ${t.id}: handoff.${field} required in ${t.status}`);
        }
      }
    }
    if (t.status === 'done' && canonicalId(t.confirmedBy) !== 'muse.mrbit') {
      errors.push(`task ${t.id}: done without lead confirmation (confirmedBy must be muse.mrbit)`);
    }
  }
  // Scope conflicts count only between live (unexpired) active tasks of
  // different owners; an expired lease no longer blocks anyone.
  const active = board.tasks.filter((t) => t && ACTIVE.has(t.status) && t.owner && !leaseExpired(t, now));
  for (let i = 0; i < active.length; i += 1) {
    for (let j = i + 1; j < active.length; j += 1) {
      if (canonicalId(active[i].owner) !== canonicalId(active[j].owner) && scopeOverlap(active[i].scope, active[j].scope)) {
        errors.push(`scope conflict: ${active[i].id} vs ${active[j].id}`);
      }
    }
  }
  return errors;
}

function requireWritableBoard(board, now) {
  const errors = controlErrors(board, now);
  if (errors.length) throw new Error(errors.join('; '));
}

function requireAgent(board, agentId) {
  const id = canonicalId(agentId);
  const agent = id && board.agents.find((a) => canonicalId(a.id) === id);
  if (!agent) throw new Error(`unknown agent: ${agentId}`);
  return agent;
}

function requireBoardAck(board, id, ack) {
  if (ack?.event !== 'board_ack' || ack.version !== board.version) {
    throw new Error(`${id}: board ACK required for version ${board.version}`);
  }
  const ids = ack.taskIds;
  const tasks = new Set(board.tasks.map((t) => t?.id));
  if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length
    || ids.some((taskId) => typeof taskId !== 'string' || !tasks.has(taskId))) {
    throw new Error(`${id}: invalid board ACK task IDs`);
  }
  if (id === 'muse.sro' && (!ids.includes('T-003') || !ids.includes('T-005'))) {
    throw new Error('muse.sro: board ACK must include T-003 and T-005');
  }
}

function ackBoard(board, agentId, ack, now = Date.now()) {
  requireWritableBoard(board, now);
  const agent = requireAgent(board, agentId);
  requireBoardAck(board, canonicalId(agent.id), ack);
  agent.boardAck = { event: 'board_ack', version: board.version, taskIds: [...ack.taskIds] };
}

function claimTask(board, taskId, agentId, now = Date.now(), leaseMinutes = 120) {
  if (!validLeaseMinutes(leaseMinutes)) throw new Error(`leaseMinutes must be > 0, got ${leaseMinutes}`);
  // A pre-existing scope conflict between two other tasks must not deadlock
  // claiming an unrelated ready task; the clash check below still guards
  // this task's own scope, and owners/lead can release the conflicting pair.
  const errors = validateBoard(board, now).filter((e) => {
    const m = /^scope conflict: (.+) vs (.+)$/.exec(e);
    return !m || m[1] === taskId || m[2] === taskId;
  });
  if (errors.length) throw new Error(errors.join('; '));
  agentId = canonicalId(requireAgent(board, agentId).id);
  const task = board.tasks.find((t) => t && t.id === taskId);
  if (!task) throw new Error(`unknown task: ${taskId}`);
  for (const id of TEAM) {
    const ack = requireAgent(board, id).boardAck;
    requireBoardAck(board, id, ack);
    if (id === agentId && !ack.taskIds.includes(taskId)) {
      throw new Error(`${id}: board ACK missing task ${taskId}`);
    }
  }

  const expired = leaseExpired(task, now);
  // Only claimed/in_progress can be reclaimed. Review (awaiting lead) and
  // blocked (owner waiting on a dependency) are never claimable, expired
  // lease or not: claiming them would hijack the owner's handoff/work.
  const reclaim = expired && (task.status === 'claimed' || task.status === 'in_progress');
  if (!CLAIMABLE.has(task.status) && !reclaim
    && !(ACTIVE.has(task.status) && !expired)) {
    throw new Error(`task ${taskId} in status ${task.status} cannot be claimed`
      + (task.status === 'review' ? ' (awaiting lead confirmation)'
        : task.status === 'blocked' ? ' (blocked tasks keep their owner; lead/owner releases to ready)' : ''));
  }
  if (task.status === 'review') {
    throw new Error(`task ${taskId} in status review cannot be claimed (awaiting lead confirmation)`);
  }
  // Idempotent re-claim: same owner, lease still live -> no mutation at all
  // (status, lease and history stay exactly as they were).
  if (ACTIVE.has(task.status) && !expired) {
    if (canonicalId(task.owner) === agentId) return task;
    throw new Error(`task ${taskId} already owned by ${task.owner}`);
  }
  const clash = board.tasks.find((t) => t && t.id !== taskId && ACTIVE.has(t.status)
    && t.owner && canonicalId(t.owner) !== agentId && !leaseExpired(t, now) && scopeOverlap(t.scope, task.scope));
  if (clash) throw new Error(`scope overlaps active task ${clash.id} owned by ${clash.owner}`);

  const previousOwner = reclaim ? canonicalId(task.owner) : null;
  task.scope = task.scope.map(canonicalScopeEntry);
  task.owner = agentId;
  task.status = 'claimed';
  task.claimedAt = new Date(now).toISOString();
  task.leaseUntil = new Date(now + leaseMinutes * 60000).toISOString();
  task.history = [...(Array.isArray(task.history) ? task.history : []),
    { at: task.claimedAt, by: agentId, event: reclaim ? 'reclaim' : 'claim', ...(previousOwner ? { previousOwner } : {}) }];
  return task;
}

function heartbeat(board, agentId, now = Date.now(), leaseMinutes = 120) {
  requireWritableBoard(board, now);
  if (!validLeaseMinutes(leaseMinutes)) throw new Error(`leaseMinutes must be > 0, got ${leaseMinutes}`);
  agentId = canonicalId(requireAgent(board, agentId).id);
  let renewed = 0;
  for (const t of board.tasks) {
    if (!t) continue;
    // Only live leases renew. An expired/missing/invalid lease stays dead (re-claim
    // instead); `review` waits on the lead, so it is not heartbeated.
    // `blocked` does heartbeat: its owner is alive, just waiting.
    if ((t.status === 'claimed' || t.status === 'in_progress' || t.status === 'blocked')
      && canonicalId(t.owner) === agentId && !leaseExpired(t, now)) {
      t.leaseUntil = new Date(now + leaseMinutes * 60000).toISOString();
      renewed += 1;
    }
  }
  return renewed;
}

const TRANSITIONS = {
  claimed: ['in_progress', 'blocked', 'ready'],
  in_progress: ['review', 'blocked', 'ready'],
  review: ['in_progress', 'blocked'], // rework / blocked; done only via confirmDone
  blocked: ['ready'],
  backlog: ['ready'],
  ready: [],
  done: [],
};

function transition(board, taskId, agentId, status, handoff, now = Date.now(), leaseMinutes = 120) {
  requireWritableBoard(board, now);
  const agent = requireAgent(board, agentId);
  agentId = canonicalId(agent.id);
  const task = board.tasks.find((t) => t && t.id === taskId);
  if (!task) throw new Error(`unknown task: ${taskId}`);
  if (!STATUSES.includes(status)) throw new Error(`bad status: ${status}`);
  if (status === 'done') throw new Error('done requires lead confirmation via confirmDone() from review');
  const isLead = agent.role === 'team_lead';
  if (task.status === 'backlog' && status === 'ready') { // lead publishes work
    if (!isLead) throw new Error(`only the team_lead can move backlog -> ready, ${agentId} is not lead`);
  } else if (!task.owner) {
    // Lead rescue: an ownerless blocked task would otherwise be stuck
    // forever (not claimable, nobody can transition it).
    if (!(isLead && task.status === 'blocked' && status === 'ready')) {
      throw new Error(`task ${taskId} has no owner (owner is null); claim it first`);
    }
  } else if (canonicalId(task.owner) !== agentId
    && !(isLead && (task.status === 'review'
      // Lead rescue release: blocked or expired-lease work back to ready.
      || (status === 'ready' && (task.status === 'blocked' || leaseExpired(task, now)))))) {
    throw new Error(`task ${taskId} is owned by ${task.owner}, not ${agentId}`);
  }
  // Releasing to ready is always allowed for owner/lead, even on a dead
  // lease: giving work back cannot resurrect ownership, and refusing it
  // deadlocks blocked/expired tasks that nobody may claim.
  if (leaseExpired(task, now) && task.status !== 'review' && status !== 'ready') {
    throw new Error(`task ${taskId} lease expired at ${task.leaseUntil}; re-claim before transitioning`);
  }
  if (!(TRANSITIONS[task.status] || []).includes(status)) {
    throw new Error(`task ${taskId}: transition ${task.status} -> ${status} not allowed`);
  }
  if (status === 'review') {
    for (const field of ['summary', 'evidence', 'nextStep']) {
      if (!handoff || !String(handoff[field] || '').trim()) {
        throw new Error(`handoff.${field} required before review`);
      }
    }
    task.handoff = { ...handoff, by: agentId, at: new Date(now).toISOString() };
  }
  const fromReview = task.status === 'review';
  if (fromReview && status === 'in_progress') {
    // Rework re-enters active work: it must not collide with a scope that
    // was claimed meanwhile (fail-closed overlap included).
    const clash = board.tasks.find((t) => t && t.id !== taskId && ACTIVE.has(t.status)
      && t.owner && canonicalId(t.owner) !== canonicalId(task.owner) && !leaseExpired(t, now) && scopeOverlap(t.scope, task.scope));
    if (clash) throw new Error(`scope overlaps active task ${clash.id} owned by ${clash.owner}; resolve before rework`);
  }
  if (fromReview && status === 'in_progress' && !validLeaseMinutes(leaseMinutes)) {
    throw new Error(`leaseMinutes must be > 0, got ${leaseMinutes}`);
  }
  task.status = status;
  if (status === 'ready') { task.owner = null; task.leaseUntil = null; } // release
  if (fromReview && status === 'in_progress') { // rework gets a fresh lease
    task.leaseUntil = new Date(now + leaseMinutes * 60000).toISOString();
  }
  task.history = [...(Array.isArray(task.history) ? task.history : []), { at: new Date(now).toISOString(), by: agentId, event: status }];
  return task;
}

/** Lead-only gate: review -> done. Idempotent for the same lead. */
function confirmDone(board, taskIdOrOpts, leadId, now = Date.now()) {
  let taskId = taskIdOrOpts;
  if (taskIdOrOpts && typeof taskIdOrOpts === 'object') {
    taskId = taskIdOrOpts.taskId;
    leadId = taskIdOrOpts.by;
    now = taskIdOrOpts.now !== undefined ? taskIdOrOpts.now : Date.now();
  }
  requireWritableBoard(board, now);
  const agent = requireAgent(board, leadId);
  leadId = canonicalId(agent.id);
  if (agent.role !== 'team_lead') throw new Error(`only the team_lead can confirm done, ${leadId} is ${agent.role}`);
  const task = board.tasks.find((t) => t && t.id === taskId);
  if (!task) throw new Error(`unknown task: ${taskId}`);
  if (task.status === 'done' && canonicalId(task.confirmedBy) === leadId) return task; // idempotent
  if (task.status !== 'review') throw new Error(`task ${taskId} must be in review to confirm done, got ${task.status}`);
  if (!task.owner) throw new Error(`task ${taskId} has no owner (owner is null); cannot confirm done`);
  for (const field of ['summary', 'evidence', 'nextStep']) {
    if (!task.handoff || !String(task.handoff[field] || '').trim()) {
      throw new Error(`handoff.${field} required before done`);
    }
  }
  task.status = 'done';
  task.confirmedBy = leadId;
  task.confirmedAt = new Date(now).toISOString();
  task.selfConfirmed = canonicalId(task.owner) === leadId; // transparent when lead did the work
  task.leaseUntil = null;
  task.history = [...(Array.isArray(task.history) ? task.history : []), { at: task.confirmedAt, by: leadId, event: 'done' }];
  return task;
}

module.exports = {
  STATUSES, canonicalScopeEntry, scopeOverlap, leaseExpired,
  validateBoard, ackBoard, claimTask, heartbeat, transition, confirmDone,
};
