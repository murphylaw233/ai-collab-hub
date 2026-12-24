[Codex & DSH execution rules](../../SKILL.md) apply. Use local passes by default. Read the relevant references only.

# Guard the Context Window

**Why:** Context overflow degrades reasoning quality, creates compression artifacts, and halts progress.

**Pattern:**
- **Size phases and cap scope.** Limit files per phase, set turn budgets, account for mechanism costs.
