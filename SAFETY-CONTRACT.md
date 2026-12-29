# SAFETY-CONTRACT — Team Coordination, Dashboard & Trusted Enforcement (Round 10)

Status: **Authoritative Contract (`ROUND10-CONTRACT FIX COMPLETE`)**
Supersedes: Frozen reference PR #7 (`feat/team-dashboard`) and PR #8 (`fix/team-ci-board-live`)

---

## 1. Threat Model

### 1.1 Protected Assets

| Asset ID | Asset | Security Objective |
| :--- | :--- | :--- |
| **A1** | **Coordination Ledger** (`team/board.json`, `team/registry.json`, `task.history`) | Integrity of agent roles, single-lead authority, exclusive task ownership, non-overlapping file scopes, lease liveness, and authentic `done` history. |
| **A2** | **Secrets & Credentials** (API keys, PATs, Bearer tokens, cookies, session/CSRF tokens, private keys, passwords) | Zero presence in committed team/CI/dashboard artifacts and zero leakage into errors, logs, test output, structured harness events, or dashboard DOM. |
| **A3** | **Supervision Truth** (`public/team.html`, `dist/team.html`) | Deterministic, tamper-evident, XSS-safe read-only visibility into live vs stale vs custom board state, lease expiry, and scope conflicts. |
| **A4** | **Authoritative Enforcement Boundary** (`.github/workflows/team-ci.yml`, `.github/CODEOWNERS`, `trusted-harness/`, `team/contract/`, `team/codegen/`) | Fail-closed verification independent of candidate self-attestation, ensuring broken or weakened code/data cannot pass CI silently. |

### 1.2 Trust Boundaries

1. **TB1 — Programmatic & JSON API Boundary** (`team/contract/index.cjs`, `team/lib/board.cjs`): Untrusted callers and JSON command payloads invoking `claimTask`, `heartbeat`, `transition`, `confirmDone`, `executeOperation`, or `parseBoardStrict`.
2. **TB2 — Persistence & History Replay Boundary** (`team/board.json`, `team/registry.json`, `replayCommands`, `replayTaskHistory`): Persisted JSON bytes and historical event sequences loaded from disk or replayed across runs.
3. **TB3 — Dashboard Intake & Bundle Build Boundary** (`team/dashboard/client.cjs`, `team/codegen/build-dashboard.cjs`, `public/team.html`, `dist/team.html`): Untrusted HTTP `fetch()` bodies from raw GitHub URLs and untrusted user-pasted JSON in the browser textarea, plus deterministic static bundle generation.
4. **TB4 — Candidate vs Out-of-Tree Trusted Harness Boundary** (`trusted-harness/run-harness.cjs`, `trusted-harness/verify-events.cjs`): Untrusted candidate checkout (`CANDIDATE_DIR` at `HEAD_SHA`) evaluated from an isolated trusted directory outside candidate control (`$RUNNER_TEMP/trusted`, extracted from `BASE_SHA` once bootstrapped on `main`), communicating verdicts via strict-JSON NDJSON events verified in a separate CI step.

### 1.3 Attacker & Failure Capabilities

- **AC1 — Malicious or Accidental Candidate Code**: A candidate change may weaken validation rules, mutate shared state partially before throwing, delete or de-wire tests (`test.skip`, `test.todo`, `if (false)`, empty test callbacks, forged TAP summaries), modify expected test snapshots, or drift generated schemas/dashboard bundles from source contract rules.
- **AC2 — Crafted Boundary Inputs, History & Dashboard Payloads**: Inputs may contain duplicate JSON keys (`{"status":"done","status":"ready"}` targeting `JSON.parse` last-wins), trailing garbage, `NaN`/`Infinity`, JS comments, lone UTF-16 surrogates, invalid UTF-8 byte sequences, UTF-8 BOM, excessive nesting depth or payload size, unknown fields on closed objects, `__proto__` payloads, Windows/Unicode path aliases (`team./lib`, `team /lib`, `TEAM//lib`, `../x`, wildcards), timezone-naive or impossible calendar timestamps (`2026-02-29T00:00:00Z`), or forged `done` histories.
- **AC3 — Embedded Secrets & Diagnostic Exfiltration**: Secrets may appear raw, unicode/hex-escaped (`\uXXXX`, `\u{...}`, `\xXX`), nested in arrays/objects/`__proto__`, or planted inside invalid fields/patterns to provoke validators or test runners into printing the secret in error messages, logs, events, or UI banners.
- **AC4 — State-Machine & Ordering Tampering**: Replay or persisted `history` may attempt illegal transitions (`claimed -> review` skipping `in_progress`, member `backlog -> ready`, member `confirmDone`, hijacking expired `review` or `blocked` tasks via `claim`, reviving dead leases via `heartbeat`, duplicate `done` events, out-of-order timestamps) or trigger async `fetch`/paste/reset races in the dashboard.
- **AC5 — Environmental Nondeterminism**: Execution across differing timezones (`UTC`, `Asia/Saigon`, `America/New_York`), line endings (`LF`, `CRLF`, mixed `LF`/`CRLF`), key insertion orders, or build environments.

---

## 2. Invariants I1–I7 & Provenance

> **Provenance Note (Recovered vs Newly Formalized in Round 10):**
> Prior docs (`team/README.md` mandatory rules 1–7, `team/lib/board.cjs` header invariants) and frozen PR #7 / PR #8 (Rounds 1–9) defined and iteratively hardened the underlying domain rules below, but did **not** assign literal `I1`–`I7` identifiers.
> In Round 10, **I1–I7 are newly formalized by identifier** from the threat model and existing Round 1–9 rules **without weakening any recovered rule**, adding explicit Round 10 architectural guarantees in **I4** (unified `prepare → validate → commit` replay equivalence & atomicity), **I5** (universal strict-JSON at every boundary + generated compiled validators with zero runtime generic schema interpreter), and **I7** (deterministic bundle rebuild-and-compare + out-of-tree structured-event trusted harness).

### I1 — Single Lead, Registered Identity & Exclusive Ownership
*(Recovered from `team/README.md` §Vai trò & Rule 1, `team/lib/board.cjs`, and PR #8 live registry sync; newly labeled `I1`)*
1. Every agent ID and project ID matches `^[a-z0-9._-]+$` (no leading/trailing/embedded whitespace), agent roles are strictly `'team_lead' | 'member'`, agent IDs and task IDs are unique, and **exactly one** `team_lead` exists.
2. When paired with `registry.json`, `registry.teamLead` equals the single `team_lead` ID, `board.agents` and `registry.agents` match 1-to-1 on `(id, role)`, `registry.projects` is non-empty with unique valid IDs and non-empty names, every task `project` exists in `registry.projects`, and `registry.rules` enforces `secretsInRepo: false`, `noClaimNoWork: true`, `productionNeedsOwnerApproval: true`, and `leaseMinutes > 0`.
3. Every task has at most one owner (`null` or a registered `board.agents[].id`). `backlog` and `ready` tasks MUST have `owner: null` and `leaseUntil: null`. `claimed`, `in_progress`, `review`, `blocked`, and `done` tasks MUST have a non-null registered `owner`. `done` tasks MUST have `leaseUntil: null`.

### I2 — Canonical Scope Isolation & Fail-Closed Overlap
*(Recovered from `team/README.md` Rules 2 & 5, `team/lib/board.cjs`, and PR #7/#8 NFC parity; newly labeled `I2`)*
1. Every task has a non-empty `scope[]` of unique canonical NFC repo-relative paths: no empty strings, control chars, leading `/`, Windows drive letters (`C:`), `.` or `..` segments, glob/ADS chars (`*?[]{}:`), or Windows trailing dot/space on any segment (`team./lib`, `team /lib`). Persisted live and dashboard boards require every `scope[]` entry to already equal its canonical string.
2. Overlap comparison (`scopeOverlap`) uses NFC + ASCII/Unicode `.toLowerCase()` (without NFKC or `ß -> ss` folding, keeping distinct files like `docs/straße.md` and `docs/strasse.md` distinct) on path-segment boundaries (`team` overlaps `team/lib`, never `team-a`), and **fails closed** (`returns true` if either scope is non-array, empty, or contains any invalid entry).
3. Two tasks that reserve scope (`claimed` or `in_progress` with an unexpired lease, or `review` unconditionally) owned by **different** agents MUST NEVER overlap in scope. Same-owner tasks may overlap; `blocked` tasks retain their owner without reserving scope; a pre-existing conflict between two unrelated tasks does not deadlock claiming a non-overlapping `ready` task.

### I3 — Strict RFC3339 Timestamps, Lease Liveness & Anti-Hijack Lifecycle
*(Recovered from `team/README.md` Rule 3, `team/lib/board.cjs`, and PR #6/#7/#8; newly labeled `I3`)*
1. Every persisted timestamp (`claimedAt`, `leaseUntil`, `confirmedAt`, `history[].at`, `handoff.at`) MUST be a valid RFC3339 date-time with explicit `Z` or `±HH:MM` offset and valid calendar/leap-year bounds (`parseRfc3339`), producing identical epoch milliseconds across all `TZ` settings.
2. `claimed` and `in_progress` tasks require a valid RFC3339 `leaseUntil`. Once `leaseUntil <= now`, the lease is dead: `heartbeat()` renews **only** live leases (`claimed`, `in_progress`, `blocked` with `leaseUntil > now`) and NEVER resurrects an expired, `null`, or invalid lease; non-release transitions on an expired lease are rejected.
3. Reclaim after lease expiry is allowed **only** for `claimed` and `in_progress`. `review` never expires (waits on `team_lead`, keeps scope reserved, cannot be claimed/hijacked) and `blocked` keeps its owner (cannot be claimed/hijacked even when expired; `owner` or `team_lead` can always release `blocked` or expired tasks to `ready` so no task can deadlock). Same-owner `claimTask` while active with a live lease is an idempotent no-op.

### I4 — Unified State Machine, Lead-Gated `done`, Replay Equivalence & Atomic Commit
*(Recovered from `team/README.md` Rule 5 & PR #7/#8 rounds 7–9 `done` history; newly extended & formalized as `I4` with Round 10 unified `prepare → validate → commit` and replay equivalence)*
1. All live operations (`claimTask`, `heartbeat`, `transition`, `confirmDone`, `executeOperation`) and all history replays (`replayCommands`, `replayTaskHistory`) execute through the **single shared `TRANSITION_TABLE`** and the **same atomic `prepareOperation → validatePrepared → commitPrepared` pipeline** (no parallel or legacy transition/history checker).
2. Legal state transitions:
   - `backlog -> ready` (`team_lead` only)
   - `ready -> claimed` (`claimTask` by any registered agent)
   - `claimed | in_progress (expired) -> claimed` (`claimTask` reclaim by any registered agent, recording `event: 'reclaim'` and `previousOwner`)
   - `claimed -> in_progress | blocked | ready` (`owner`, plus `team_lead` rescue to `ready` when expired)
   - `in_progress -> review | blocked | ready` (`owner`, plus `team_lead` rescue to `ready` when expired; `review` requires non-empty `handoff.{summary, evidence, nextStep}`)
   - `review -> in_progress | blocked` (`owner` or `team_lead`; rework `in_progress` checks scope clashes and issues a fresh lease)
   - `blocked -> ready` (`owner` or `team_lead`, including corrupt ownerless `blocked` rescue)
   - `review -> done` (**exclusively** via `confirmDone` by `team_lead`, idempotent for the same lead; sets `confirmedBy = leadId`, `confirmedAt = iso(now)`, `selfConfirmed = (owner === leadId)`, `leaseUntil = null`; confirmation fields are forbidden when `status !== 'done'`).
3. Every `done` task (and every persisted history stream) MUST have monotonically non-decreasing RFC3339 `history[].at` timestamps and MUST replay step-by-step through `prepareOperation → validatePrepared → commitPrepared` to match the task's persisted `status`, `owner`, `confirmedBy`, `confirmedAt`, and `selfConfirmed` (rejecting skipped `in_progress` or `review`, duplicate `done`, intervening events between `review` and `done`, or non-lead confirmation).
4. **Atomicity**: Any failure during `prepareOperation` or `validatePrepared` (or dashboard intake validation) commits **nothing** — zero in-place mutation of `board` or `task`, zero side effects, zero appended history events, and zero corruption of the dashboard's active snapshot/badge/KPIs.

### I5 — Strict JSON & Compiled Closed-Contract Enforcement at Every Boundary
*(Recovered from PR #8 rounds 7–9 strict JSON & schema checks; newly extended & formalized as `I5` for Round 10 universal boundary enforcement and codegen)*
1. Every JSON boundary — programmatic JSON intake, persisted `board.json`/`registry.json`, history/replay payloads, dashboard `fetch()` and pasted JSON, and structured harness events — parses exclusively through `team/contract/strict-json.cjs` (`parseJsonStrict`), rejecting:
   - Duplicate object keys at any nesting level (including unicode-escaped duplicates such as `"id"` vs `"\u0069d"` and `"__proto__"`), never last-wins;
   - Trailing garbage/tokens, comments, single quotes, trailing commas, unquoted keys, `NaN`/`Infinity`/`-Infinity`, leading `+`/leading zeros;
   - Invalid UTF-8 byte sequences (`TextDecoder('utf-8', { fatal: true })`), UTF-8 BOM, unescaped control chars (`U+0000..U+001F`), and lone UTF-16 surrogates (raw or `\uD800`–`\uDFFF` escaped);
   - Payloads exceeding `maxBytes` or nesting exceeding `maxDepth`;
   - Prototype pollution (`__proto__` is defined via `Object.defineProperty` as a safe enumerable own property).
2. Structural enforcement executes **generated compiled JavaScript validators** (`team/contract/compiled-validators.gen.cjs`), rejecting wrong types and unknown fields on closed contract objects (`additionalProperties: false` across board, agent, task, handoff, historyEvent, registry, command, and harnessEvent). **No runtime generic JSON Schema interpreter exists in the enforcement path.**
3. Committed JSON Schemas (`team/board.schema.json`, `team/registry.schema.json`, `team/harness-event.schema.json`) and `team/contract/compiled-validators.gen.cjs` are deterministically generated from `team/contract/spec.cjs` by `team/codegen/generate.cjs`, and CI fails closed on any regeneration diff.

### I6 — Zero Secret Presence & Zero Secret Leakage
*(Recovered from `team/README.md` Rules 6 & 7 and PR #7/#8 rounds 3–9 scanner & withholding; newly formalized as `I6` across all shared consumers)*
1. One shared scanner (`team/contract/secret-scan.cjs`) inspects all files in team/CI/dashboard/harness scope and all boundary payloads:
   - Raw text + decoded escapes (`\uXXXX`, `\u{...}`, `\xXX`) matched against token/key/cookie/PEM/Bearer/canary patterns (`sk-*`, `github_pat_*`, `gh[pousr]_*`, `AKIA*`, `AIza*`, `xox*`, `PRIVATE KEY`, `Bearer`, `Cookie`/`Set-Cookie`, secret assignments, `CANARY_SECRET_*`);
   - Recursive JSON AST traversal over all own property names (including `__proto__`) and nested arrays/objects, flagging any sensitive key (`password`, `token(s)`, `api_key`, `secret`, `authorization`, `private_key`, `cookie(s)`, `set-cookie`, `session*`, `csrf*`, `xsrf*`, `credential*`, etc.) carrying a non-placeholder string or numeric value.
2. All `ContractError` instances, validation messages, test assertions, structured harness events, logs, and dashboard error banners emit **structured error codes and fixed field labels only**, never interpolating raw untrusted values, keys, regexes, or secret substrings.

### I7 — Deterministic Dashboard Bundle & Independent Out-of-Tree Trusted Harness
*(Recovered from PR #7 rounds 2–8 dashboard contract and PR #8 rounds 3–9 CI gate; newly extended & formalized as `I7` for Round 10 deterministic bundling and out-of-tree structured-event verification)*
1. `public/team.html` and `dist/team.html` are built deterministically from `team/dashboard/template.html`, `team/dashboard/client.cjs`, `team/board.example.json`, and the shared `team/contract/*` modules (`team/codegen/build-dashboard.cjs`) with LF line endings, canonical JSON serialization, zero timestamps/randomness/absolute paths, zero external `<script src>`, and zero `innerHTML`. CI rebuilds the bundle and compares byte-for-byte, failing on any drift or dirty working tree.
2. Dashboard runtime enforces strict-JSON + shared contract + secret scan before committing any live or pasted board, preserves accurate source badges (`Live`, `STALE` strictly by data age `> 90s` on `5s` tick and `visibilitychange`, `Custom`, `Example`, `Unavailable`), coalesces refresh bursts, guards async races via `fetchGeneration`, and clears manual drafts on `Reset / Retry Live`.
3. Authoritative verification (`trusted-harness/run-harness.cjs`) runs from an isolated read-only trusted directory outside the candidate workspace (extracted from `BASE_SHA` once present on `main`), never `require()`s candidate modules into the harness verdict process, evaluates candidate code in isolated child processes against trusted golden and property oracles, and emits strict-JSON NDJSON events (`team/harness-event.schema.json`) containing `checkId`, `invariantId`, `verdict`, `evidenceRefs`, and `headSha`. `trusted-harness/verify-events.cjs` independently validates the event stream in CI and fails closed on any missing/malformed event, missing check, count mismatch, SHA mismatch, secret match, or non-pass verdict.

---

## 3. Architecture & Trust-Boundary Diagram

```mermaid
flowchart TD
  SPEC["team/contract/spec.cjs (Single Contract Spec)"] --> CODEGEN["team/codegen/generate.cjs + build-dashboard.cjs"]
  CODEGEN --> SCHEMAS["Generated Schemas: board / registry / harness-event .schema.json"]
  CODEGEN --> COMPILED["team/contract/compiled-validators.gen.cjs"]
  SPEC --> ENGINE["team/contract/index.cjs + strict-json.cjs + secret-scan.cjs"]
  COMPILED --> ENGINE
  ENGINE --> CORE["Thin Consumer: team/lib/board.cjs"]
  ENGINE --> CODEGEN
  CODEGEN --> BUNDLE["Deterministic Bundle: public/team.html + dist/team.html"]
  ENGINE --> HARNESS["Out-of-Tree Trusted Harness: trusted-harness/run-harness.cjs"]
  HARNESS -->|"spawnSync isolated worker"| CANDIDATE["Untrusted Candidate Checkout"]
  HARNESS -->|"Strict-JSON NDJSON"| EVENTS["harness-events.ndjson"]
  EVENTS --> VERIFY["Independent Verifier: trusted-harness/verify-events.cjs"]
```

---

## 4. Invariant Traceability Table

| Invariant | Enforcing Code Locations | Authoritative Tests & Oracles | Critical Mutations Killed (`40/40`) |
| :--- | :--- | :--- | :--- |
| **I1** — Single lead, registered identity & exclusive ownership | `team/contract/spec.cjs`, `team/contract/compiled-validators.gen.cjs`, `team/contract/index.cjs` (`validateBoardContract`, `validateRegistryContract`, `validateLivePair`), `trusted-harness/run-harness.cjs` (`CHK-I1-LIVE-BOARD-REGISTRY`) | `tests/team-board.test.cjs`, `tests/team-live-validate.test.cjs`, `tests/team-golden-property.test.cjs` (`board_cases`), `team/oracle/property-oracle.cjs` (`propTransitionLegality`) | `M01`, `M04`, `M14` |
| **I2** — Canonical scope isolation & fail-closed overlap | `team/contract/index.cjs` (`canonicalScopeEntry`, `scopeKey`, `scopeKeys`, `scopeOverlap`, `reservesScope`), `trusted-harness/run-harness.cjs` (`CHK-I2-SCOPE-ISOLATION`) | `tests/team-board.test.cjs`, `tests/team-dashboard.test.cjs`, `tests/team-golden-property.test.cjs` (`board_cases`, `dashboard_cases`), `team/oracle/property-oracle.cjs` | `M07`, `M08`, `M09`, `M10`, `M11` |
| **I3** — Strict RFC3339, lease liveness & anti-hijack lifecycle | `team/contract/index.cjs` (`parseRfc3339`, `parseNow`, `leaseExpired`, `prepareOperation`), `trusted-harness/run-harness.cjs` (`CHK-I3-LEASE-RFC3339`) | `tests/team-board.test.cjs`, `tests/team-dashboard.test.cjs` (TZ & lease tests), `tests/team-golden-property.test.cjs`, `team/oracle/property-oracle.cjs` | `M05`, `M06`, `M25`, `M26` |
| **I4** — Unified transition table, replay equivalence & atomic `prepare → validate → commit` | `team/contract/spec.cjs` (`TRANSITION_TABLE`), `team/contract/index.cjs` (`prepareOperation`, `validatePrepared`, `commitPrepared`, `executeOperation`, `replayCommands`, `replayTaskHistory`), `team/lib/board.cjs`, `trusted-harness/run-harness.cjs` (`CHK-I4-STATE-REPLAY-ATOMICITY`) | `tests/team-board.test.cjs`, `tests/team-golden-property.test.cjs` (`history_cases`), `team/oracle/property-oracle.cjs` (`propReplayEquivalence`, `propAtomicity`) | `M02`, `M03`, `M12`, `M13`, `M15`, `M16`, `M33`, `M34`, `M35`, `M36` |
| **I5** — Strict JSON & generated closed-contract enforcement (zero generic interpreter) | `team/contract/strict-json.cjs` (`parseJsonStrict`), `team/contract/compiled-validators.gen.cjs`, `team/codegen/generate.cjs`, `trusted-harness/run-harness.cjs` (`CHK-I5-STRICT-JSON`, `CHK-I5-CODEGEN-SYNC`) | `tests/team-contract-strict-json.test.cjs`, `tests/team-live-validate.test.cjs`, `tests/team-golden-property.test.cjs` (`json_cases`), `team/oracle/property-oracle.cjs` (`propStrictJson`) | `M17`, `M18`, `M19`, `M20`, `M21`, `M22`, `M23`, `M24`, `M27` |
| **I6** — Shared secret scanning & zero secret leakage | `team/contract/secret-scan.cjs` (`scanText`, `scanJsonValue`, `scanJsonStrict`), `team/contract/strict-json.cjs` (`ContractError`), `trusted-harness/run-harness.cjs` (`CHK-I6-SECRET-SCAN`, `CHK-I6-CANARY-NONLEAK`) | `tests/team-secret-scan.test.cjs`, `tests/team-dashboard.test.cjs`, `tests/team-golden-property.test.cjs`, `team/oracle/property-oracle.cjs` (`propSecretNonLeakage`) | `M28`, `M29`, `M30`, `M31`, `M32` |
| **I7** — Deterministic dashboard bundle & out-of-tree structured-event trusted harness | `team/codegen/build-dashboard.cjs`, `team/dashboard/client.cjs`, `team/lib/gate-policy.cjs`, `trusted-harness/run-harness.cjs`, `trusted-harness/verify-events.cjs` (`CHK-I7-POLICY-MANIFEST`, `CHK-I7-BUNDLE-DETERMINISM`, `CHK-I7-CANDIDATE-PROPERTY-ORACLE`, `CHK-I7-SUITE-TAP`) | `tests/team-dashboard.test.cjs`, `tests/team-dashboard-required.test.cjs`, `tests/team-gate.test.cjs`, `tests/team-p1-regressions.test.cjs`, `team/oracle/property-oracle.cjs` (`runPropertySuiteWithAdapter`) | `M37`, `M38`, `M39`, `M40` |

---

## 5. Round 10 P1 Hardening Guarantees (`P1-1`–`P1-5`)

| Fix ID | Invariant(s) | Guarantee | Enforcing Location(s) | Regression Test |
| :--- | :--- | :--- | :--- | :--- |
| **P1-1** | I7, I6, I5 | Property oracle executes strictly in the trusted parent process over plain, strict-JSON, schema-validated, `seq`+`nonce`-framed, size/depth-bounded data-only IPC. `trustedOraclePath` is never sent to or loaded by `candidate-worker.cjs`. Parent locks both `Module._load` and `Module.prototype.require` non-writable/non-configurable; candidate monkey-patching inside its own child process cannot intercept the oracle or forge a pass. | `team/oracle/property-oracle.cjs` (`runPropertySuiteWithAdapter`), `trusted-harness/run-harness.cjs`, `trusted-harness/candidate-worker.cjs` | `tests/team-p1-regressions.test.cjs` |
| **P1-2** | I1 | Every public/exported API that accepts, loads, validates, prepares, commits, persists, replays, or renders a board/team state enforces exactly one `team_lead` (0 leads rejected, ≥2 same-ID or distinct-ID leads rejected, fail-closed, zero partial mutation). | `team/contract/index.cjs` (`requireExactlyOneLead`), `team/contract/persist.cjs`, `team/lib/board.cjs`, `team/dashboard/client.cjs` (`renderBoard`) | `tests/team-p1-regressions.test.cjs` |
| **P1-3** | I4, I5 | Persisted board writes validate strictly before touching disk, serialize canonically (LF + sorted keys + explicit `revision`), write to a unique temp file in the same directory (`O_WRONLY \| O_CREAT \| O_EXCL`, `0o600`), `fsync` file & dir (where supported), reject symlink targets, rename atomically, and unlink temp files unconditionally on error. Loads reject symlinks, corruption, truncation, CRLF drift, and non-canonical bytes fail-closed. | `team/contract/persist.cjs` (`serializeBoardCanonical`, `persistBoardAtomic`, `loadPersistedBoard`) | `tests/team-p1-regressions.test.cjs` |
| **P1-4** | I4 | Every prepared transaction carries `baseRevision` and `nextRevision = noop ? baseRevision : baseRevision + 1`. `commitPrepared` verifies `currentRevision === prepared.baseRevision` and `!prepared.committed`, rejecting stale/replayed/double commits with `ContractError('STALE_BASE_REVISION', 'concurrency', 'board.revision')` and zero mutation. | `team/contract/spec.cjs` (`board.revision`), `team/contract/index.cjs` (`getBoardRevision`, `prepareOperation`, `validatePrepared`, `commitPrepared`) | `tests/team-p1-regressions.test.cjs` |
| **P1-5** | I7 | Mutation runner runs `node --check` / JSON / HTML `<script>` syntax checks and isolated module-load checks before tests, and rejects TAP load/syntax/harness crashes as `invalid` — never counted as `killed`. `results.json` reports `killed`, `survived`, and `invalid` separately and restores SHA-256 verified clean bytes. | `team/mutations/run-mutations.cjs` (`checkFileSyntax`, `checkModuleLoad`, `classifyTapOutcome`) | `tests/team-p1-regressions.test.cjs` |
