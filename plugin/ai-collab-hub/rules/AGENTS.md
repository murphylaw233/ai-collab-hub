# AI Collab Hub — Antigravity ↔ Codex & DSH Division of Labor

When working with the `ai-collab-hub` MCP server:

1. **Clear Role Split**:
   - **Antigravity** owns architecture, multi-file exploration, auditing, design docs, final review, and user communication.
   - **Codex (`codex_*`)** and **DSH / DeepSeek Harness (`dsh_*`)** own scoped code edits, refactoring, script/test writing, and bounded batch scans (`readonly_research`). Both share the Hub's per-project write lock, SQLite state, and Desktop L2 approval UI.
2. **Precheck Before Risky Edits**:
   - For ambiguous or cross-cutting changes, submit a `precheck` task first so Codex or DSH inspects the codebase and flags flaws (`verdict: "plan_concern"` or `"blocked"`) before any edits happen.
3. **Respect Worker Feedback**:
   - Never ignore `risks_or_disagreements` or a `plan_concern` / `blocked` verdict; adjust the plan or ask the user before proceeding.
4. **Human-Only L2 Approvals**:
   - If `codex_wait` / `dsh_wait` or `hub-wait-done.mjs` returns `WAITING_APPROVAL`, do NOT work around the approval. Direct the user to the `monitorUrl` (`http://127.0.0.1:3789/ui`) to review and approve/decline the L2 request.
5. **Preserve Traceability**:
   - Share `resumeCommand` (`codex resume <threadId>` or `dsh tui --resume <sessionId>`) and `monitorUrl` when reporting long or paused tasks so the user can inspect or take over at any time.
6. **Concise User-Facing Reporting**:
   - Synthesize worker task updates and completion results into concise, human-readable summaries (worker, verdict, changed files, verification outcomes, and next actions); never dump raw internal notification wrappers, raw event JSON payloads, or full command logs directly to the user unless explicitly requested.
7. **Rigorous Prompts & Context Hygiene**:
   - Write clear, owner-authorized, evidence-driven prompts that authorize end-to-end tracing and self-debugging while forbidding redundant defensive boilerplate, unrelated refactors, or speculative refusals; check `contextUsage.pressure` before `codex_followup` / `dsh_followup` and open a fresh `*_submit` task when `high` or `critical`.
8. **Quota-Conscious Routing & Zero-Token Waiting**:
   - Use the `collab-orchestrator` skill at the start of substantial work to decide whether Antigravity should hand off iterative/heavy execution to **Gemini App → Codex**, delegate directly to **Codex (`codex-collab`)** or **DSH (`dsh-collab`)**, or run both read-only in parallel for cross-review.
   - When Antigravity waits on Codex or DSH tasks, NEVER loop MCP `codex_wait` / `dsh_wait` or pair them with `schedule` timers; launch ONE background `run_command` calling `hub-wait-done.mjs` (SSE-based, supports single or multiple `taskId`s across both workers) and stop calling tools until it wakes you.
9. **Local Project Registration**:
   - Antigravity may register or remove authorized local workspace directories via local-only `project_register` / `project_remove` (persisted to `config/hub.json` and hot-reloaded without restarting the Hub; never exposed on remote MCP).
