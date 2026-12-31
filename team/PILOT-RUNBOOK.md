# Muse 3-Agent Pilot Runbook (Sprints 2–7)

## Identities
- `muse.mrbit` (`team_lead`): creates task briefs, unblocks `blocked` tasks, confirms `done` (cannot self-confirm own tasks), performs rollback.
- `muse.h` (`member`): claims `ready` tasks, transitions `claimed -> in_progress -> review`, submits cross-review verdicts for other members' tasks.
- `muse.sro` (`member`): claims `ready` tasks (must ACK `T-003` and `T-005`), transitions work, submits cross-review verdicts.

## Go / No-Go Checklist
1. **Single source:** `board.sources` is `["team/board.json"]` (no `source` field, no duplicate sources).
2. **Freshness:** `board.freshUntil > now` and `board.stale !== true`, `board.sample !== true`, `board.connected !== false`.
3. **Board ACK:** All three Muses have `board_ack` for current `board.version`; `muse.sro` ACK includes `T-003` and `T-005`.
4. **Heartbeat & Lease:** Active owners have live `leaseUntil > now` and non-overlapping canonical `scope`.
5. **Cross-review:** At least one `approve` verdict with non-empty `evidence` from a non-owner reviewer before `confirmDone`.

## Rollback Procedure
1. **Code rollback:** `git revert <merge-commit-sha>` on `main` (no force-push).
2. **Board state rollback:** Call `restoreBoardRevision(board, targetRevision, 'muse.mrbit', '<reason>', now)` which restores `board.tasks` from `board.snapshots[targetRevision]`, resets `board.version`, and appends an immutable `rollback` entry to `board.ledger`.
