'use strict';
/**
 * 40 Critical Boundary Mutations (M01–M40) targeting SAFETY-CONTRACT I1–I7:
 *  - Transition table & role/lease gates (M01–M06)
 *  - Scope canonicalization & fail-closed overlap (M07–M11)
 *  - Prepare -> validate -> commit atomicity (M12–M16)
 *  - Strict-JSON boundary parser checks (M17–M22)
 *  - Generated compiled-schema & RFC3339 enforcement (M23–M27)
 *  - Shared secret scanning & canary non-leakage (M28–M32)
 *  - History replay equivalence & idempotency (M33–M36)
 *  - Deterministic bundle & trusted-harness event/policy verification (M37–M40)
 */

const MUTATIONS = Object.freeze([
  // --- Category 1: Transition Table & Role/Lease Gates (M01–M06) ---
  {
    id: 'M01',
    category: 'transition_table',
    invariantId: 'I1',
    description: 'Allow non-lead member to publish backlog -> ready',
    edits: [
      {
        file: 'team/contract/index.cjs',
        target: "    if (task.status === 'backlog' && status === 'ready') {\n      if (!isLead) {",
        replacement: "    if (task.status === 'backlog' && status === 'ready') {\n      if (false && !isLead) {",
      },
      {
        file: 'team/contract/index.cjs',
        target: "      matchedRule.actor === 'team_lead' ? isLead",
        replacement: "      matchedRule.actor === 'team_lead' ? true",
      },
    ],
    testFiles: ['tests/team-board.test.cjs'],
  },
  {
    id: 'M02',
    category: 'transition_table',
    invariantId: 'I4',
    description: 'Allow claimed -> review directly (skipping in_progress)',
    edits: [
      {
        file: 'team/contract/spec.cjs',
        target: "    id: 'submit_review',\n    op: 'transition',\n    event: 'review',\n    from: Object.freeze(['in_progress']),",
        replacement: "    id: 'submit_review',\n    op: 'transition',\n    event: 'review',\n    from: Object.freeze(['claimed', 'in_progress']),",
      },
    ],
    testFiles: ['tests/team-golden-property.test.cjs'],
  },
  {
    id: 'M03',
    category: 'transition_table',
    invariantId: 'I4',
    description: 'Allow confirmDone directly from in_progress (skipping review)',
    edits: [
      {
        file: 'team/contract/spec.cjs',
        target: "    id: 'confirm_done',\n    op: 'confirmDone',\n    event: 'done',\n    from: Object.freeze(['review']),",
        replacement: "    id: 'confirm_done',\n    op: 'confirmDone',\n    event: 'done',\n    from: Object.freeze(['in_progress', 'review']),",
      },
    ],
    testFiles: ['tests/team-board.test.cjs'],
  },
  {
    id: 'M04',
    category: 'transition_table',
    invariantId: 'I1',
    description: 'Allow non-lead member to execute confirmDone',
    edits: [
      {
        file: 'team/contract/index.cjs',
        target: "    if (actor.role !== 'team_lead') {\n      throw new ContractError(\n        'LEAD_REQUIRED',",
        replacement: "    if (false && actor.role !== 'team_lead') {\n      throw new ContractError(\n        'LEAD_REQUIRED',",
      },
    ],
    testFiles: ['tests/team-board.test.cjs'],
  },
  {
    id: 'M05',
    category: 'transition_table',
    invariantId: 'I3',
    description: 'Allow heartbeat() to resurrect an expired lease',
    edits: [
      {
        file: 'team/contract/index.cjs',
        target: '      if (t && HEARTBEAT_SET.has(t.status) && t.owner === agentId && !leaseExpired(t, nowMs)) {',
        replacement: '      if (t && HEARTBEAT_SET.has(t.status) && t.owner === agentId) {',
      },
    ],
    testFiles: ['tests/team-board.test.cjs'],
  },
  {
    id: 'M06',
    category: 'transition_table',
    invariantId: 'I3',
    description: 'Allow reclaim of expired blocked task by another agent (hijack)',
    expectedErrorCode: 'ILLEGAL_CLAIM_STATUS',
    edits: [
      {
        file: 'team/contract/spec.cjs',
        target: "    id: 'reclaim_expired',\n    op: 'claim',\n    event: 'reclaim',\n    from: Object.freeze(['claimed', 'in_progress']),",
        replacement: "    id: 'reclaim_expired',\n    op: 'claim',\n    event: 'reclaim',\n    from: Object.freeze(['claimed', 'in_progress', 'blocked']),",
      },
    ],
    testFiles: ['tests/team-board.test.cjs'],
  },

  // --- Category 2: Scope Canonicalization & Fail-Closed Overlap (M07–M11) ---
  {
    id: 'M07',
    category: 'scope_isolation',
    invariantId: 'I2',
    description: 'Make scopeOverlap fail open (false) on invalid/empty scope',
    edits: [
      {
        file: 'team/contract/primitives.cjs',
        target: '  if (keysA === null || keysB === null) return true;',
        replacement: '  if (keysA === null || keysB === null) return false;',
      },
    ],
    testFiles: ['tests/team-board.test.cjs'],
  },
  {
    id: 'M08',
    category: 'scope_isolation',
    invariantId: 'I2',
    description: 'Disable case-insensitive folding in scopeKey',
    edits: [
      {
        file: 'team/contract/primitives.cjs',
        target: '  return c === null ? null : c.toLowerCase();',
        replacement: '  return c === null ? null : c;',
      },
    ],
    testFiles: ['tests/team-board.test.cjs'],
  },
  {
    id: 'M09',
    category: 'scope_isolation',
    invariantId: 'I2',
    description: 'Allow Windows trailing dot/space alias segments in canonicalScopeEntry',
    edits: [
      {
        file: 'team/contract/primitives.cjs',
        target: '  if (segments.some((seg) => /[. ]$/.test(seg))) return null;',
        replacement: '  if (false && segments.some((seg) => /[. ]$/.test(seg))) return null;',
      },
    ],
    testFiles: ['tests/team-board.test.cjs'],
  },
  {
    id: 'M10',
    category: 'scope_isolation',
    invariantId: 'I2',
    description: 'Expire review tasks in leaseExpired, releasing reserved scope during review',
    edits: [
      {
        file: 'team/contract/index.cjs',
        target: "  if (!task || task.status === 'review' || (!ACTIVE_SET.has(task.status) && task.status !== 'blocked')) {",
        replacement: "  if (!task || (!ACTIVE_SET.has(task.status) && task.status !== 'blocked')) {",
      },
    ],
    testFiles: ['tests/team-board.test.cjs'],
  },
  {
    id: 'M11',
    category: 'scope_isolation',
    invariantId: 'I2',
    description: 'Remove path-segment slash boundary in scopeOverlap prefix check',
    edits: [
      {
        file: 'team/contract/primitives.cjs',
        target: "  return keysA.some((p) => keysB.some((q) => p === q || p.startsWith(q + '/') || q.startsWith(p + '/')));",
        replacement: '  return keysA.some((p) => keysB.some((q) => p === q || p.startsWith(q) || q.startsWith(p)));',
      },
    ],
    testFiles: ['tests/team-board.test.cjs'],
  },

  // --- Category 3: Prepare -> Validate -> Commit Atomicity (M12–M16) ---
  {
    id: 'M12',
    category: 'atomicity',
    invariantId: 'I4',
    description: 'Mutate task.status in-place during prepareOperation before rework scope-clash check',
    edits: [
      {
        file: 'team/contract/index.cjs',
        target: '    if (matchedRule.checksScopeClash) {\n      const clash = board.tasks.find(\n        (t, idx) => idx !== taskIndex && reservesScope(t, nowMs) && t.owner !== nextTask.owner && scopeOverlap(t.scope, nextTask.scope),\n      );',
        replacement: '    task.status = matchedRule.to;\n    if (matchedRule.checksScopeClash) {\n      const clash = board.tasks.find(\n        (t, idx) => idx !== taskIndex && reservesScope(t, nowMs) && t.owner !== nextTask.owner && scopeOverlap(t.scope, nextTask.scope),\n      );',
      },
    ],
    testFiles: ['tests/team-board.test.cjs'],
  },
  {
    id: 'M13',
    category: 'atomicity',
    invariantId: 'I4',
    description: 'Append phantom history event to caller task before leaseMinutes check completes',
    edits: [
      {
        file: 'team/contract/index.cjs',
        target: '    if (matchedRule.issuesLease) {\n      if (!validLeaseMinutes(leaseMinutes)) {',
        replacement: '    if (Array.isArray(task.history)) task.history.push({ at: nowIso, by: agentId, event: status });\n    if (matchedRule.issuesLease) {\n      if (!validLeaseMinutes(leaseMinutes)) {',
      },
    ],
    testFiles: ['tests/team-golden-property.test.cjs'],
  },
  {
    id: 'M14',
    category: 'atomicity',
    invariantId: 'I1',
    description: 'Mutate task.owner in-place before scope-overlap check in claim preparation',
    edits: [
      {
        file: 'team/contract/index.cjs',
        target: '    if (matchedRule.checksScopeClash) {\n      const clash = board.tasks.find(\n        (t, idx) => idx !== taskIndex && reservesScope(t, nowMs) && t.owner !== agentId && scopeOverlap(t.scope, task.scope),\n      );',
        replacement: '    task.owner = agentId;\n    if (matchedRule.checksScopeClash) {\n      const clash = board.tasks.find(\n        (t, idx) => idx !== taskIndex && reservesScope(t, nowMs) && t.owner !== agentId && scopeOverlap(t.scope, task.scope),\n      );',
      },
    ],
    testFiles: ['tests/team-golden-property.test.cjs'],
  },
  {
    id: 'M15',
    category: 'atomicity',
    invariantId: 'I4',
    description: 'Allow commitPrepared to commit an unvalidated prepared operation',
    edits: [
      {
        file: 'team/contract/index.cjs',
        target: "  if (!prepared || prepared.validated !== true) {\n    throw new ContractError('UNVALIDATED_COMMIT', 'contract', 'prepared', 'cannot commit unvalidated operation');\n  }",
        replacement: "  if (!prepared) {\n    throw new ContractError('UNVALIDATED_COMMIT', 'contract', 'prepared', 'cannot commit unvalidated operation');\n  }",
      },
    ],
    testFiles: ['tests/team-board.test.cjs'],
  },
  {
    id: 'M16',
    category: 'atomicity',
    invariantId: 'I4',
    description: 'Commit pasted dashboard board to DOM before intake validation passes',
    rebuildDashboard: true,
    edits: [
      {
        file: 'team/dashboard/client.cjs',
        target: '  const intakeErrors = validateDashboardIntake(parsed);\n  if (intakeErrors.length > 0) {',
        replacement: "  renderBoard(parsed, 'custom');\n  const intakeErrors = validateDashboardIntake(parsed);\n  if (intakeErrors.length > 0) {",
      },
    ],
    testFiles: ['tests/team-dashboard.test.cjs'],
  },

  // --- Category 4: Strict-JSON Boundary Checks (M17–M22) ---
  {
    id: 'M17',
    category: 'strict_json',
    invariantId: 'I5',
    description: 'Allow duplicate JSON object keys (last-wins bypass)',
    edits: [
      {
        file: 'team/contract/strict-json.cjs',
        target: "        if (seenKeys.has(key)) {\n          fail('DUPLICATE_KEY', 'Duplicate object key rejected in strict JSON', keyPos);\n        }",
        replacement: "        if (false && seenKeys.has(key)) {\n          fail('DUPLICATE_KEY', 'Duplicate object key rejected in strict JSON', keyPos);\n        }",
      },
    ],
    testFiles: ['tests/team-contract-strict-json.test.cjs'],
  },
  {
    id: 'M18',
    category: 'strict_json',
    invariantId: 'I5',
    description: 'Allow trailing garbage after root JSON value',
    edits: [
      {
        file: 'team/contract/strict-json.cjs',
        target: "  if (i !== len) {\n    fail('TRAILING_DATA', 'Trailing non-whitespace data after root JSON value');\n  }",
        replacement: "  if (false && i !== len) {\n    fail('TRAILING_DATA', 'Trailing non-whitespace data after root JSON value');\n  }",
      },
    ],
    testFiles: ['tests/team-contract-strict-json.test.cjs'],
  },
  {
    id: 'M19',
    category: 'strict_json',
    invariantId: 'I5',
    description: 'Allow overflow/non-finite numbers (Infinity) in strict JSON',
    edits: [
      {
        file: 'team/contract/strict-json.cjs',
        target: "    if (!Number.isFinite(num)) {\n      fail('NON_FINITE_NUMBER', 'Non-finite number rejected in strict JSON', start);\n    }",
        replacement: "    if (false && !Number.isFinite(num)) {\n      fail('NON_FINITE_NUMBER', 'Non-finite number rejected in strict JSON', start);\n    }",
      },
    ],
    testFiles: ['tests/team-contract-strict-json.test.cjs'],
  },
  {
    id: 'M20',
    category: 'strict_json',
    invariantId: 'I5',
    description: 'Allow unpaired low UTF-16 surrogate escapes in JSON strings',
    edits: [
      {
        file: 'team/contract/strict-json.cjs',
        target: "          } else if (unit >= 0xDC00 && unit <= 0xDFFF) {\n            fail('INVALID_SURROGATE_ESCAPE', 'Unpaired low surrogate escape in JSON string', i);",
        replacement: "          } else if (false && unit >= 0xDC00 && unit <= 0xDFFF) {\n            fail('INVALID_SURROGATE_ESCAPE', 'Unpaired low surrogate escape in JSON string', i);",
      },
    ],
    testFiles: ['tests/team-contract-strict-json.test.cjs'],
  },
  {
    id: 'M21',
    category: 'strict_json',
    invariantId: 'I5',
    description: 'Disable maxDepth nesting enforcement on JSON arrays',
    edits: [
      {
        file: 'team/contract/strict-json.cjs',
        target: "    if (ch === 0x5B) { // '['\n      if (depth + 1 > maxDepth) fail('MAX_DEPTH_EXCEEDED', 'JSON nesting exceeds maximum depth');",
        replacement: "    if (ch === 0x5B) { // '['\n      if (false && depth + 1 > maxDepth) fail('MAX_DEPTH_EXCEEDED', 'JSON nesting exceeds maximum depth');",
      },
    ],
    testFiles: ['tests/team-contract-strict-json.test.cjs'],
  },
  {
    id: 'M22',
    category: 'strict_json',
    invariantId: 'I5',
    description: 'Disable maxBytes payload size limit enforcement in parseJsonStrict',
    edits: [
      {
        file: 'team/contract/strict-json.cjs',
        target: "    if (byteLen > maxBytes) {\n      throw new ContractError('MAX_SIZE_EXCEEDED', 'strict_json', '$', 'JSON payload exceeds maximum byte limit', 0);\n    }",
        replacement: "    if (false && byteLen > maxBytes) {\n      throw new ContractError('MAX_SIZE_EXCEEDED', 'strict_json', '$', 'JSON payload exceeds maximum byte limit', 0);\n    }",
      },
    ],
    testFiles: ['tests/team-contract-strict-json.test.cjs'],
  },

  // --- Category 5: Generated-Schema & RFC3339 Enforcement (M23–M27) ---
  {
    id: 'M23',
    category: 'generated_schema',
    invariantId: 'I5',
    description: 'Allow unknown undeclared fields on closed boardTask objects',
    edits: [
      {
        file: 'team/contract/compiled-validators.gen.cjs',
        target: "    if (!KEYS_boardTask.has(k)) return fail('UNKNOWN_FIELD', pathLabel);",
        replacement: "    if (false && !KEYS_boardTask.has(k)) return fail('UNKNOWN_FIELD', pathLabel);",
      },
    ],
    testFiles: ['tests/team-golden-property.test.cjs'],
  },
  {
    id: 'M24',
    category: 'generated_schema',
    invariantId: 'I5',
    description: 'Allow unknown undeclared fields on closed handoff objects',
    edits: [
      {
        file: 'team/contract/compiled-validators.gen.cjs',
        target: "    if (!KEYS_handoff.has(k)) return fail('UNKNOWN_FIELD', pathLabel);",
        replacement: "    if (false && !KEYS_handoff.has(k)) return fail('UNKNOWN_FIELD', pathLabel);",
      },
    ],
    testFiles: ['tests/team-contract-strict-json.test.cjs'],
  },
  {
    id: 'M25',
    category: 'generated_schema',
    invariantId: 'I3',
    description: 'Allow timezone-naive timestamps without Z or ±HH:MM offset in parseRfc3339',
    edits: [
      {
        file: 'team/contract/primitives.cjs',
        target: '  const m = /^(\\d{4})-(\\d{2})-(\\d{2})T(\\d{2}):(\\d{2}):(\\d{2})(?:\\.\\d+)?(Z|[+-]\\d{2}:\\d{2})$/.exec(value);',
        replacement: '  const m = /^(\\d{4})-(\\d{2})-(\\d{2})T(\\d{2}):(\\d{2}):(\\d{2})(?:\\.\\d+)?(Z|[+-]\\d{2}:\\d{2})?$/.exec(value);',
      },
      {
        file: 'team/contract/primitives.cjs',
        target: "  if (offset !== 'Z') {",
        replacement: "  if (offset && offset !== 'Z') {",
      },
    ],
    testFiles: ['tests/team-board.test.cjs'],
  },
  {
    id: 'M26',
    category: 'generated_schema',
    invariantId: 'I3',
    description: 'Weaken leap-year/month calendar day bound in parseRfc3339 to fixed 31',
    edits: [
      {
        file: 'team/contract/primitives.cjs',
        target: '    day < 1 || day > days[month - 1] ||',
        replacement: '    day < 1 || day > 31 ||',
      },
    ],
    testFiles: ['tests/team-board.test.cjs'],
  },
  {
    id: 'M27',
    category: 'generated_schema',
    invariantId: 'I5',
    description: 'Drift committed team/board.schema.json from generated contract spec',
    edits: [
      {
        file: 'team/board.schema.json',
        target: '  "title": "Muse team board",',
        replacement: '  "title": "Manual drifted board schema",',
      },
    ],
    testFiles: ['tests/team-contract-strict-json.test.cjs'],
  },

  // --- Category 6: Secret Scanning & Canary Non-Leakage (M28–M32) ---
  {
    id: 'M28',
    category: 'secret_scan',
    invariantId: 'I6',
    description: 'Disable unicode/hex escape decoding in secret text scanner',
    edits: [
      {
        file: 'team/contract/secret-scan.cjs',
        target: '  const decoded = decodeEscapes(text);\n  if (decoded !== text) {',
        replacement: '  const decoded = text;\n  if (decoded !== text) {',
      },
    ],
    testFiles: ['tests/team-secret-scan.test.cjs'],
  },
  {
    id: 'M29',
    category: 'secret_scan',
    invariantId: 'I6',
    description: 'Drop cookie, session, and CSRF keys from SECRET_KEY_REGEX_SOURCE',
    edits: [
      {
        file: 'team/contract/spec.cjs',
        target: "const SECRET_KEY_REGEX_SOURCE = '^(password|passwd|pwd|passphrase|tokens?|access[_-]?tokens?|refresh[_-]?tokens?|api[_-]?key|secret|client[_-]?secret|authorization|private[_-]?key|cookies?|set[_-]?cookie|session|session[_-]?cookie|session[_-]?token|sessionid|session_id|session-id|csrf|csrf[_-]?token|xsrf[_-]?token|credentials?)$';",
        replacement: "const SECRET_KEY_REGEX_SOURCE = '^(password|passwd|pwd|api[_-]?key|secret)$';",
      },
    ],
    testFiles: ['tests/team-secret-scan.test.cjs'],
  },
  {
    id: 'M30',
    category: 'secret_scan',
    invariantId: 'I6',
    description: 'Skip __proto__ own property during recursive JSON secret AST scan',
    edits: [
      {
        file: 'team/contract/secret-scan.cjs',
        target: '    const keys = Object.getOwnPropertyNames(node);',
        replacement: "    const keys = Object.getOwnPropertyNames(node).filter((k) => k !== '__proto__');",
      },
    ],
    testFiles: ['tests/team-secret-scan.test.cjs'],
  },
  {
    id: 'M31',
    category: 'secret_scan',
    invariantId: 'I6',
    description: 'Allow numeric secrets/passwords under sensitive JSON keys',
    edits: [
      {
        file: 'team/contract/secret-scan.cjs',
        target: "    if (t === 'number') {\n      if (underSensitiveKey) {\n        return { detected: true, reasonCode: 'SENSITIVE_JSON_KEY_NUMBER' };\n      }",
        replacement: "    if (t === 'number') {\n      if (false && underSensitiveKey) {\n        return { detected: true, reasonCode: 'SENSITIVE_JSON_KEY_NUMBER' };\n      }",
      },
    ],
    testFiles: ['tests/team-secret-scan.test.cjs'],
  },
  {
    id: 'M32',
    category: 'secret_scan',
    invariantId: 'I6',
    description: 'Disable safeDiagnosticId redaction so raw untrusted IDs/canaries leak into errors',
    edits: [
      {
        file: 'team/contract/secret-scan.cjs',
        target: "function safeDiagnosticId(value) {\n  if (typeof value !== 'string') return '[redacted]';\n  if (!SAFE_SHORT_ID_RE.test(value)) return '[redacted]';\n  if (SENSITIVE_HINT_RE.test(value)) return '[redacted]';\n  if (scanText(value)) return '[redacted]';\n  return value;\n}",
        replacement: "function safeDiagnosticId(value) {\n  return String(value);\n}",
      },
    ],
    testFiles: ['tests/team-golden-property.test.cjs'],
  },

  // --- Category 7: History Replay Equivalence & Idempotency (M33–M36) ---
  {
    id: 'M33',
    category: 'history_replay',
    invariantId: 'I4',
    description: 'Bypass transition-table execution during persisted root history replay',
    edits: [
      {
        file: 'team/contract/index.cjs',
        target: "    const initialStatus = startsFromBacklog ? 'backlog' : 'ready';\n    const replayRes = isRootHistory\n      ? runFromInitialState(initialStatus, null, null)",
        replacement: "    const initialStatus = startsFromBacklog ? 'backlog' : 'ready';\n    const replayRes = isRootHistory\n      ? { ok: true, finalTask: task }",
      },
    ],
    testFiles: ['tests/team-board.test.cjs'],
  },
  {
    id: 'M34',
    category: 'history_replay',
    invariantId: 'I4',
    description: 'Allow out-of-order decreasing timestamps in persisted task history',
    edits: [
      {
        file: 'team/contract/index.cjs',
        target: '      if (!Number.isFinite(atMs) || atMs < prevAt) {',
        replacement: '      if (!Number.isFinite(atMs)) {',
      },
      {
        file: 'team/contract/index.cjs',
        target: '        if (at < previousAt) {\n          errors.push(`task ${tid}: history events out of order`);',
        replacement: '        if (false && at < previousAt) {\n          errors.push(`task ${tid}: history events out of order`);',
      },
      {
        file: 'team/contract/index.cjs',
        target: '        if (!Number.isFinite(at) || at < prev) {',
        replacement: '        if (!Number.isFinite(at)) {',
      },
    ],
    testFiles: ['tests/team-board.test.cjs'],
  },
  {
    id: 'M35',
    category: 'history_replay',
    invariantId: 'I4',
    description: 'Break idempotency of same-owner live claimTask on active in_progress task',
    edits: [
      {
        file: 'team/contract/index.cjs',
        target: "    if (\n      (task.status === 'claimed' || task.status === 'in_progress') &&\n      task.owner === agentId &&\n      !expired &&\n      !opts.expectReclaim &&\n      !opts.rejectIdempotentInHistory\n    ) {",
        replacement: '    if (false) {',
      },
    ],
    testFiles: ['tests/team-board.test.cjs'],
  },
  {
    id: 'M36',
    category: 'history_replay',
    invariantId: 'I4',
    description: 'Skip verification that persisted selfConfirmed matches replayed confirmDone outcome',
    edits: [
      {
        file: 'team/contract/index.cjs',
        target: '      if (task.selfConfirmed !== sim.selfConfirmed) {\n        errors.push(`task ${safeDiagnosticId(task.id)}: selfConfirmed must match owner/team_lead`);\n      }',
        replacement: '      if (false) {}',
      },
      {
        file: 'team/contract/index.cjs',
        target: '      if (t.selfConfirmed !== (t.owner === leadId)) {\n        errors.push(`task ${tid}: selfConfirmed must match owner/team_lead`);\n      }',
        replacement: '      if (false) {}',
      },
    ],
    testFiles: ['tests/team-board.test.cjs'],
  },

  // --- Category 8: Bundle Determinism & Trusted Harness / Policy (M37–M40) ---
  {
    id: 'M37',
    category: 'bundle_and_harness',
    invariantId: 'I7',
    description: 'Introduce manual drift into committed public/team.html bundle',
    edits: [
      {
        file: 'public/team.html',
        target: '<title>Team Supervision Dashboard — Muse 2026</title>',
        replacement: '<title>Team Supervision Dashboard — Manual Drift</title>',
      },
    ],
    testFiles: ['tests/team-dashboard.test.cjs'],
  },
  {
    id: 'M38',
    category: 'bundle_and_harness',
    invariantId: 'I7',
    description: 'Allow verify-events.cjs to accept missing required check events / count mismatch',
    edits: [
      {
        file: 'trusted-harness/verify-events.cjs',
        target: "  if (lines.length !== requiredChecks.length + 1) {\n    return { ok: false, code: 'EVENT_COUNT_MISMATCH' };\n  }",
        replacement: "  if (lines.length < 2) {\n    return { ok: false, code: 'EVENT_COUNT_MISMATCH' };\n  }",
      },
      {
        file: 'trusted-harness/verify-events.cjs',
        target: "  if (seenCheckIds.size !== requiredChecks.length) {\n    return { ok: false, code: 'MISSING_REQUIRED_CHECK' };\n  }",
        replacement: '  if (false) {}',
      },
    ],
    testFiles: ['tests/team-gate.test.cjs'],
  },
  {
    id: 'M39',
    category: 'bundle_and_harness',
    invariantId: 'I7',
    description: 'Allow verify-events.cjs to accept events with wrong headSha',
    edits: [
      {
        file: 'trusted-harness/verify-events.cjs',
        target: "    if (ev.headSha !== expectedSha) {\n      return { ok: false, code: 'HEAD_SHA_MISMATCH' };\n    }",
        replacement: "    if (false && ev.headSha !== expectedSha) {\n      return { ok: false, code: 'HEAD_SHA_MISMATCH' };\n    }",
      },
    ],
    testFiles: ['tests/team-gate.test.cjs'],
  },
  {
    id: 'M40',
    category: 'bundle_and_harness',
    invariantId: 'I7',
    description: 'Weaken gate-policy workflowOk from exact structural allowlist to substring check',
    edits: [
      {
        file: 'team/lib/gate-policy.cjs',
        target: "function workflowOk(text) {\n  if (typeof text !== 'string') return false;\n  const norm = text.replace(/\\r\\n|\\r/g, '\\n').replace(/\\n+$/, '\\n');\n  return norm === EXPECTED_WORKFLOW;\n}",
        replacement: "function workflowOk(text) {\n  return typeof text === 'string' && text.includes('name: team-ci');\n}",
      },
    ],
    testFiles: ['tests/team-secret-scan.test.cjs'],
  },
]);

module.exports = { MUTATIONS };
