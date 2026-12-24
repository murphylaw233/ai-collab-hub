Apply the [Codex & DSH contract](../../../SKILL.md). Treat delegation as local passes by default. Git writes and external actions only when requested.

### Autonomous run

**You own the exit condition. Define done, then drive to it without stopping.**

1. State the exit condition as a checkable predicate before the first iteration (tests green, repro fixed, all N PRs merged, pixel-diff zero).
2. Work in the current session on the requested goal. Use native scheduling only when explicitly requested and supported.
3. Each iteration makes the smallest change the evidence justifies, verifies it against the predicate, commits if it advanced, discards changes that didn't help. Belt-and-suspenders that "might help" gets reverted, not left to ride.
   Sequence the work via the **sequence-verifiable-units** principle skill, verifying each unit before the next instead of batching checks at the end.
4. Fix in-scope blockers and report unrelated discoveries without editing unrelated files.
5. Checkpoint every iteration via the **show-me-your-work** skill, a row for what changed and whether the predicate moved.
6. Stop when verified, cancelled, concretely blocked, or when the requested budget expires. Do not create an unattended loop.

**Reply:** the exit condition, iterations run, what landed, what was discarded, final predicate state.
