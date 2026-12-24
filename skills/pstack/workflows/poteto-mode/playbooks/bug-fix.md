Apply the [Codex & DSH contract](../../../SKILL.md). Treat delegation as local passes by default. Git writes and external actions only when requested.

### Bug fix

**Reproduce, isolate, repair, verify.** Keep the investigation focused on the user-visible failure.

Be scientific. Every shipped line traces to runtime evidence. Belt-and-suspenders that "might help" is a hypothesis, not a fix. It does not ship. When evidence refutes a hypothesis, revert what it motivated. The smallest change the evidence justifies ships, nothing more.

1. Reproduce it yourself on the matching surface via the available test harness or UI driver, even when a debug or instrumentation protocol says to ask the user to reproduce. Ask the user only with a stated, specific reason the control surface cannot reach the target, and only after driving it as far as it goes. If it won't reproduce directly, synthesize the trigger, tighten conditions, or instrument until it fires.
2. Binary-search the cause. Form the candidate hypotheses, then rule them out until one survives. Seed them with a trace of the affected subsystem and the **why** skill for regression history. Each pass, take the split that cuts the most remaining problem space, get runtime evidence, eliminate. When program state is unclear, add instrumentation or logging and read it as the code runs. Don't guess. Drive a long or stubborn hunt with a bounded local repro loop. Confirm the surviving *mechanism* with runtime evidence before step 3's `architect` or an `interrogate` fan-out.
3. Plan the smallest root-cause fix. Use architect if it changes a boundary. Check the failing test on the old implementation before implementing the fix.
4. Verify on the same surface. The original repro now passes. "Inconclusive" or wrong-surface is not a pass. Flag it. Unit tests show branch behavior, not bug absence.
5. Keep the failure and fix independently reproducible. If commits are requested, keep unrelated edits separate.
   This is the canonical **sequence-verifiable-units** principle skill, the failing test first and the fix on top.
6. Only if the user requested a PR, use the Opening a PR playbook.

**Reply:** what was broken, root cause, fix, how you verified. Paste failing-then-passing repro output verbatim.
