> **English** | [简体中文](README.zh-CN.md)

# AI Collab Hub

Local collaboration bridge and workbench that connects **Antigravity** (Desktop & Remote Control PWA) and **Gemini App** (Web & Mobile via Custom Connected Apps) to **OpenAI Codex** (`codex app-server`) and **DeepSeek Harness / DSH** (`dsh --profile acp`), with shared SQLite state, guarded project file access, dynamic division-of-labor routing, standalone frontend launcher, real-time monitoring, and human-only L2 approvals.

> **Platform note (Windows-first):** The core Node.js 24+ server is largely cross-platform, while the bundled autostart/control scripts (`scripts/*.ps1`, `start-workbench.bat`), PowerShell UTF-8 defaults, DeepSeek Harness desktop auto-detection, and process-tree cleanup (`taskkill.exe`) are built for **Windows**. macOS and Linux users can run the frontend launcher (`npm run frontend`) or core Hub (`npm start` / `npm run start:dist`) directly.

## Key Features

- **Dual-Worker Orchestration (OpenAI Codex + Optional DeepSeek Harness / DSH)**
  - Connects **Codex** (`codex_*` tools over `codex app-server` WS/stdio) and optionally **DSH** (`dsh_*` tools over `dsh --profile acp` JSON-RPC stdio when `dsh.enabled: true` or `DSH_ENABLED=true`) under a unified `TaskManager` and SQLite store.
  - Enforces dual-bucket sandbox isolation for DSH (`read-only` vs `workspace-write`), automatic DeepSeek Account model resolution (plus aliases like `deepseek-flash` / `deepseek-v4-pro`), shared per-project write lock across Codex and DSH, and non-deduplicated parallel cross-worker read-only scans.
- **Standalone Frontend Launcher & Multi-View Workbench (`127.0.0.1:3788/ui`)**
  - Start the lightweight pure-ESM frontend server directly from the CLI (`npm run frontend` / `npm run frontend:open`, zero build prerequisite) and one-click start, restart, rebuild-restart, or gracefully stop Collab Hub (`127.0.0.1:3789`, via Node IPC shutdown on Windows) with live Hub logs and transparent `/api/*` + SSE proxying.
  - Five integrated views in a single zero-dependency HTML workbench (`src/ui/index.html`):
    - **Workbench (`工作台`)**: Worker/Status/Project filtering, inline task dispatch composer, live SSE event timeline, unified diff viewer, and L2 approval console.
    - **Division of Labor (`角色与分工`)**: Visual role matrix and 3 built-in presets (defaults to *Antigravity Full Commander + Codex/DSH Coding/Testing* with no repo-specific forbidden paths; also includes *Antigravity Frontend + Codex Backend* and *Antigravity Frontend & Plan Commander + Codex/DSH Backend Coding/Testing*) plus `custom` mode. Defaults to the **execution-only output rule** (coding/testing workers execute and return factual results/evidence without proposing unsolicited next-step plans), injects role/path constraints into worker prompts, exposes live policy on local MCP (`collab_policy_get` & `project_list`), persists atomically to `config/division-policy.json` (gitignored), and syncs the managed block in `~/.gemini/config/plugins/ai-collab-hub/rules/AGENTS.md`.
    - **Collaboration Mode (`模式切换`)**: Live switching among `codex_only`, `dsh_only`, `dual`, and `remote_hybrid`, plus Remote Gateway OAuth kill-switch.
    - **One-Click Launch (`一键启动`)**: Manage Collab Hub lifecycle, start/restart/stop Codex & DSH workers individually or in one click, and copy cold-start commands (`npm run frontend`, `start-workbench.bat`).
    - **npm & Environment (`npm 与环境`)**: Works offline even while Collab Hub is stopped; checks Node/`node_modules`/`dist`/Codex/DSH status, runs allowlisted npm actions (`install`, `setup:local`, `typecheck`, `build`, `test`, `probe:dsh`), and registers/removes local projects with hot-reload.
- **Dual-Port Isolation (`127.0.0.1:3789` vs `127.0.0.1:3790`)**
  - **Local Control Plane (`3789`)**: Monitor & L2 Approval UI (`/ui`), loopback-fenced Workbench REST API (`/api/*`), OAuth emergency kill-switch (`POST /api/oauth/revoke-all`), and local MCP endpoint (`/mcp/local`). Never exposed publicly.
  - **Remote Gateway (`3790`)**: Designed to sit behind **Tailscale Funnel** (`https://<node>.<tailnet>.ts.net`), serving OAuth 2.1 + PKCE `S256` endpoints (`/.well-known/*`, `/oauth/*`, RFC 7591 DCR) and authenticated Streamable HTTP MCP (`/mcp/remote`; DSH tools on `/mcp/remote` remain disabled by default unless `remote.allowRemoteDsh: true` or `HUB_REMOTE_ALLOW_DSH=true`).
- **Antigravity Plugin & Zero-Token SSE Waiter**
  - Includes `plugin/ai-collab-hub/` (`AGENTS.md`, `collab-orchestrator`, `codex-collab`, `dsh-collab`) and `scripts/hub-wait-done.mjs` (zero-dependency SSE watcher supporting single/multi-task `--mode=all|any` across Codex and DSH) so Antigravity yields the turn without polling-loop token burn.
  - Supports local-only dynamic `project_register` / `project_remove` and `collab_policy_get` (excluded from `/mcp/remote`).
- **Human-Only L2 Approvals, Opt-In Auto-Approval & Soft-Timeout Protection**
  - Sensitive command/file/permission approvals pause in `WAITING_APPROVAL` and can only be decided in the local Web Console.
  - Optional memory-only **Auto-Approval** (OFF by default, resets on Hub restart, never exposed on MCP): restricted exclusively to local `execute` tasks (never auto-approves remote `gemini_app` tasks or `precheck`/`readonly_research` escalations), requires an explicit secondary confirmation modal in the Desktop UI (`confirmed: true`), supports worker scope (`all` / `dsh` / `codex`) and optional release of pending local execute approvals, 1-click disable, full SQLite + audit trail, and a DSH `allow_once`-only reversibility guard.
  - Exposes `contextUsage.pressure`, sends an 82%-elapsed `turn/steer` wrap-up nudge on Codex before hard timeout, and preserves partial buffered diagnostics if a run hits the hard deadline.

## Prerequisites

- **Node.js 24+** (uses built-in `node:sqlite`) and **Git**
- **OpenAI Codex CLI** logged in (`codex login status`)
- *(Optional, for DSH worker)* **DeepSeek Harness** Desktop installed (auto-detected on Windows) or `dsh` CLI in `PATH` / `DSH_BIN`
- *(Optional, for Gemini App remote access)* **Tailscale** with MagicDNS + HTTPS Certificates + Funnel enabled, and a personal Google account (`18+`, **Keep Activity** enabled) with **Connected Apps → Add a custom app** available.

## Quick Start

### Option A — Launch Frontend First, Then One-Click Start Collab (Recommended)

```powershell
npm run frontend:open
```
This opens the standalone Workbench frontend at `http://127.0.0.1:3788/ui` immediately (even before `npm install` or `npm run build`). From the browser UI you can:
1. Open **npm & Environment (`npm 与环境`)** to run `npm install`, `setup:local`, and `build` offline.
2. Choose a collaboration mode and click **One-Click Start Collab (`一键启动 Collab`)** to boot and manage `ai-collab-hub` (`127.0.0.1:3789`).
3. Configure agent roles in **Division of Labor (`角色与分工`)**, dispatch tasks in **Workbench (`工作台`)**, or toggle auto-approval with secondary confirmation.

### Option B — CLI Setup & Direct Hub Start

1. **Install dependencies**
   ```powershell
   npm install
   ```

2. **Bootstrap local config and Antigravity plugin**
   ```powershell
   npm run setup:local
   ```
   Creates `config/hub.json` (preserving existing config) and installs `plugin/ai-collab-hub/` (`AGENTS.md`, `collab-orchestrator`, `codex-collab`, `dsh-collab`, and `scripts/hub-wait-done.mjs`) into `~/.gemini/config/plugins/ai-collab-hub/`.

   Registered project `permissionMode` options:
   - `read_only`: allows `precheck` and `readonly_research` plus read-only `fs_*` tools
   - `docs_write`: `read_only` plus guarded writes under `docsSubdir` (`fs_write_doc`)
   - `codex_work`: allows `execute` mode edits and tests via Codex / DSH

3. **Build and start**
   ```powershell
   npm run build
   npm start
   ```
   Or double-click `start-workbench.bat` / run `npm run workbench` on Windows.
   - **Frontend Launcher UI**: `http://127.0.0.1:3788/ui` (via `npm run frontend`)
   - **Direct Hub Monitor & Approval UI**: `http://127.0.0.1:3789/ui`
   - **Local Streamable HTTP MCP**: `http://127.0.0.1:3789/mcp/local`

## Connect Any MCP Client (`/mcp/local`)

Antigravity users are configured automatically by `npm run setup:local`. Other MCP clients that support Streamable HTTP with Bearer headers (e.g., Claude Desktop, Cursor) can connect directly to `/mcp/local`:

```json
{
  "mcpServers": {
    "ai-collab-hub": {
      "url": "http://127.0.0.1:3789/mcp/local",
      "headers": {
        "Authorization": "Bearer YOUR_HUB_LOCAL_TOKEN"
      }
    }
  }
}
```

## Connect Gemini App (Remote MCP + OAuth 2.1)

See the step-by-step guides:
- [docs/gemini-app-setup.md](docs/gemini-app-setup.md) — Tailscale Funnel (`3790` only), `config/hub.json` `"remote"` settings, OAuth 2.1 authorization, and `/api/oauth/revoke-all` emergency revocation.
- [docs/gemini-gem-prompt.md](docs/gemini-gem-prompt.md) — Recommended Gemini Gem instructions for delegating research/execution to local workers.
- [DESIGN.md](DESIGN.md) — Architecture and design notes.

## Take Over Any Session in TUI

Every task records its persistent `threadId`. Copy `resumeCommand` from the Workbench UI or MCP result:
```powershell
# Codex task
codex resume <threadId>

# DSH task
dsh tui --resume <sessionId>
```

## Windows Autostart (Task Scheduler)

Run `ai-collab-hub` in the background on Windows login without keeping an IDE or terminal open:
```powershell
powershell -ExecutionPolicy Bypass -File scripts/install-autostart.ps1
powershell -ExecutionPolicy Bypass -File scripts/hub-ctl.ps1 -Action start
```
Other control commands: `stop`, `restart`, `status`, `logs`. Remove the scheduled task with `scripts/uninstall-autostart.ps1`.

## Development & Verification

```powershell
npm run typecheck
npm run build
npm test
npm run probe:codex:ws
npm run probe:dsh
npm run test:dsh:live
npm run test:dsh:write
```

To regenerate local Codex app-server protocol TypeScript bindings for reference (gitignored under `docs/codex-protocol/`):
```powershell
npx codex app-server generate-ts --out docs/codex-protocol/ts
```

## License

[MIT](LICENSE)
