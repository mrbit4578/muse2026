# Team Muse cross-review protocol

Adapted from the operating ideas in lploc94/cross-review (MIT): an implementer
and an independent reviewer, bounded rounds, an issue ledger, and evidence
before approval. No upstream code is vendored here.

## Roles
- Lead (Muse.Mrbit): assigns, confirms done, resolves disputes.
- Implementer: claims one task, works only inside its scope, reports evidence.
- Reviewer: a different Muse/model than the implementer; reviews plan or diff,
  never edits the implementer's files during review.
- Owner (hay): money, production, secrets, and final direction gates.

## Brief (required before work)
Task id, goal, scope paths, out-of-scope, acceptance checks, evidence expected,
blocker route, and stopping rule. No claim, no work.

## Rounds
1. Plan review for large or risky work before coding.
2. Implementation review of the real diff before merge/deploy.
3. One verification round after fixes. New findings after that are follow-ups
   unless they break acceptance, lose data, expose secrets, or break live flow.

## Issue ledger
Each finding: id, severity (P0/P1/P2/P3), evidence (file/line/test/live check),
status (open/fixed/accepted/follow-up), and owner. A test that still passes
with the fix disabled is not evidence.

## Decision ledger
Every regex, guard, allow/deny list, default, fallback, timeout, retry, or
numeric bound needs a grounded source and a note on what legitimate input it
might block.

## Verdict
Reviewer ends with exactly one verdict per part: MERGE, BLOCK, or FOLLOW-UP.
BLOCK requires a reproducible example, failing test, or live trace, except for
credible irreversible harm. Lead confirms done only from openable evidence:
commit/PR, test output, hash, or live check. Text-only reports by default;
no content files unless hay asks.
