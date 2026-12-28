'use strict';
// River round3+4+5: deleting live board/registry must FAIL CI, never skip.
// JSON Schema plus core cross-field checks. Messages are FIXED field labels only — values
// never printed, so a secret in owner/teamLead/JSON key cannot leak to logs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { validateBoard, canonicalScopeEntry, parseRfc3339, claimTask, transition, confirmDone } = require('../team/lib/board.cjs');
// Zero-dependency Draft 2020-12 subset interpreter: it reads the real
// team/board.schema.json from disk and fails closed on any keyword it does
// not implement, so adding a required field to the schema takes effect and
// an unimplemented construct can never silently pass.
const SCHEMA_KEYWORDS = new Set(['$schema', 'title', 'type', 'properties', 'required',
  'items', 'minItems', 'uniqueItems', 'minLength', 'pattern', 'enum', 'const',
  'format', 'allOf', 'if', 'then']);
function schemaOk(schema, value) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return false;
  for (const key of Object.keys(schema)) if (!SCHEMA_KEYWORDS.has(key)) return false;
  if (schema.const !== undefined && value !== schema.const) return false;
  if (schema.enum !== undefined && !schema.enum.includes(value)) return false;
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const typeOk = types.some((t) => t === 'null' ? value === null
      : t === 'array' ? Array.isArray(value)
      : t === 'object' ? Boolean(value) && typeof value === 'object' && !Array.isArray(value)
      : t === 'integer' ? Number.isInteger(value)
      : typeof value === t);
    if (!typeOk) return false;
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) return false;
    if (schema.pattern !== undefined && !(new RegExp(schema.pattern)).test(value)) return false;
    if (schema.format === 'date-time' && !Number.isFinite(parseRfc3339(value))) return false;
    if (schema.format !== undefined && schema.format !== 'date-time') return false;
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) return false;
    if (schema.uniqueItems && new Set(value.map((v) => JSON.stringify(v))).size !== value.length) return false;
    if (schema.items !== undefined && !value.every((v) => schemaOk(schema.items, v))) return false;
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const field of schema.required || []) if (!Object.hasOwn(value, field)) return false;
    for (const [field, sub] of Object.entries(schema.properties || {})) {
      if (Object.hasOwn(value, field) && !schemaOk(sub, value[field])) return false;
    }
  }
  for (const sub of schema.allOf || []) if (!schemaOk(sub, value)) return false;
  if (schema.if !== undefined) {
    if (schemaOk(schema.if, value) && schema.then !== undefined && !schemaOk(schema.then, value)) return false;
  } else if (schema.then !== undefined) return false;
  return true;
}
let boardSchema;
try {
  boardSchema = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'team', 'board.schema.json'), 'utf8'));
} catch (_) {
  assert.fail('board schema missing or invalid (details withheld)');
}
const validateSchema = (board) => schemaOk(boardSchema, board);
const boardPath = path.join(__dirname, '..', 'team', 'board.json');
const regPath = path.join(__dirname, '..', 'team', 'registry.json');
const AGENT_ID = /^[a-z0-9._-]+$/;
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
  // Never interpolate Ajv paths, params, or messages: keys and values are untrusted.
  if (!validateSchema(board)) return 'board schema';
  if (board.version !== 1) return 'board.version';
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
  // The persisted live board has registry/project and canonical-path
  // requirements; schema and core own shape and status/lease/handoff rules.
  for (const t of board.tasks) {
    if (!projectIds.has(t.project)) return 'board.tasks[].project';
    for (const entry of t.scope) {
      if (canonicalScopeEntry(entry) !== entry) return 'board.tasks[].scope entry not canonical';
    }
  }
  const coreErrors = validateBoard(board);
  if (coreErrors.length) return 'board validateBoard (' + coreErrors.length + ' error(s), values withheld)';
  return null;
}
test('live board.json + registry.json exist (deletion is a failure, not a skip)', () => {
  assert.ok(fs.existsSync(boardPath), 'team/board.json missing');
  assert.ok(fs.existsSync(regPath), 'team/registry.json missing');
});
test('live board.json + registry.json validate (draft 2020-12 schema, values withheld)', () => {
  const field = validateLive(readJsonFieldOnly(boardPath, 'team/board.json'), readJsonFieldOnly(regPath, 'team/registry.json'));
  assert.ok(field === null, 'live validation failed at field: ' + String(field));
});
function fixture() {
  const agents = [{ id: 'fixture.lead', role: 'team_lead' }, { id: 'muse.h', role: 'member' }];
  const board = { version: 1, agents, tasks: [{
    id: 'T-001', title: 'Fixture', project: 'fixture-project', status: 'ready', owner: null,
    leaseUntil: null, scope: ['fixtures/task.md'],
  }] };
  const registry = {
    version: 1, agents: structuredClone(agents), teamLead: 'fixture.lead',
    projects: [{ id: 'fixture-project', name: 'Fixture project' }],
    rules: { secretsInRepo: false, noClaimNoWork: true, leaseMinutes: 120, productionNeedsOwnerApproval: true },
  };
  return [board, registry];
}

test('round5 mutation: schema violations fail by field only, secret never in message', () => {
  const [board, reg] = fixture();
  assert.equal(validateLive(board, reg), null);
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


test('live validator accepts empty board and genuine confirmed T-001', () => {
  const [b, r] = fixture();
  assert.equal(validateLive({ ...b, tasks: [] }, r), null);
  const now = '2026-12-28T00:00:00Z';
  claimTask(b, 'T-001', 'muse.h', now);
  transition(b, 'T-001', 'muse.h', 'in_progress', null, now);
  transition(b, 'T-001', 'muse.h', 'review', { summary: 's', evidence: 'e', nextStep: 'n' }, now);
  confirmDone(b, 'T-001', r.teamLead, now);
  assert.equal(b.tasks[0].status, 'done');
  assert.equal(b.tasks[0].leaseUntil, null);
  assert.equal(validateLive(b, r), null);
});

test('schema is authoritative and handoff and lease constraints apply to all statuses', () => {
  const [b, r] = fixture();
  b.tasks[0].status = 'backlog';
  assert.equal(validateLive(b, r), null);
  for (const bad of [null, [], 'x', 1]) {
    const copy = structuredClone(b); copy.tasks[0].handoff = bad;
    assert.notEqual(validateLive(copy, r), null);
  }
  for (const status of ['backlog', 'ready', 'done']) {
    const copy = structuredClone(b); copy.tasks[0].status = status;
    copy.tasks[0].leaseUntil = '2999-01-01T00:00:00Z';
    if (status === 'done') { copy.tasks[0].confirmedBy = b.agents.find(a => a.role === 'team_lead').id; copy.tasks[0].handoff = {summary:'s', evidence:'e', nextStep:'n'}; }
    assert.notEqual(validateLive(copy, r), null);
  }
  for (const status of ['claimed', 'in_progress', 'review']) {
    const copy = structuredClone(b); copy.tasks[0].status = status;
    copy.tasks[0].owner = b.agents[0].id; copy.tasks[0].leaseUntil = '2026-01-01T00:00:00';
    if (status === 'review') copy.tasks[0].handoff = {summary:'s', evidence:'e', nextStep:'n'};
    assert.notEqual(validateLive(copy, r), null);
  }
  const missingLease = structuredClone(b);
  Object.assign(missingLease.tasks[0], { status: 'done', confirmedBy: r.teamLead, handoff: { summary: 's', evidence: 'e', nextStep: 'n' } });
  delete missingLease.tasks[0].leaseUntil;
  assert.equal(validateLive(missingLease, r), 'board schema');
  assert.ok(validateBoard(missingLease).some((error) => error.includes('leaseUntil null')));
  const sentinel = ['sensitive', 'value', '98765'].join('_');
  const copy = structuredClone(b); copy.tasks[0][sentinel] = sentinel; copy.tasks[0].handoff = null;
  assert.ok(!validateLive(copy, r).includes(sentinel));
});
