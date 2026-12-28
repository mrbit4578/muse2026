'use strict';
// River round3+4+5: deleting live board/registry must FAIL CI, never skip.
// Schema-equivalent validation (mirror board.schema.json + board.cjs
// cross-field) without heavy ajv dependency: small fail-closed validator
// proven by mutation tests. Messages are FIXED field labels only — values
// never printed, so a secret in owner/teamLead/JSON key cannot leak to logs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { validateBoard, canonicalScopeEntry } = require('../team/lib/board.cjs');
const boardPath = path.join(__dirname, '..', 'team', 'board.json');
const regPath = path.join(__dirname, '..', 'team', 'registry.json');
const STATUSES = ['backlog', 'ready', 'claimed', 'in_progress', 'review', 'done', 'blocked'];
const AGENT_ID = /^[a-z0-9._-]+$/;
const RFC3339_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
function parseRfc3339(value) {
  if (typeof value !== 'string' || !RFC3339_RE.test(value)) return NaN;
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/.exec(value);
  const mo = Number(m[2]); const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || Number(m[4]) > 23 || Number(m[5]) > 59 || Number(m[6]) > 59) return NaN;
  const probe = new Date(Date.UTC(Number(m[1]), mo - 1, d));
  if (probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) return NaN;
  const off = /([+-])(\d{2}):(\d{2})$/.exec(value);
  if (off && (Number(off[2]) > 14 || Number(off[3]) > 59)) return NaN;
  const ts = Date.parse(value);
  return Number.isFinite(ts) ? ts : NaN;
}
function readJsonFieldOnly(file, label) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (_e) { assert.fail(label + ' missing/unreadable (deletion is a failure, not a skip)'); }
  try { return JSON.parse(raw); } catch (_e) { assert.fail(label + ' is not valid JSON (content withheld)'); }
  return null;
}
function dupIds(items) {
  const seen = new Set();
  for (const it of items) {
    const id = it && it.id;
    if (typeof id !== 'string' || !id) return true;
    if (seen.has(id)) return true;
    seen.add(id);
  }
  return false;
}
// First failing FIELD label (fixed string, never a value), or null.
function validateLive(board, reg) {
  if (!board || typeof board !== 'object' || Array.isArray(board)) return 'board';
  if (board.version !== 1) return 'board.version';
  if (!Array.isArray(board.agents) || board.agents.length === 0) return 'board.agents';
  if (!Array.isArray(board.tasks)) return 'board.tasks';
  if (dupIds(board.agents)) return 'board.agents[].id';
  if (dupIds(board.tasks)) return 'board.tasks[].id';
  for (const a of board.agents) {
    if (!a || typeof a.id !== 'string' || !AGENT_ID.test(a.id)) return 'board.agents[].id';
    if (!['team_lead', 'member'].includes(a.role)) return 'board.agents[].role';
  }
  const boardLeads = board.agents.filter((a) => a.role === 'team_lead');
  if (boardLeads.length !== 1) return 'board.agents team_lead count';
  const leadId = boardLeads[0].id;
  if (!reg || typeof reg !== 'object' || Array.isArray(reg)) return 'registry';
  if (reg.version !== 1) return 'registry.version';
  if (!Array.isArray(reg.agents) || reg.agents.length === 0) return 'registry.agents';
  if (dupIds(reg.agents)) return 'registry.agents[].id';
  for (const a of reg.agents) {
    if (!a || typeof a.id !== 'string' || !AGENT_ID.test(a.id)) return 'registry.agents[].id';
    if (!['team_lead', 'member'].includes(a.role)) return 'registry.agents[].role';
  }
  const leads = reg.agents.filter((a) => a.role === 'team_lead');
  if (leads.length !== 1) return 'registry.agents team_lead count';
  if (reg.teamLead !== leads[0].id) return 'registry.teamLead';
  if (!Array.isArray(reg.projects) || reg.projects.length === 0) return 'registry.projects';
  if (dupIds(reg.projects)) return 'registry.projects[].id';
  const projectIds = new Set(reg.projects.map((p) => p.id));
  for (const p of reg.projects) {
    if (typeof p.name !== 'string' || !p.name.trim()) return 'registry.projects[].name';
    if (p.owner !== undefined && !reg.agents.some((a) => a.id === p.owner)) return 'registry.projects[].owner';
    if (p.repo !== undefined && typeof p.repo !== 'string') return 'registry.projects[].repo';
  }
  const rules = reg.rules || {};
  if (rules.secretsInRepo !== false) return 'registry.rules.secretsInRepo';
  if (rules.noClaimNoWork !== true) return 'registry.rules.noClaimNoWork';
  if (!Number.isFinite(rules.leaseMinutes) || rules.leaseMinutes <= 0) return 'registry.rules.leaseMinutes';
  if (rules.productionNeedsOwnerApproval !== true) return 'registry.rules.productionNeedsOwnerApproval';
  const boardMap = new Map(board.agents.map((a) => [a.id, a.role]));
  const regMap = new Map(reg.agents.map((a) => [a.id, a.role]));
  if (boardMap.size !== regMap.size) return 'board.agents vs registry.agents count';
  for (const [id, role] of regMap) if (boardMap.get(id) !== role) return 'board.agents/registry.agents id+role match';
  for (const t of board.tasks) {
    if (!t || typeof t !== 'object' || Array.isArray(t)) return 'board.tasks[]';
    if (typeof t.id !== 'string' || !t.id.trim()) return 'board.tasks[].id';
    if (typeof t.title !== 'string' || !t.title.trim()) return 'board.tasks[].title';
    if (!STATUSES.includes(t.status)) return 'board.tasks[].status';
    if (!projectIds.has(t.project)) return 'board.tasks[].project';
    if (t.owner !== null && (typeof t.owner !== 'string' || !AGENT_ID.test(t.owner) || !regMap.has(t.owner))) return 'board.tasks[].owner';
    if (t.acceptance !== undefined && (!Array.isArray(t.acceptance) || t.acceptance.some((x) => typeof x !== 'string'))) return 'board.tasks[].acceptance';
    if (t.history !== undefined && !Array.isArray(t.history)) return 'board.tasks[].history';
    if (!Array.isArray(t.scope) || t.scope.length === 0) return 'board.tasks[].scope';
    const seenKeys = new Set();
    for (const entry of t.scope) {
      const canon = canonicalScopeEntry(entry);
      // Stored scope must already be canonical: './team/lib' fails.
      if (canon === null || canon !== entry) return 'board.tasks[].scope entry not canonical';
      const key = canon.toLowerCase();
      if (seenKeys.has(key)) return 'board.tasks[].scope duplicate canonical';
      seenKeys.add(key);
    }
    if (t.leaseUntil !== null && t.leaseUntil !== undefined && !Number.isFinite(parseRfc3339(t.leaseUntil))) return 'board.tasks[].leaseUntil RFC3339';
    if (['claimed', 'in_progress', 'review'].includes(t.status) && !Number.isFinite(parseRfc3339(t.leaseUntil))) return 'board.tasks[].leaseUntil required RFC3339';
    if (t.claimedAt !== null && t.claimedAt !== undefined && !Number.isFinite(parseRfc3339(t.claimedAt))) return 'board.tasks[].claimedAt RFC3339';
    if (t.confirmedAt !== undefined && !Number.isFinite(parseRfc3339(t.confirmedAt))) return 'board.tasks[].confirmedAt RFC3339';
    if (t.confirmedBy !== undefined && (typeof t.confirmedBy !== 'string' || !AGENT_ID.test(t.confirmedBy))) return 'board.tasks[].confirmedBy';
    if (t.selfConfirmed !== undefined && typeof t.selfConfirmed !== 'boolean') return 'board.tasks[].selfConfirmed';
    if (t.handoff !== undefined && t.handoff !== null) {
      if (typeof t.handoff !== 'object' || Array.isArray(t.handoff)) return 'board.tasks[].handoff';
      for (const f of ['summary', 'evidence', 'nextStep']) {
        if (t.handoff[f] !== undefined && typeof t.handoff[f] !== 'string') return 'board.tasks[].handoff.' + f;
      }
    }
    if (t.status === 'review' || t.status === 'done') {
      for (const f of ['summary', 'evidence', 'nextStep']) {
        if (!t.handoff || typeof t.handoff[f] !== 'string' || !t.handoff[f].trim()) return 'board.tasks[].handoff.' + f + ' required';
      }
    }
    if (t.status === 'done' && t.confirmedBy !== leadId) return 'board.tasks[].confirmedBy must be team_lead';
  }
  const coreErrors = validateBoard(board);
  if (coreErrors.length) return 'board validateBoard (' + coreErrors.length + ' error(s), values withheld)';
  return null;
}
test('live board.json + registry.json exist (deletion is a failure, not a skip)', () => {
  assert.ok(fs.existsSync(boardPath), 'team/board.json missing');
  assert.ok(fs.existsSync(regPath), 'team/registry.json missing');
});
test('live board.json + registry.json validate (schema-equivalent, values withheld)', () => {
  const field = validateLive(readJsonFieldOnly(boardPath, 'team/board.json'), readJsonFieldOnly(regPath, 'team/registry.json'));
  assert.ok(field === null, 'live validation failed at field: ' + String(field));
});
test('round5 mutation: schema violations fail by field only, secret never in message', () => {
  const board = readJsonFieldOnly(boardPath, 'team/board.json');
  const reg = readJsonFieldOnly(regPath, 'team/registry.json');
  const fakeSecret = ['github', 'pat', 'FAKEFAKEFAKEFAKEFAKEFAKE'].join('_');
  const mutations = [
    (b) => { b.tasks[0].acceptance = [9]; },
    (b) => { b.tasks[0].confirmedAt = 42; },
    (b) => { b.tasks[0].claimedAt = []; },
    (b) => { b.tasks[0].confirmedBy = true; },
    (b) => { b.tasks[0].selfConfirmed = 'false'; },
    (b) => { Object.assign(b.tasks[0], { status: 'review', owner: 'muse.h', leaseUntil: '2999-01-01T00:00:00Z', handoff: { summary: 42, evidence: 'e', nextStep: 'n' } }); },
    (b) => { b.tasks[0].scope = ['./team/lib']; },
    (b) => { b.tasks[0].scope = ['TEAM/lib', 'team/lib']; },
    (b) => { b.tasks[0].history = 'oops'; },
    (b) => { Object.assign(b.tasks[0], { status: 'done', owner: 'muse.h', handoff: { summary: 's', evidence: 'e', nextStep: 'n' } }); },
    (b) => { Object.assign(b.tasks[0], { status: 'in_progress', owner: 'muse.h', leaseUntil: '2999-01-01T00:00:00' }); },
    (b) => { Object.assign(b.tasks[0], { status: 'in_progress', owner: 'muse.h', leaseUntil: '2999-01-01' }); },
    (b) => { b.tasks[0].owner = fakeSecret; },
    (_b, r) => { r.teamLead = fakeSecret; },
  ];
  for (const mutate of mutations) {
    const b = JSON.parse(JSON.stringify(board));
    const r = JSON.parse(JSON.stringify(reg));
    mutate(b, r);
    const field = validateLive(b, r);
    assert.ok(typeof field === 'string' && field.length > 0, 'mutation must fail validation');
    assert.ok(!field.includes('FAKE'), 'failure field must never contain secret substring');
  }
  assert.ok(Number.isFinite(parseRfc3339('2026-12-28T20:00:00+07:00')));
  assert.ok(!Number.isFinite(parseRfc3339('2026-12-28T20:00:00')));
  assert.ok(!Number.isFinite(parseRfc3339('2026-12-28')));
});
