'use strict';
// River round3+4+5: deleting live board/registry must FAIL CI, never skip.
// JSON Schema plus core cross-field checks. Messages are FIXED field labels only — values
// never printed, so a secret in owner/teamLead/JSON key cannot leak to logs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { validateBoard, canonicalScopeEntry, parseRfc3339, claimTask, transition, confirmDone } = require('../team/lib/board.cjs');
// Zero-dependency Draft 2020-12 interpreter: reads the real
// team/board.schema.json from disk. The whole schema tree is meta-validated
// BEFORE evaluation (unknown keyword/type, invalid pattern, dangling $ref,
// malformed combinator anywhere -- including an unexecuted `then` -- is a
// schema error), so condition-false can never mask a broken schema.
// Verdicts are fixed strings ('ok' | 'data' | 'schema'); schema text and
// board values are never interpolated into messages, so a secret embedded
// in a malformed pattern cannot leak to CI logs.
const SCHEMA_KEYWORDS = new Set(['$schema', '$id', '$anchor', '$ref', '$defs',
  'definitions', 'title', 'description', 'default', 'examples', 'deprecated',
  'readOnly', 'writeOnly', 'type', 'enum', 'const', 'properties',
  'patternProperties', 'additionalProperties', 'propertyNames', 'required',
  'dependentRequired', 'minProperties', 'maxProperties', 'items',
  'prefixItems', 'contains', 'minContains', 'maxContains', 'minItems',
  'maxItems', 'uniqueItems', 'minLength', 'maxLength', 'pattern', 'format',
  'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf',
  'allOf', 'anyOf', 'oneOf', 'not', 'if', 'then', 'else']);
const SCHEMA_TYPES = new Set(['null', 'boolean', 'object', 'array', 'number', 'string', 'integer']);
const plainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
function canon(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v === 0 ? 0 : v);
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
  return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
}
const deepEqual = (a, b) => canon(a) === canon(b);
function resolveRef(ref, root) {
  if (typeof ref !== 'string' || !ref.startsWith('#')) return undefined;
  if (ref === '#') return root;
  if (!ref.startsWith('#/')) return undefined;
  let node = root;
  for (const raw of ref.slice(2).split('/')) {
    const key = decodeURIComponent(raw).replace(/~1/g, '/').replace(/~0/g, '~');
    if (!plainObject(node) && !Array.isArray(node)) return undefined;
    if (!Object.hasOwn(node, key)) return undefined;
    node = node[key];
  }
  return node;
}
const nonNegInt = (v) => Number.isInteger(v) && v >= 0;
const stringList = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string')
  && new Set(v).size === v.length;
function checkSchema(schema, root, stack = new Set()) {
  if (typeof schema === 'boolean') return true;
  if (!plainObject(schema) || stack.has(schema)) return plainObject(schema);
  stack.add(schema);
  try {
    for (const key of Object.keys(schema)) if (!SCHEMA_KEYWORDS.has(key)) return false;
    if (schema.type !== undefined) {
      const types = Array.isArray(schema.type) ? schema.type : [schema.type];
      if (!types.length || new Set(types).size !== types.length
        || types.some((t) => !SCHEMA_TYPES.has(t))) return false;
    }
    if (schema.enum !== undefined && (!Array.isArray(schema.enum) || !schema.enum.length)) return false;
    for (const key of ['$anchor', 'default', 'examples', 'deprecated', 'readOnly', 'writeOnly']) if (schema[key] !== undefined) return false; // unsupported: fail closed, never claim full Draft 2020-12
    for (const key of ['title', 'description', 'format', '$id', '$schema']) {
      if (schema[key] !== undefined && typeof schema[key] !== 'string') return false;
    }
    if (schema.pattern !== undefined) {
      if (typeof schema.pattern !== 'string') return false;
      try { new RegExp(schema.pattern, 'u'); } catch (_) { return false; }
    }
    for (const key of ['minLength', 'maxLength', 'minItems', 'maxItems',
      'minProperties', 'maxProperties', 'minContains', 'maxContains']) {
      if (schema[key] !== undefined && !nonNegInt(schema[key])) return false;
    }
    for (const [lo, hi] of [['minLength', 'maxLength'], ['minItems', 'maxItems'],
      ['minProperties', 'maxProperties'], ['minContains', 'maxContains']]) {
      if (schema[lo] !== undefined && schema[hi] !== undefined && schema[lo] > schema[hi]) return false;
    }
    for (const key of ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum']) {
      if (schema[key] !== undefined && !Number.isFinite(schema[key])) return false;
    }
    if (schema.multipleOf !== undefined
      && !(Number.isFinite(schema.multipleOf) && schema.multipleOf > 0)) return false;
    if (schema.uniqueItems !== undefined && typeof schema.uniqueItems !== 'boolean') return false;
    if (schema.required !== undefined && !stringList(schema.required)) return false;
    for (const key of ['properties', '$defs', 'definitions']) {
      if (schema[key] !== undefined && (!plainObject(schema[key])
        || !Object.values(schema[key]).every((sub) => checkSchema(sub, root, stack)))) return false;
    }
    if (schema.patternProperties !== undefined) {
      if (!plainObject(schema.patternProperties)) return false;
      for (const [pattern, sub] of Object.entries(schema.patternProperties)) {
        try { new RegExp(pattern, 'u'); } catch (_) { return false; }
        if (!checkSchema(sub, root, stack)) return false;
      }
    }
    if (schema.dependentRequired !== undefined) {
      if (!plainObject(schema.dependentRequired)
        || !Object.values(schema.dependentRequired).every(stringList)) return false;
    }
    for (const key of ['additionalProperties', 'propertyNames', 'items',
      'contains', 'not', 'if', 'then', 'else']) {
      if (schema[key] !== undefined && !checkSchema(schema[key], root, stack)) return false;
    }
    for (const key of ['prefixItems', 'allOf', 'anyOf', 'oneOf']) {
      if (schema[key] !== undefined && (!Array.isArray(schema[key]) || !schema[key].length
        || !schema[key].every((sub) => checkSchema(sub, root, stack)))) return false;
    }
    if (schema.$ref !== undefined) {
      const target = resolveRef(schema.$ref, root);
      if (target === undefined || !checkSchema(target, root, stack)) return false;
    }
    return true;
  } finally { stack.delete(schema); }
}
function evalSchema(schema, value, root, stack = []) {
  if (typeof schema === 'boolean') return schema;
  if (stack.some(([s, v]) => s === schema && v === value)) return false; // $ref cycle: fail closed
  stack.push([schema, value]);
  try {
    if (schema.$ref !== undefined && !evalSchema(resolveRef(schema.$ref, root), value, root, stack)) return false;
    if (schema.const !== undefined && !deepEqual(value, schema.const)) return false;
    if (schema.enum !== undefined && !schema.enum.some((v) => deepEqual(v, value))) return false;
    if (schema.type !== undefined) {
      const types = Array.isArray(schema.type) ? schema.type : [schema.type];
      const ok = types.some((t) => t === 'null' ? value === null
        : t === 'array' ? Array.isArray(value)
        : t === 'object' ? plainObject(value)
        : t === 'integer' ? Number.isInteger(value)
        : t === 'number' ? typeof value === 'number' && Number.isFinite(value)
        : typeof value === t);
      if (!ok) return false;
    }
    if (typeof value === 'string') {
      const points = [...value].length; // minLength counts code points, not UTF-16 units
      if (schema.minLength !== undefined && points < schema.minLength) return false;
      if (schema.maxLength !== undefined && points > schema.maxLength) return false;
      if (schema.pattern !== undefined) {
        let re; try { re = new RegExp(schema.pattern, 'u'); } catch (_) { return false; }
        if (!re.test(value)) return false;
      }
      // Only date-time is asserted (the board schema relies on it); other
      // formats are annotations, per Draft 2020-12 default vocabulary.
      if (schema.format === 'date-time' && !Number.isFinite(parseRfc3339(value))) return false;
    }
    if (typeof value === 'number') {
      if (schema.minimum !== undefined && value < schema.minimum) return false;
      if (schema.maximum !== undefined && value > schema.maximum) return false;
      if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) return false;
      if (schema.exclusiveMaximum !== undefined && value >= schema.exclusiveMaximum) return false;
      if (schema.multipleOf !== undefined && !isMultipleOfDecimal(value, schema.multipleOf)) return false;
    }
    if (Array.isArray(value)) {
      if (schema.minItems !== undefined && value.length < schema.minItems) return false;
      if (schema.maxItems !== undefined && value.length > schema.maxItems) return false;
      if (schema.uniqueItems && new Set(value.map(canon)).size !== value.length) return false;
      const prefix = schema.prefixItems || [];
      for (let i = 0; i < Math.min(prefix.length, value.length); i += 1) {
        if (!evalSchema(prefix[i], value[i], root, stack)) return false;
      }
      if (schema.items !== undefined) {
        for (let i = prefix.length; i < value.length; i += 1) {
          if (!evalSchema(schema.items, value[i], root, stack)) return false;
        }
      }
      if (schema.contains !== undefined) {
        const hits = value.filter((v) => evalSchema(schema.contains, v, root, stack)).length;
        if (hits < (schema.minContains !== undefined ? schema.minContains : 1)) return false;
        if (schema.maxContains !== undefined && hits > schema.maxContains) return false;
      }
    }
    if (plainObject(value)) {
      const keys = Object.keys(value);
      if (schema.minProperties !== undefined && keys.length < schema.minProperties) return false;
      if (schema.maxProperties !== undefined && keys.length > schema.maxProperties) return false;
      for (const field of schema.required || []) if (!Object.hasOwn(value, field)) return false;
      const props = schema.properties || {};
      const patterns = Object.entries(schema.patternProperties || {})
        .map(([p, sub]) => [new RegExp(p, 'u'), sub]);
      for (const key of keys) {
        let matched = false;
        if (Object.hasOwn(props, key)) {
          matched = true;
          if (!evalSchema(props[key], value[key], root, stack)) return false;
        }
        for (const [re, sub] of patterns) {
          if (re.test(key)) { matched = true; if (!evalSchema(sub, value[key], root, stack)) return false; }
        }
        if (!matched && schema.additionalProperties !== undefined
          && !evalSchema(schema.additionalProperties, value[key], root, stack)) return false;
        if (schema.propertyNames !== undefined
          && !evalSchema(schema.propertyNames, key, root, stack)) return false;
      }
      for (const [field, deps] of Object.entries(schema.dependentRequired || {})) {
        if (Object.hasOwn(value, field) && deps.some((d) => !Object.hasOwn(value, d))) return false;
      }
    }
    for (const sub of schema.allOf || []) if (!evalSchema(sub, value, root, stack)) return false;
    if (schema.anyOf !== undefined
      && !schema.anyOf.some((sub) => evalSchema(sub, value, root, stack))) return false;
    if (schema.oneOf !== undefined
      && schema.oneOf.filter((sub) => evalSchema(sub, value, root, stack)).length !== 1) return false;
    if (schema.not !== undefined && evalSchema(schema.not, value, root, stack)) return false;
    if (schema.if !== undefined) {
      const branch = evalSchema(schema.if, value, root, stack) ? schema.then : schema.else;
      if (branch !== undefined && !evalSchema(branch, value, root, stack)) return false;
    } // then/else without if are annotations: no effect, not an error
    return true;
  } finally { stack.pop(); }
}
function decimalParts(num) {
  const text = String(num).toLowerCase();
  const [mantissa, expText] = text.split('e');
  let exp = expText ? parseInt(expText, 10) : 0;
  const neg = mantissa.startsWith('-');
  const unsigned = neg ? mantissa.slice(1) : mantissa;
  const dot = unsigned.indexOf('.');
  let digits = dot === -1 ? unsigned : unsigned.slice(0, dot) + unsigned.slice(dot + 1);
  if (dot !== -1) exp -= unsigned.length - dot - 1;
  digits = digits.replace(/^0+/, '') || '0';
  return { coeff: BigInt(digits) * (neg && digits !== '0' ? -1n : 1n), exp };
}
function isMultipleOfDecimal(value, divisor) {
  const a = decimalParts(value); const b = decimalParts(divisor);
  if (a.coeff === 0n) return true;
  const shift = a.exp - b.exp;
  if (shift >= 0) return (a.coeff * (10n ** BigInt(shift))) % b.coeff === 0n;
  return a.coeff % (b.coeff * (10n ** BigInt(-shift))) === 0n;
}
function schemaVerdict(schema, value) {
  try {
    if (!checkSchema(schema, schema)) return 'schema';
    return evalSchema(schema, value, schema) ? 'ok' : 'data';
  } catch (_) { return 'schema'; }
}
let boardSchema;
try {
  boardSchema = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'team', 'board.schema.json'), 'utf8'));
} catch (_) {
  assert.fail('board schema missing or invalid (details withheld)');
}
const validateSchema = (board) => schemaVerdict(boardSchema, board);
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
  const verdict = validateSchema(board);
  if (verdict !== 'ok') return verdict === 'schema' ? 'board schema invalid' : 'board schema';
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
    if (!p || typeof p.id !== 'string' || !AGENT_ID.test(p.id)) return 'registry.projects[].id';
    if (typeof p.name !== 'string' || !p.name.trim()) return 'registry.projects[].name';
    if (p.owner !== undefined && !reg.agents.some((a) => a.id === p.owner)) return 'registry.projects[].owner';
    if (p.repo !== undefined && (typeof p.repo !== 'string' || (p.repo && p.repo.trim() !== p.repo))) return 'registry.projects[].repo';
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

test('round7 schema interpreter: combinators, $ref, unicode, fail-closed meta-validation', () => {
  const v = schemaVerdict;
  // anyOf inside if/then: condition matches via either branch
  const anyIf = { if: { anyOf: [
    { properties: { a: { const: 1 } }, required: ['a'] },
    { properties: { b: { const: 2 } }, required: ['b'] }] },
    then: { required: ['c'] } };
  assert.equal(v(anyIf, { a: 1 }), 'data');
  assert.equal(v(anyIf, { b: 2, c: 0 }), 'ok');
  assert.equal(v(anyIf, { x: 1 }), 'ok');
  // $ref inside if, resolved against $defs
  const refIf = { $defs: { isDone: { properties: { status: { const: 'done' } }, required: ['status'] } },
    if: { $ref: '#/$defs/isDone' }, then: { required: ['owner'] } };
  assert.equal(v(refIf, { status: 'done' }), 'data');
  assert.equal(v(refIf, { status: 'done', owner: 'muse.h' }), 'ok');
  assert.equal(v(refIf, { status: 'ready' }), 'ok');
  assert.equal(v({ $ref: '#/$defs/missing', $defs: {} }, {}), 'schema');
  // minLength counts code points; pattern uses the unicode flag
  assert.equal(v({ type: 'string', minLength: 2 }, '\u{1F600}'), 'data');
  assert.equal(v({ type: 'string', minLength: 2 }, '\u{1F600}\u{1F600}'), 'ok');
  assert.equal(v({ type: 'string', pattern: '^\\p{L}+$' }, 'abc'), 'ok');
  assert.equal(v({ type: 'string', pattern: '^\\p{L}+$' }, '123'), 'data');
  // uniqueItems uses deep equality: key order does not hide a duplicate
  assert.equal(v({ type: 'array', uniqueItems: true }, [{ a: 1, b: 2 }, { b: 2, a: 1 }]), 'data');
  assert.equal(v({ type: 'array', uniqueItems: true }, [{ a: 1 }, { a: 2 }]), 'ok');
  // broken schema is a schema error even when the broken branch never runs
  assert.equal(v({ type: ['string', 'bogus'] }, 'x'), 'schema');
  assert.equal(v({ if: { properties: { status: { const: 'done' } }, required: ['status'] },
    then: { type: 'bogus' } }, { status: 'ready' }), 'schema');
  assert.equal(v({ properties: { x: { nope: 1 } } }, {}), 'schema');
  // valid constructs must not be rejected: then/else without if, else branch,
  // oneOf/not/additionalProperties, boolean schemas
  assert.equal(v({ then: { required: ['c'] } }, {}), 'ok');
  assert.equal(v({ if: { properties: { a: { const: 1 } }, required: ['a'] },
    else: { required: ['b'] } }, { x: 1 }), 'data');
  assert.equal(v({ oneOf: [{ type: 'string' }, { type: 'number' }] }, true), 'data');
  assert.equal(v({ not: { type: 'string' } }, 1), 'ok');
  assert.equal(v({ type: 'object', properties: { a: true }, additionalProperties: false }, { a: 1, b: 2 }), 'data');
  assert.equal(v(false, 1), 'data');
  assert.equal(v(true, 1), 'ok');
});

test('round7 invalid schema pattern never leaks the embedded secret', () => {
  const fake = ['github', 'pat', 'FAKEFAKEFAKEFAKEFAKEFAKE'].join('_');
  const verdict = schemaVerdict({ type: 'string', pattern: '[' + fake }, 'x');
  assert.equal(verdict, 'schema');
  assert.ok(!verdict.includes('FAKE'), 'verdict must be a fixed string');
  const [b, r] = fixture();
  b.tasks[0].title = '   ';
  assert.notEqual(validateLive(b, r), null, 'whitespace title must fail live validation');
  const done = fixture()[0];
  Object.assign(done.tasks[0], { status: 'done', owner: null, leaseUntil: null,
    confirmedBy: r.teamLead, history: [], handoff: { summary: 's', evidence: 'e', nextStep: 'n' } });
  assert.notEqual(validateLive(done, r), null, 'ownerless/history-free done must fail live validation');
});

test('round8 schema: unsupported annotations, invalid $anchor/description, and multipleOf fail closed', () => {
  const valid = readJsonFieldOnly(boardPath, 'board.json');
  for (const extra of [
    { $anchor: 123 },
    { description: 123 },
    { multipleOf: 0 },
    { multipleOf: -1 },
  ]) {
    const mutated = { ...boardSchema, ...extra };
    assert.notEqual(schemaVerdict(mutated, valid), 'ok', 'unsupported/invalid schema keyword must fail closed: ' + Object.keys(extra)[0]);
  }
  assert.notEqual(schemaVerdict({ type: 'number', multipleOf: 2 }, 3), 'ok');
  assert.equal(schemaVerdict({ type: 'number', multipleOf: 2 }, 4), 'ok');
  assert.equal(schemaVerdict({ type: 'number', multipleOf: 0.1 }, 0.3), 'ok');
  assert.equal(schemaVerdict({ type: 'number', multipleOf: 1 }, 1.0000000001), 'data');
});

test('round8 registry/board: agent IDs with whitespace/tabs/newlines are rejected', () => {
  const board = readJsonFieldOnly(boardPath, 'board.json');
  const reg = readJsonFieldOnly(regPath, 'registry.json');
  for (const badId of ['mese.mrbit ', ' muse.h', 'muse\th', 'muse\nh', '   ']) {
    const b = structuredClone(board);
    const r = structuredClone(reg);
    b.agents.push({ id: badId, role: 'member' });
    r.agents.push({ id: badId, role: 'member' });
    assert.notEqual(validateLive(b, r), null, 'whitespace agent id must be rejected: ' + JSON.stringify(badId));
  }
});

test('round8 registry/schema: whitespace project id and unsupported schema features fail closed', () => {
  const [board, reg] = fixture();
  for (const id of [' ', ' fixture-project', 'fixture project', 'fixture\tproject']) {
    const r = structuredClone(reg); r.projects[0].id = id;
    const b = structuredClone(board); b.tasks[0].project = id;
    assert.notEqual(validateLive(b, r), null, 'whitespace project id must fail');
  }
  for (const extra of [{ $anchor: 'valid-anchor' }, { default: 1 }, { examples: [1] }, { readOnly: true }]) {
    assert.equal(schemaVerdict({ type: 'number', ...extra }, 1), 'schema');
  }
});
