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
const AGENT_ID = /^[a-z0-9._-]+$/;
const HISTORY_EVENTS = new Set(['claim', 'reclaim', 'claimed', 'in_progress', 'blocked', 'ready', 'review', 'done']);

/**
 * Canonical form of one scope entry, preserving case for display.
 * Returns null when the entry is not a usable repo-relative path:
 * empty, absolute, drive-letter, `.`/`..` segments, or glob wildcards
 * (wildcards make overlap undecidable, so they are rejected outright).
 */
function canonicalScopeEntry(entry) {
  if (typeof entry !== 'string') return null;
  // NFC only: compatibility forms (fullwidth, ligatures) and ß are distinct
  // path bytes on disk; folding them (NFKC, ß->ss) invents overlaps between
  // different files (straße.md vs strasse.md) and blocks valid claims.
  let s = entry.normalize('NFC').trim().replace(/\\/g, '/');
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
  // Case-insensitive on every filesystem; no ß->ss fold (see above).
  return c === null ? null : c.toLowerCase();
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

// One timezone-independent RFC3339 parser for every board timestamp. Numeric
// milliseconds are accepted only for API `now`, never for persisted fields.
function parseRfc3339(value) {
  if (typeof value !== 'string') return NaN;
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!m) return NaN;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month < 1 || month > 12 || day < 1 || day > days[month - 1]
      || hour > 23 || minute > 59 || second > 59) return NaN;
  if (m[7] !== 'Z' && (Number(m[7].slice(1, 3)) > 23 || Number(m[7].slice(4, 6)) > 59)) return NaN;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : NaN;
}
function parseNow(value) {
  const time = typeof value === 'number' ? value : parseRfc3339(value);
  return Number.isFinite(time) && Math.abs(time) <= 8640000000000000 ? time : NaN;
}

function leaseExpired(task, now) {
  // `review` never expires: it waits on the lead, keeps its scope reserved,
  // and only the lead (confirm/rework/blocked) or its owner moves it on.
  // Letting it lapse would free the scope, then rework would resurrect a
  // second overlapping owner and wedge the board in scope conflict.
  if (!task || task.status === 'review'
    || (!ACTIVE.has(task.status) && task.status !== 'blocked')) return false;
  if (typeof task.leaseUntil !== 'string') return true;
  const ts = parseRfc3339(task.leaseUntil);
  const nowMs = parseNow(now);
  return !Number.isFinite(ts) || !Number.isFinite(nowMs) || ts <= nowMs;
}

// Review reserves scope until the lead acts. Blocked work keeps its owner
// but never reserves scope, and conflicts only exist across different owners.
function reservesScope(task, now) {
  return Boolean(task && ACTIVE.has(task.status) && task.owner && !leaseExpired(task, now));
}

function validLeaseMinutes(leaseMinutes) {
  return Number.isFinite(leaseMinutes) && leaseMinutes > 0;
}

function validNow(now) {
  return Number.isFinite(parseNow(now));
}

function validateBoard(board, now = Date.now()) {
  const errors = [];
  if (!validNow(now)) return ['now must be a valid timestamp'];
  now = parseNow(now);
  if (!board || !Array.isArray(board.agents) || !Array.isArray(board.tasks)) {
    return ['board must have agents[] and tasks[]'];
  }
  const agentIds = new Set();
  let leads = 0;
  for (const a of board.agents) {
    if (!a || typeof a.id !== 'string' || !AGENT_ID.test(a.id)) {
      errors.push(`agent bad id: ${a && a.id}`);
      continue;
    }
    if (agentIds.has(a.id)) errors.push(`duplicate agent: ${a.id}`);
    agentIds.add(a.id);
    if (!['team_lead', 'member'].includes(a.role)) errors.push(`agent ${a.id}: bad role ${a.role}`);
    if (a.role === 'team_lead') leads += 1;
  }
  if (leads !== 1) errors.push(`exactly one team_lead required, got ${leads}`);
  const leadId = (board.agents.find((a) => a && a.role === 'team_lead') || {}).id;

  const taskIds = new Set();
  for (const t of board.tasks) {
    if (!t || typeof t.id !== 'string' || !t.id.trim()) { errors.push('task missing id'); continue; }
    if (taskIds.has(t.id)) errors.push(`duplicate task: ${t.id}`);
    taskIds.add(t.id);
    if (!STATUSES.includes(t.status)) errors.push(`task ${t.id}: bad status ${t.status}`);
    if (typeof t.title !== 'string' || !t.title.trim()) errors.push(`task ${t.id}: title must be a non-empty string`);
    // owner: null is the only "no owner" value; active tasks must have one.
    if (t.owner !== null && t.owner !== undefined) {
      if (typeof t.owner !== 'string' || !t.owner.trim()) {
        errors.push(`task ${t.id}: owner must be an agent id or null`);
      } else if (!agentIds.has(t.owner)) {
        errors.push(`task ${t.id}: unknown owner ${t.owner}`);
      }
    }
    if (ACTIVE.has(t.status) && !t.owner) errors.push(`task ${t.id}: active without owner (owner is null)`);
    if (t.status === 'blocked' && !t.owner) errors.push(`task ${t.id}: blocked without owner (owner is null)`);
    if ((t.status === 'backlog' || t.status === 'ready') && t.owner != null) {
      errors.push(`task ${t.id}: ${t.status} task must have owner null, got ${t.owner}`);
    }
    if ((['backlog', 'ready'].includes(t.status) && t.leaseUntil != null)
      || (t.status === 'done' && t.leaseUntil !== null)) {
      errors.push(`task ${t.id}: ${t.status} task must have leaseUntil null`);
    }
    if (ACTIVE.has(t.status) && !Number.isFinite(parseRfc3339(t.leaseUntil))) {
      errors.push(`task ${t.id}: active without valid leaseUntil`);
    }
    if (t.leaseUntil != null && !Number.isFinite(parseRfc3339(t.leaseUntil))) {
      errors.push(`task ${t.id}: leaseUntil is not a valid date-time`);
    }
    if (t.claimedAt != null && !Number.isFinite(parseRfc3339(t.claimedAt))) errors.push(`task ${t.id}: invalid claimedAt`);
    if (t.confirmedAt !== undefined && !Number.isFinite(parseRfc3339(t.confirmedAt))) errors.push(`task ${t.id}: invalid confirmedAt`);
    if (t.confirmedBy !== undefined && (typeof t.confirmedBy !== 'string' || !AGENT_ID.test(t.confirmedBy))) errors.push(`task ${t.id}: invalid confirmedBy`);
    if (t.selfConfirmed !== undefined && typeof t.selfConfirmed !== 'boolean') errors.push(`task ${t.id}: selfConfirmed must be a boolean`);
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
    if (t.history !== undefined && !Array.isArray(t.history)) {
      errors.push(`task ${t.id}: history must be an array`);
    } else if (Array.isArray(t.history)) {
      let previousAt = -Infinity;
      for (const h of t.history) {
        if (!h || typeof h !== 'object' || Array.isArray(h)
          || !HISTORY_EVENTS.has(h.event) || !agentIds.has(h.by)
          || !Number.isFinite(parseRfc3339(h.at))) {
          errors.push(`task ${t.id}: history event must have valid at/by/event`);
          break;
        }
        const at = parseRfc3339(h.at);
        if (at < previousAt) { errors.push(`task ${t.id}: history events out of order`); break; }
        previousAt = at;
      }
    }
    if (t.handoff !== undefined && (t.handoff === null || typeof t.handoff !== 'object' || Array.isArray(t.handoff))) {
      errors.push(`task ${t.id}: handoff must be an object`);
    } else if (t.handoff !== undefined) {
      for (const field of ['summary', 'evidence', 'nextStep']) {
        if (t.handoff[field] !== undefined && typeof t.handoff[field] !== 'string') errors.push(`task ${t.id}: handoff.${field} must be a string`);
      }
    }
    if (t.status === 'review' || t.status === 'done') {
      for (const field of ['summary', 'evidence', 'nextStep']) {
        if (!t.handoff || typeof t.handoff[field] !== 'string' || !t.handoff[field].trim()) {
          errors.push(`task ${t.id}: handoff.${field} required in ${t.status}`);
        }
      }
    }
    // Genuine done is only reachable via claim -> review -> confirmDone, so
    // it always carries its owner and a non-empty history. Ownerless or
    // history-free done is fabricated state, however valid the handoff.
    if (t.status === 'done' && !t.owner) errors.push(`task ${t.id}: done without owner (owner is null)`);
    if (t.status === 'done') {
      const history = Array.isArray(t.history) ? t.history : [];
      const final = history[history.length - 1];
      const reviewIndex = history.map((h) => h && h.event).lastIndexOf('review');
      const review = reviewIndex >= 0 ? history[reviewIndex] : null;
      const claimed = history.slice(0, Math.max(reviewIndex, 0)).some((h) => h
        && (h.event === 'claim' || h.event === 'reclaim' || h.event === 'claimed')
        && h.by === t.owner);
      if (!history.length) errors.push(`task ${t.id}: done without history`);
      if (!final || final.event !== 'done' || final.by !== leadId
        || !Number.isFinite(parseRfc3339(final.at))) {
        errors.push(`task ${t.id}: done history must end with lead confirmation`);
      }
      if (!review || review.by !== t.owner || !claimed) {
        errors.push(`task ${t.id}: done history must show owner claim then review`);
      }
      if (history.filter((h) => h && h.event === 'done').length > 1) {
        errors.push(`task ${t.id}: done history must not have duplicate done events`);
      }
      if (reviewIndex >= 0 && reviewIndex !== history.length - 2) {
        errors.push(`task ${t.id}: done history must not have intervening events between review and done`);
      }
      if (t.confirmedBy !== leadId) {
        errors.push(`task ${t.id}: done without lead confirmation (confirmedBy must be ${leadId})`);
      }
      if (!Number.isFinite(parseRfc3339(t.confirmedAt))
        || !final || parseRfc3339(t.confirmedAt) !== parseRfc3339(final.at)) {
        errors.push(`task ${t.id}: confirmedAt must match final done history event`);
      }
      if (t.selfConfirmed !== (t.owner === leadId)) {
        errors.push(`task ${t.id}: selfConfirmed must match owner/team_lead`);
      }
    } else if (t.confirmedBy !== undefined || t.confirmedAt !== undefined || t.selfConfirmed !== undefined) {
      errors.push(`task ${t.id}: confirmation fields are only valid when done`);
    }
  }
  // Scope conflicts count only between live (unexpired) active tasks of
  // different owners; an expired lease no longer blocks anyone.
  const active = board.tasks.filter((t) => reservesScope(t, now));
  for (let i = 0; i < active.length; i += 1) {
    for (let j = i + 1; j < active.length; j += 1) {
      if (active[i].owner !== active[j].owner && scopeOverlap(active[i].scope, active[j].scope)) {
        errors.push(`scope conflict: ${active[i].id} vs ${active[j].id}`);
      }
    }
  }
  return errors;
}

function requireBoard(board) {
  if (!board || !Array.isArray(board.agents) || !Array.isArray(board.tasks)) {
    throw new Error('board must have agents[] and tasks[]');
  }
}

function requireAgent(board, agentId) {
  const agent = board.agents.find((a) => a && a.id === agentId);
  if (!agent) throw new Error(`unknown agent: ${agentId}`);
  return agent;
}

function claimTask(board, taskId, agentId, now = Date.now(), leaseMinutes = 120) {
  requireBoard(board);
  if (!validNow(now)) throw new Error('now must be a valid timestamp');
  now = parseNow(now);
  if (!validLeaseMinutes(leaseMinutes)) throw new Error(`leaseMinutes must be > 0, got ${leaseMinutes}`);
  // A pre-existing scope conflict between two other tasks must not deadlock
  // claiming an unrelated ready task; the clash check below still guards
  // this task's own scope, and owners/lead can release the conflicting pair.
  const errors = validateBoard(board, now).filter((e) => {
    const m = /^scope conflict: (.+) vs (.+)$/.exec(e);
    return !m || m[1] === taskId || m[2] === taskId;
  });
  if (errors.length) throw new Error(errors.join('; '));
  requireAgent(board, agentId);
  const task = board.tasks.find((t) => t && t.id === taskId);
  if (!task) throw new Error(`unknown task: ${taskId}`);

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
  if (ACTIVE.has(task.status) && task.owner === agentId && !expired) return task;
  if (ACTIVE.has(task.status) && task.owner !== agentId && !expired) {
    throw new Error(`task ${taskId} already owned by ${task.owner}`);
  }
  const clash = board.tasks.find((t) => reservesScope(t, now) && t.id !== taskId
    && t.owner !== agentId && scopeOverlap(t.scope, task.scope));
  if (clash) throw new Error(`scope overlaps active task ${clash.id} owned by ${clash.owner}`);

  const previousOwner = reclaim ? task.owner : null;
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
  requireBoard(board);
  if (!validNow(now)) throw new Error('now must be a valid timestamp');
  now = parseNow(now);
  if (!validLeaseMinutes(leaseMinutes)) throw new Error(`leaseMinutes must be > 0, got ${leaseMinutes}`);
  requireAgent(board, agentId);
  let renewed = 0;
  for (const t of board.tasks) {
    if (!t) continue;
    // Only live leases renew. An expired/missing/invalid lease stays dead (re-claim
    // instead); `review` waits on the lead, so it is not heartbeated.
    // `blocked` does heartbeat: its owner is alive, just waiting.
    if ((t.status === 'claimed' || t.status === 'in_progress' || t.status === 'blocked')
      && t.owner === agentId && !leaseExpired(t, now)) {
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
  requireBoard(board);
  if (!validNow(now)) throw new Error('now must be a valid timestamp');
  now = parseNow(now);
  requireAgent(board, agentId);
  const task = board.tasks.find((t) => t && t.id === taskId);
  if (!task) throw new Error(`unknown task: ${taskId}`);
  if (!STATUSES.includes(status)) throw new Error(`bad status: ${status}`);
  if (status === 'done') throw new Error('done requires lead confirmation via confirmDone() from review');
  const isLead = board.agents.some((a) => a && a.id === agentId && a.role === 'team_lead');
  if (task.status === 'backlog' && status === 'ready') { // lead publishes work
    if (!isLead) throw new Error(`only the team_lead can move backlog -> ready, ${agentId} is not lead`);
  } else if (!task.owner) {
    // Lead rescue: an ownerless blocked task would otherwise be stuck
    // forever (not claimable, nobody can transition it).
    if (!(isLead && task.status === 'blocked' && status === 'ready')) {
      throw new Error(`task ${taskId} has no owner (owner is null); claim it first`);
    }
  } else if (task.owner !== agentId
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
      if (!handoff || typeof handoff !== 'object' || Array.isArray(handoff) || typeof handoff[field] !== 'string' || !handoff[field].trim()) {
        throw new Error(`handoff.${field} required before review`);
      }
    }
    task.handoff = { ...handoff, by: agentId, at: new Date(now).toISOString() };
  }
  const fromReview = task.status === 'review';
  if (fromReview && status === 'in_progress') {
    // Rework re-enters active work: it must not collide with a scope that
    // was claimed meanwhile (fail-closed overlap included).
    const clash = board.tasks.find((t) => reservesScope(t, now) && t.id !== taskId
      && t.owner !== task.owner && scopeOverlap(t.scope, task.scope));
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
  requireBoard(board);
  let taskId = taskIdOrOpts;
  if (taskIdOrOpts && typeof taskIdOrOpts === 'object') {
    taskId = taskIdOrOpts.taskId;
    leadId = taskIdOrOpts.by;
    now = taskIdOrOpts.now !== undefined ? taskIdOrOpts.now : Date.now();
  }
  if (!validNow(now)) throw new Error('now must be a valid timestamp');
  now = parseNow(now);
  const agent = requireAgent(board, leadId);
  if (agent.role !== 'team_lead') throw new Error(`only the team_lead can confirm done, ${leadId} is ${agent.role}`);
  const task = board.tasks.find((t) => t && t.id === taskId);
  if (!task) throw new Error(`unknown task: ${taskId}`);
  if (task.status === 'done' && task.confirmedBy === leadId) return task; // idempotent
  if (task.status !== 'review') throw new Error(`task ${taskId} must be in review to confirm done, got ${task.status}`);
  if (!task.owner) throw new Error(`task ${taskId} has no owner (owner is null); cannot confirm done`);
  for (const field of ['summary', 'evidence', 'nextStep']) {
    if (!task.handoff || typeof task.handoff !== 'object' || Array.isArray(task.handoff) || typeof task.handoff[field] !== 'string' || !task.handoff[field].trim()) {
      throw new Error(`handoff.${field} required before done`);
    }
  }
  task.status = 'done';
  task.confirmedBy = leadId;
  task.confirmedAt = new Date(now).toISOString();
  task.selfConfirmed = task.owner === leadId; // transparent when lead did the work
  task.leaseUntil = null;
  task.history = [...(Array.isArray(task.history) ? task.history : []), { at: task.confirmedAt, by: leadId, event: 'done' }];
  return task;
}

module.exports = {
  STATUSES, canonicalScopeEntry, scopeOverlap, leaseExpired, parseRfc3339,
  validateBoard, claimTask, heartbeat, transition, confirmDone,
};
