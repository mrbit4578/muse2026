# Team control Sprint 0-1

## Authoritative source
One board source decides task state. GitHub holds code, PRs and evidence.
Sample, stale, disconnected or wrong-source data locks write actions and is
never labelled Live.

## Identities
- muse.mrbit: team lead, confirms done, unblocks.
- muse.h: member.
- muse.sro: member.
Display names never grant rights; identity is bound server-side.

## Board ACK
Heartbeat only proves a session is alive. A Muse proves board visibility by
acknowledging the exact board revision and the task IDs it can see.
Alerts for unseen tasks clear only after that ACK, never on heartbeat alone.

## Sprint 0 gate
Discrepancy list between Lead screen, PR #6 board and PR #10 protocol;
root cause for Muse.Sro not seeing T-003/T-005 recorded before screen work.

## Sprint 1 gate
All three Muses ACK the same board revision; Muse.Sro ACK includes T-003
and T-005; trial claim on a test task succeeds with audit log entry.
