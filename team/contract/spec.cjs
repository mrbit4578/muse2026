'use strict';
/**
 * Single declarative contract specification for Team Muse coordination,
 * live persistence, dashboard intake, and out-of-tree trusted harness events.
 *
 * Pure data + constants only (zero I/O, browser- and Node-safe).
 * Used both at runtime and by team/codegen/generate.cjs to emit:
 *  - team/board.schema.json
 *  - team/registry.schema.json
 *  - team/harness-event.schema.json
 *  - team/contract/compiled-validators.gen.cjs
 */

const CONTRACT_VERSION = 1;

const STATUSES = Object.freeze([
  'backlog',
  'ready',
  'claimed',
  'in_progress',
  'review',
  'done',
  'blocked',
]);

const DASHBOARD_STATUS_ORDER = Object.freeze([
  'backlog',
  'ready',
  'claimed',
  'in_progress',
  'blocked',
  'review',
  'done',
]);

const ACTIVE_STATUSES = Object.freeze(['claimed', 'in_progress', 'review']);
const CLAIMABLE_STATUSES = Object.freeze(['ready']);
const RECLAIMABLE_STATUSES = Object.freeze(['claimed', 'in_progress']);
const HEARTBEAT_STATUSES = Object.freeze(['claimed', 'in_progress', 'blocked']);
const LEASE_WATCH_STATUSES = Object.freeze(['claimed', 'in_progress', 'review', 'blocked']);
const ROLES = Object.freeze(['team_lead', 'member']);

const HISTORY_EVENTS = Object.freeze([
  'claim',
  'reclaim',
  'claimed',
  'in_progress',
  'blocked',
  'ready',
  'review',
  'done',
]);

const HANDOFF_REQUIRED_FIELDS = Object.freeze(['summary', 'evidence', 'nextStep']);

const PATTERNS = Object.freeze({
  agentId: '^[a-z0-9._-]+$',
  nonWhitespace: '\\S',
  sha40: '^[a-f0-9]{40}$',
  scopeEntry: '^(?!/)(?![A-Za-z]:)(?!.*[*?[\\]{}:])(?!.*(^|/)\\.\\.?(/|$))(?!.*[. ](/|$))\\S.*$',
  checkId: '^(CHK-I[1-7]-[A-Z0-9-]+|HARNESS-SUMMARY)$',
  invariantId: '^(I[1-7]|ALL)$',
});

const JSON_LIMITS = Object.freeze({
  maxBytes: 1048576, // 1 MiB strict boundary cap
  maxDepth: 32,
});

/**
 * Unified state-machine transition table (I4).
 * Both live API calls (claimTask, transition, confirmDone) and history replay
 * (replayCommands, replayTaskHistory) dispatch exclusively through these rules.
 */
const TRANSITION_TABLE = Object.freeze([
  Object.freeze({
    id: 'claim_ready',
    op: 'claim',
    event: 'claim',
    from: Object.freeze(['ready']),
    to: 'claimed',
    actor: 'any_agent',
    requiresLiveLease: false,
    requiresExpiredLease: false,
    issuesLease: true,
    clearsLease: false,
    clearsOwner: false,
    setsOwnerToActor: true,
    recordsPreviousOwner: false,
    requiresHandoff: false,
    setsConfirmation: false,
    checksScopeClash: true,
  }),
  Object.freeze({
    id: 'reclaim_expired',
    op: 'claim',
    event: 'reclaim',
    from: Object.freeze(['claimed', 'in_progress']),
    to: 'claimed',
    actor: 'any_agent',
    requiresLiveLease: false,
    requiresExpiredLease: true,
    issuesLease: true,
    clearsLease: false,
    clearsOwner: false,
    setsOwnerToActor: true,
    recordsPreviousOwner: true,
    requiresHandoff: false,
    setsConfirmation: false,
    checksScopeClash: true,
  }),
  Object.freeze({
    id: 'publish_ready',
    op: 'transition',
    event: 'ready',
    from: Object.freeze(['backlog']),
    to: 'ready',
    actor: 'team_lead',
    requiresLiveLease: false,
    requiresExpiredLease: false,
    issuesLease: false,
    clearsLease: true,
    clearsOwner: true,
    setsOwnerToActor: false,
    recordsPreviousOwner: false,
    requiresHandoff: false,
    setsConfirmation: false,
    checksScopeClash: false,
  }),
  Object.freeze({
    id: 'start_in_progress',
    op: 'transition',
    event: 'in_progress',
    from: Object.freeze(['claimed']),
    to: 'in_progress',
    actor: 'owner',
    requiresLiveLease: true,
    requiresExpiredLease: false,
    issuesLease: false,
    clearsLease: false,
    clearsOwner: false,
    setsOwnerToActor: false,
    recordsPreviousOwner: false,
    requiresHandoff: false,
    setsConfirmation: false,
    checksScopeClash: false,
  }),
  Object.freeze({
    id: 'rework_in_progress',
    op: 'transition',
    event: 'in_progress',
    from: Object.freeze(['review']),
    to: 'in_progress',
    actor: 'owner_or_lead',
    requiresLiveLease: false,
    requiresExpiredLease: false,
    issuesLease: true,
    clearsLease: false,
    clearsOwner: false,
    setsOwnerToActor: false,
    recordsPreviousOwner: false,
    requiresHandoff: false,
    setsConfirmation: false,
    checksScopeClash: true,
  }),
  Object.freeze({
    id: 'block_active',
    op: 'transition',
    event: 'blocked',
    from: Object.freeze(['claimed', 'in_progress']),
    to: 'blocked',
    actor: 'owner',
    requiresLiveLease: true,
    requiresExpiredLease: false,
    issuesLease: false,
    clearsLease: false,
    clearsOwner: false,
    setsOwnerToActor: false,
    recordsPreviousOwner: false,
    requiresHandoff: false,
    setsConfirmation: false,
    checksScopeClash: false,
  }),
  Object.freeze({
    id: 'block_review',
    op: 'transition',
    event: 'blocked',
    from: Object.freeze(['review']),
    to: 'blocked',
    actor: 'owner_or_lead',
    requiresLiveLease: false,
    requiresExpiredLease: false,
    issuesLease: false,
    clearsLease: false,
    clearsOwner: false,
    setsOwnerToActor: false,
    recordsPreviousOwner: false,
    requiresHandoff: false,
    setsConfirmation: false,
    checksScopeClash: false,
  }),
  Object.freeze({
    id: 'release_active',
    op: 'transition',
    event: 'ready',
    from: Object.freeze(['claimed', 'in_progress']),
    to: 'ready',
    actor: 'owner_or_lead_if_expired',
    requiresLiveLease: false,
    requiresExpiredLease: false,
    issuesLease: false,
    clearsLease: true,
    clearsOwner: true,
    setsOwnerToActor: false,
    recordsPreviousOwner: false,
    requiresHandoff: false,
    setsConfirmation: false,
    checksScopeClash: false,
  }),
  Object.freeze({
    id: 'release_blocked',
    op: 'transition',
    event: 'ready',
    from: Object.freeze(['blocked']),
    to: 'ready',
    actor: 'owner_or_lead_any',
    requiresLiveLease: false,
    requiresExpiredLease: false,
    issuesLease: false,
    clearsLease: true,
    clearsOwner: true,
    setsOwnerToActor: false,
    recordsPreviousOwner: false,
    requiresHandoff: false,
    setsConfirmation: false,
    checksScopeClash: false,
  }),
  Object.freeze({
    id: 'submit_review',
    op: 'transition',
    event: 'review',
    from: Object.freeze(['in_progress']),
    to: 'review',
    actor: 'owner',
    requiresLiveLease: true,
    requiresExpiredLease: false,
    issuesLease: false,
    clearsLease: false,
    clearsOwner: false,
    setsOwnerToActor: false,
    recordsPreviousOwner: false,
    requiresHandoff: true,
    setsConfirmation: false,
    checksScopeClash: false,
  }),
  Object.freeze({
    id: 'confirm_done',
    op: 'confirmDone',
    event: 'done',
    from: Object.freeze(['review']),
    to: 'done',
    actor: 'team_lead',
    requiresLiveLease: false,
    requiresExpiredLease: false,
    issuesLease: false,
    clearsLease: true,
    clearsOwner: false,
    setsOwnerToActor: false,
    recordsPreviousOwner: false,
    requiresHandoff: true,
    setsConfirmation: true,
    checksScopeClash: false,
  }),
]);

const TRANSITIONS_BY_FROM = (() => {
  const map = {};
  for (const s of STATUSES) map[s] = [];
  for (const rule of TRANSITION_TABLE) {
    if (rule.op !== 'transition') continue;
    for (const from of rule.from) {
      if (!map[from].includes(rule.to)) map[from].push(rule.to);
    }
  }
  for (const s of STATUSES) Object.freeze(map[s]);
  return Object.freeze(map);
})();

/**
 * Shared secret detection rules (I6) — single source of truth across core,
 * gate, secret-scan tests, dashboard intake, and trusted harness.
 */
const SECRET_TEXT_PATTERN_SPECS = Object.freeze([
  Object.freeze({ id: 'SK_KEY', source: '(?<![A-Za-z0-9])sk-(?:ant-|muse-)?[A-Za-z0-9_-]{16,}', flags: '' }),
  Object.freeze({ id: 'GITHUB_PAT', source: 'github_pat_[A-Za-z0-9_]{20,}', flags: '' }),
  Object.freeze({ id: 'GITHUB_TOKEN', source: 'gh[pousr]_[A-Za-z0-9]{20,}', flags: '' }),
  Object.freeze({ id: 'AWS_AKIA', source: 'AKIA[0-9A-Z]{16}', flags: '' }),
  Object.freeze({ id: 'GCP_AIZA', source: 'AIza[0-9A-Za-z_-]{30,}', flags: '' }),
  Object.freeze({ id: 'SLACK_XOX', source: 'xox[baprs]-[A-Za-z0-9-]{10,}', flags: '' }),
  Object.freeze({ id: 'PEM_PRIVATE_KEY', source: '-----BEGIN [A-Z ]*PRIVATE KEY-----', flags: '' }),
  Object.freeze({ id: 'BEARER_TOKEN', source: 'Bearer\\s+[A-Za-z0-9._-]{20,}', flags: '' }),
  Object.freeze({
    id: 'INLINE_SECRET_ASSIGN',
    source: '(?:api[_-]?key|secret|password|passwd|pwd|passphrase|tokens?|access[_-]?tokens?|refresh[_-]?tokens?|client[_-]?secret|private[_-]?key|authorization|cookies?|session[_-]?cookie|session[_-]?token|session[-_]?id|csrf[_-]?token|xsrf[_-]?token)\\s*[:=]\\s*[\'"][^\'"]{6,}[\'"]',
    flags: 'i',
  }),
  Object.freeze({
    id: 'COOKIE_HEADER',
    source: '(?:^|[\\r\\n])\\s*(?:Set-Cookie|Cookie)\\s*:\\s*[^=\\r\\n;]{1,64}=(?!(?:|null|none|false|true|changeme|placeholder|example|redacted|\\*+|x+|<[^>]*>)(?:\\s|;|$))[^\\r\\n;]{6,}',
    flags: 'i',
  }),
  Object.freeze({
    id: 'CANARY_SECRET',
    source: 'CANARY_SECRET_[A-Za-z0-9_-]{6,}',
    flags: '',
  }),
]);

const SECRET_KEY_REGEX_SOURCE = '^(password|passwd|pwd|passphrase|tokens?|access[_-]?tokens?|refresh[_-]?tokens?|api[_-]?key|secret|client[_-]?secret|authorization|private[_-]?key|cookies?|set[_-]?cookie|session|session[_-]?cookie|session[_-]?token|sessionid|session_id|session-id|csrf|csrf[_-]?token|xsrf[_-]?token|credentials?)$';
const PLACEHOLDER_REGEX_SOURCE = '^(|null|none|false|true|changeme|placeholder|example|redacted|\\*+|x+|<[^>]*>)$';

/**
 * Closed contract object definitions (I5).
 * Codegen compiles these into both Draft 2020-12 JSON Schemas and direct
 * JavaScript structural validators with additionalProperties: false.
 */
const ENTITY_SPECS = Object.freeze({
  boardAgent: Object.freeze({
    closed: true,
    required: Object.freeze(['id', 'role']),
    fields: Object.freeze({
      id: Object.freeze({ type: 'string', pattern: PATTERNS.agentId }),
      role: Object.freeze({ type: 'string', enum: ROLES }),
    }),
  }),
  handoff: Object.freeze({
    closed: true,
    required: Object.freeze([]),
    fields: Object.freeze({
      summary: Object.freeze({ type: 'string' }),
      evidence: Object.freeze({ type: 'string' }),
      nextStep: Object.freeze({ type: 'string' }),
      by: Object.freeze({ type: 'string', pattern: PATTERNS.agentId }),
      at: Object.freeze({ type: 'string', format: 'date-time' }),
    }),
  }),
  historyEvent: Object.freeze({
    closed: true,
    required: Object.freeze(['at', 'by', 'event']),
    fields: Object.freeze({
      at: Object.freeze({ type: 'string', format: 'date-time' }),
      by: Object.freeze({ type: 'string', pattern: PATTERNS.agentId }),
      event: Object.freeze({ type: 'string', enum: HISTORY_EVENTS }),
      previousOwner: Object.freeze({ type: ['string', 'null'], pattern: PATTERNS.agentId }),
    }),
  }),
  boardTask: Object.freeze({
    closed: true,
    required: Object.freeze(['id', 'title', 'status', 'scope']),
    fields: Object.freeze({
      id: Object.freeze({ type: 'string', pattern: PATTERNS.nonWhitespace }),
      title: Object.freeze({ type: 'string', pattern: PATTERNS.nonWhitespace }),
      status: Object.freeze({ type: 'string', enum: STATUSES }),
      scope: Object.freeze({
        type: 'array',
        minItems: 1,
        uniqueItems: true,
        items: Object.freeze({ type: 'string', minLength: 1, pattern: PATTERNS.scopeEntry }),
      }),
      owner: Object.freeze({ type: ['string', 'null'], pattern: PATTERNS.agentId }),
      project: Object.freeze({ type: 'string', pattern: PATTERNS.agentId }),
      acceptance: Object.freeze({
        type: 'array',
        items: Object.freeze({ type: 'string' }),
      }),
      history: Object.freeze({
        type: 'array',
        itemsRef: 'historyEvent',
      }),
      claimedAt: Object.freeze({ type: ['string', 'null'], format: 'date-time' }),
      leaseUntil: Object.freeze({ type: ['string', 'null'], format: 'date-time' }),
      handoff: Object.freeze({ ref: 'handoff' }),
      confirmedBy: Object.freeze({ type: 'string', pattern: PATTERNS.agentId }),
      confirmedAt: Object.freeze({ type: 'string', format: 'date-time' }),
      selfConfirmed: Object.freeze({ type: 'boolean' }),
    }),
  }),
  board: Object.freeze({
    title: 'Muse team board',
    closed: true,
    required: Object.freeze(['agents', 'tasks']),
    fields: Object.freeze({
      version: Object.freeze({ type: 'integer', constVal: CONTRACT_VERSION }),
      revision: Object.freeze({ type: 'integer', minimum: 0 }),
      agents: Object.freeze({ type: 'array', minItems: 1, itemsRef: 'boardAgent' }),
      tasks: Object.freeze({ type: 'array', itemsRef: 'boardTask' }),
    }),
  }),
  registryAgent: Object.freeze({
    closed: true,
    required: Object.freeze(['id', 'role']),
    fields: Object.freeze({
      id: Object.freeze({ type: 'string', pattern: PATTERNS.agentId }),
      role: Object.freeze({ type: 'string', enum: ROLES }),
      channel: Object.freeze({ type: 'string' }),
      focus: Object.freeze({ type: 'string' }),
      active: Object.freeze({ type: 'boolean' }),
    }),
  }),
  registryProject: Object.freeze({
    closed: true,
    required: Object.freeze(['id', 'name']),
    fields: Object.freeze({
      id: Object.freeze({ type: 'string', pattern: PATTERNS.agentId }),
      name: Object.freeze({ type: 'string', pattern: PATTERNS.nonWhitespace }),
      owner: Object.freeze({ type: 'string', pattern: PATTERNS.agentId }),
      repo: Object.freeze({ type: 'string' }),
    }),
  }),
  registryRules: Object.freeze({
    closed: true,
    required: Object.freeze(['leaseMinutes', 'noClaimNoWork', 'productionNeedsOwnerApproval', 'secretsInRepo']),
    fields: Object.freeze({
      branchPattern: Object.freeze({ type: 'string', pattern: PATTERNS.nonWhitespace }),
      leaseMinutes: Object.freeze({ type: 'number', exclusiveMinimum: 0 }),
      noClaimNoWork: Object.freeze({ type: 'boolean', constVal: true }),
      productionNeedsOwnerApproval: Object.freeze({ type: 'boolean', constVal: true }),
      secretsInRepo: Object.freeze({ type: 'boolean', constVal: false }),
    }),
  }),
  registry: Object.freeze({
    title: 'Muse team registry',
    closed: true,
    required: Object.freeze(['version', 'teamLead', 'agents', 'projects', 'rules']),
    fields: Object.freeze({
      version: Object.freeze({ type: 'integer', constVal: CONTRACT_VERSION }),
      teamLead: Object.freeze({ type: 'string', pattern: PATTERNS.agentId }),
      agents: Object.freeze({ type: 'array', minItems: 1, itemsRef: 'registryAgent' }),
      projects: Object.freeze({ type: 'array', minItems: 1, itemsRef: 'registryProject' }),
      rules: Object.freeze({ ref: 'registryRules' }),
      note: Object.freeze({ type: 'string' }),
    }),
  }),
  command: Object.freeze({
    closed: true,
    required: Object.freeze(['op']),
    fields: Object.freeze({
      op: Object.freeze({ type: 'string', enum: Object.freeze(['claim', 'heartbeat', 'transition', 'confirmDone']) }),
      taskId: Object.freeze({ type: 'string', pattern: PATTERNS.nonWhitespace }),
      agentId: Object.freeze({ type: 'string', pattern: PATTERNS.agentId }),
      by: Object.freeze({ type: 'string', pattern: PATTERNS.agentId }),
      status: Object.freeze({ type: 'string', enum: STATUSES }),
      handoff: Object.freeze({ ref: 'handoff' }),
      now: Object.freeze({ type: ['number', 'string'] }),
      leaseMinutes: Object.freeze({ type: 'number', exclusiveMinimum: 0 }),
    }),
  }),
  harnessEvent: Object.freeze({
    title: 'Muse trusted harness structured event',
    closed: true,
    required: Object.freeze([
      'schemaVersion',
      'seq',
      'eventType',
      'checkId',
      'invariantId',
      'verdict',
      'headSha',
      'harnessSource',
      'evidenceRefs',
      'reasonCode',
    ]),
    fields: Object.freeze({
      schemaVersion: Object.freeze({ type: 'integer', constVal: CONTRACT_VERSION }),
      seq: Object.freeze({ type: 'integer', minimum: 1 }),
      eventType: Object.freeze({ type: 'string', enum: Object.freeze(['check_result', 'run_summary']) }),
      checkId: Object.freeze({ type: 'string', pattern: PATTERNS.checkId }),
      invariantId: Object.freeze({ type: 'string', pattern: PATTERNS.invariantId }),
      verdict: Object.freeze({ type: 'string', enum: Object.freeze(['pass', 'fail']) }),
      headSha: Object.freeze({ type: 'string', pattern: PATTERNS.sha40 }),
      harnessSource: Object.freeze({ type: 'string', enum: Object.freeze(['trusted_base_ref', 'trusted_out_of_tree']) }),
      evidenceRefs: Object.freeze({
        type: 'array',
        minItems: 1,
        items: Object.freeze({ type: 'string', pattern: PATTERNS.nonWhitespace }),
      }),
      reasonCode: Object.freeze({ type: 'string', pattern: '^[A-Z0-9_]+$' }),
      expectedCheckCount: Object.freeze({ type: 'integer', minimum: 1 }),
      observedCheckCount: Object.freeze({ type: 'integer', minimum: 0 }),
      passedCount: Object.freeze({ type: 'integer', minimum: 0 }),
      failedCount: Object.freeze({ type: 'integer', minimum: 0 }),
    }),
  }),
});

const HARNESS_PREFLIGHT_CHECKS = Object.freeze([
  Object.freeze({ checkId: 'CHK-I7-POLICY-MANIFEST', invariantId: 'I7' }),
  Object.freeze({ checkId: 'CHK-I5-CODEGEN-SYNC', invariantId: 'I5' }),
  Object.freeze({ checkId: 'CHK-I7-BUNDLE-DETERMINISM', invariantId: 'I7' }),
  Object.freeze({ checkId: 'CHK-I6-SECRET-SCAN', invariantId: 'I6' }),
  Object.freeze({ checkId: 'CHK-I1-LIVE-BOARD-REGISTRY', invariantId: 'I1' }),
]);

const HARNESS_FULL_CHECKS = Object.freeze([
  ...HARNESS_PREFLIGHT_CHECKS,
  Object.freeze({ checkId: 'CHK-I2-SCOPE-ISOLATION', invariantId: 'I2' }),
  Object.freeze({ checkId: 'CHK-I3-LEASE-RFC3339', invariantId: 'I3' }),
  Object.freeze({ checkId: 'CHK-I4-STATE-REPLAY-ATOMICITY', invariantId: 'I4' }),
  Object.freeze({ checkId: 'CHK-I5-STRICT-JSON', invariantId: 'I5' }),
  Object.freeze({ checkId: 'CHK-I6-CANARY-NONLEAK', invariantId: 'I6' }),
  Object.freeze({ checkId: 'CHK-I7-CANDIDATE-PROPERTY-ORACLE', invariantId: 'I7' }),
  Object.freeze({ checkId: 'CHK-I7-SUITE-TAP', invariantId: 'I7' }),
]);

module.exports = {
  CONTRACT_VERSION,
  STATUSES,
  DASHBOARD_STATUS_ORDER,
  ACTIVE_STATUSES,
  CLAIMABLE_STATUSES,
  RECLAIMABLE_STATUSES,
  HEARTBEAT_STATUSES,
  LEASE_WATCH_STATUSES,
  ROLES,
  HISTORY_EVENTS,
  HANDOFF_REQUIRED_FIELDS,
  PATTERNS,
  JSON_LIMITS,
  TRANSITION_TABLE,
  TRANSITIONS_BY_FROM,
  SECRET_TEXT_PATTERN_SPECS,
  SECRET_KEY_REGEX_SOURCE,
  PLACEHOLDER_REGEX_SOURCE,
  ENTITY_SPECS,
  HARNESS_PREFLIGHT_CHECKS,
  HARNESS_FULL_CHECKS,
};
