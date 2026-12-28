'use strict';
/**
 * Team board core — pure functions, no I/O, no secrets.
 * Invariant: a task has at most one active owner; overlapping file scopes
 * cannot be actively claimed by two different agents at the same time.
 */
const STATUSES = ['backlog', 'ready', 'claimed', 'in_progress', 'review', 'done', 'blocked'];
const ACTIVE = new Set(['claimed', 'in_progress', 'review']);

function scopeOverlap(a = [], b = []) {
  const norm = (s) => String(s).replace(/\\/g, '/').replace(/\/+$/, '');
  return a.some((x) => b.some((y) => {
    const p = norm(x); const q = norm(y);
    return p === q || p.startsWith(q + '/') || q.startsWith(p + '/');
  }));
}

function leaseExpired(task, now) {
  return ACTIVE.has(task.status) && task.leaseUntil && Date.parse(task.leaseUntil) <= now;
}

function validateBoard(board) {
  const errors = [];
  if (!board || !Array.isArray(board.agents) || !Array.isArray(board.tasks)) {
    return ['board must have agents[] and tasks[]'];
  }
  const agentIds = new Set();
  let leads = 0;
  for (const a of board.agents) {
    if (!a.id) errors.push('agent missing id');
    if (agentIds.has(a.id)) errors.push(`duplicate agent: ${a.id}`);
    agentIds.add(a.id);
    if (a.role === 'team_lead') leads += 1;
  }
  if (leads !== 1) errors.push(`exactly one team_lead required, got ${leads}`);
  const taskIds = new Set();
  for (const t of board.tasks) {
    if (!t.id) errors.push('task missing id');
    if (taskIds.has(t.id)) errors.push(`duplicate task: ${t.id}`);
    taskIds.add(t.id);
    if (!STATUSES.includes(t.status)) errors.push(`task ${t.id}: bad status ${t.status}`);
    if (ACTIVE.has(t.status) && !t.owner) errors.push(`task ${t.id}: active without owner`);
    if (t.owner && !agentIds.has(t.owner)) errors.push(`task ${t.id}: unknown owner ${t.owner}`);
    if (!Array.isArray(t.scope) || t.scope.length === 0) errors.push(`task ${t.id}: scope[] required`);
  }
  const active = board.tasks.filter((t) => ACTIVE.has(t.status));
  for (let i = 0; i < active.length; i += 1) {
    for (let j = i + 1; j < active.length; j += 1) {
      if (active[i].owner !== active[j].owner && scopeOverlap(active[i].scope, active[j].scope)) {
        errors.push(`scope conflict: ${active[i].id} vs ${active[j].id}`);
      }
    }
  }
  return errors;
}

function claimTask(board, taskId, agentId, now = Date.now(), leaseMinutes = 120) {
  const errors = validateBoard(board);
  if (errors.length) throw new Error(errors.join('; '));
  const task = board.tasks.find((t) => t.id === taskId);
  if (!task) throw new Error(`unknown task: ${taskId}`);
  if (!board.agents.some((a) => a.id === agentId)) throw new Error(`unknown agent: ${agentId}`);
  if (ACTIVE.has(task.status) && task.owner !== agentId && !leaseExpired(task, now)) {
    throw new Error(`task ${taskId} already owned by ${task.owner}`);
  }
  const clash = board.tasks.find((t) => t.id !== taskId && ACTIVE.has(t.status)
    && t.owner !== agentId && !leaseExpired(t, now) && scopeOverlap(t.scope, task.scope));
  if (clash) throw new Error(`scope overlaps active task ${clash.id} owned by ${clash.owner}`);
  task.owner = agentId;
  task.status = 'claimed';
  task.claimedAt = new Date(now).toISOString();
  task.leaseUntil = new Date(now + leaseMinutes * 60000).toISOString();
  task.history = [...(task.history || []), { at: task.claimedAt, by: agentId, event: 'claim' }];
  return task;
}

function heartbeat(board, agentId, now = Date.now(), leaseMinutes = 120) {
  let renewed = 0;
  for (const t of board.tasks) {
    if (ACTIVE.has(t.status) && t.owner === agentId) {
      t.leaseUntil = new Date(now + leaseMinutes * 60000).toISOString();
      renewed += 1;
    }
  }
  return renewed;
}

function transition(board, taskId, agentId, status, handoff, now = Date.now()) {
  const task = board.tasks.find((t) => t.id === taskId);
  if (!task) throw new Error(`unknown task: ${taskId}`);
  if (task.owner !== agentId) throw new Error(`task ${taskId} is owned by ${task.owner}, not ${agentId}`);
  if (!STATUSES.includes(status)) throw new Error(`bad status: ${status}`);
  if (status === 'done' || status === 'review') {
    for (const field of ['summary', 'evidence', 'nextStep']) {
      if (!handoff || !String(handoff[field] || '').trim()) {
        throw new Error(`handoff.${field} required before ${status}`);
      }
    }
    task.handoff = { ...handoff, by: agentId, at: new Date(now).toISOString() };
  }
  task.status = status;
  task.history = [...(task.history || []), { at: new Date(now).toISOString(), by: agentId, event: status }];
  return task;
}

module.exports = { STATUSES, scopeOverlap, validateBoard, claimTask, heartbeat, transition };
