---
name: dsh-collab
description: Orchestrate scoped coding, research, and precheck tasks on local DeepSeek Harness (DSH) via the ai-collab-hub MCP server (`dsh_*` tools).
---

# DeepSeek Harness (DSH) Collaboration Workflow (`ai-collab-hub`)

Follow this workflow whenever delegating work to local **DSH (DeepSeek Harness)** via `dsh --profile acp`:

1. **Discover (or Register) Authorized Projects**
   - Call `project_list` to verify the target `projectId` and its `permissionMode` (`read_only`, `docs_write`, or `codex_work`).
   - If the target local directory is missing, call local-only `project_register` to validate, persist into `config/hub.json`, and hot-reload immediately.
2. **Choose Task Mode & Optional Model**
   - `precheck`: Read-only feasibility and risk audit (`DSH_PERMISSION_MODE=read-only`).
   - `readonly_research`: Fast repository scanning and structured extraction without modifying files.
   - `execute`: Scoped implementation, test writing, or bugfix (requires `permissionMode === "codex_work"`; shares the Hub's per-project write lock with Codex so Codex and DSH never edit the same repo concurrently).
   - Optional `model` override: pass friendly aliases such as `deepseek-flash` (default when logged in via DeepSeek Account) or `deepseek-v4-pro`, or a raw ACP model tuple.
3. **Submit Asynchronously & Wait with Zero LLM Tokens**
   - Call `dsh_submit` with a concise, self-contained prompt and optional `idempotencyKey`. You can also submit parallel read-only tasks across **both** `codex_submit` and `dsh_submit` in one turn for cross-review!
   - **Zero-Token Background Wait (REQUIRED in Antigravity)**: immediately after submitting, launch **one** background `run_command` (`WaitMsBeforeAsync: 5000`, `NotificationTimeoutSeconds: 615`) and **stop calling tools** to yield the turn at zero LLM token cost:
     ```powershell
     node "$env:USERPROFILE\.gemini\config\plugins\ai-collab-hub\skills\codex-collab\scripts\hub-wait-done.mjs" <taskId1> [taskId2...] --mode=all --timeout=600
     ```
   - **FORBIDDEN**: Do **not** loop MCP `dsh_wait` calls or pair `dsh_wait` with `schedule` timers inside Antigravity.
   - Inspect `contextUsage.pressure` before calling `dsh_followup` (`high` or `critical` -> start a fresh `dsh_submit` task instead).
4. **Handle L2 Approvals, Results & Native Takeover**
   - If `status === "WAITING_APPROVAL"`, notify the user with the pending tool/command and `monitorUrl` (`http://127.0.0.1:3789/ui`) so they can decide in the Desktop Web Console, then resume waiting via `hub-wait-done.mjs`.
   - Call `dsh_result` only when you need the full diff or un-truncated `finalMessage` beyond the `hub-wait-done.mjs` summary.
   - Always share `resumeCommand` (`dsh tui --resume <sessionId>`) and `monitorUrl` for paused or long-running tasks.
