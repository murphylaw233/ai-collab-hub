Apply the [Codex & DSH contract](../../../SKILL.md). Treat delegation as local passes by default. Git writes and external actions only when requested.

### Feature

**Own the design, implementation and verification.**

1. Trace the affected subsystem.
2. `architect` for the shape.
3. Write the throughput checkpoint as four todo items. A dimension that genuinely does not apply (single file, no fan-out) keeps its item with `n/a: <reason>` rather than being dropped:
   - **Blocking first steps.** Gates run before fan-out.
   - **Independent workstreams.** Disjoint files, services, or layers parallelize. Shared writes serialize.
   - **Shared mutable state.** Default to splitting the target (the **separate-before-serializing-shared-state** principle skill). Serialize only for real invariants.
   - **Smallest safe decomposition.** If one worker is best, name why.
4. Implement the chosen shape in the smallest coherent scope. For competing designs, compare assumptions and alternatives using arena before selecting. Change related consumers together and verify each.
5. Verify on the matching surface. "Inconclusive" or wrong-surface is not a pass. Flag it.
6. Keep changes ordered by dependency. Do not rewrite user history.
   Use the **sequence-verifiable-units** principle skill, building and verifying each small unit before the next.
7. If the design is contested, `interrogate` before shipping.
8. Only if the user requested a PR, use the Opening a PR playbook.

Keep coupled changes together. Separate independently verifiable work when it helps.

**Reply:** what you built, what you chose and why, the throughput checkpoint, open decisions. Tables for design alternatives.
