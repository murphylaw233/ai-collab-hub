> [English](README.md) | **简体中文**

# AI Collab Hub

本地 AI 协作桥接器与多引擎工作台，将 **Antigravity**（桌面端与 Remote Control PWA）以及 **Gemini App**（网页端与手机端 Custom Connected Apps）接入本机的 **OpenAI Codex**（`codex app-server`）和 **DeepSeek Harness / DSH**（`dsh --profile acp`），提供共享 SQLite 任务与审计存储、受控项目文件沙箱、可视化角色分工调节、独立命令行前端启动器、实时监视台与本地 L2 安全审批。

> **平台说明（Windows 优先）：** 核心 Node.js 24+ 服务端基本跨平台，内置的开机自启/启停脚本（`scripts/*.ps1`、`start-workbench.bat`）、PowerShell UTF-8 默认配置、DeepSeek Harness 桌面版自动检测以及进程树清理（`taskkill.exe`）针对 **Windows** 构建。macOS 与 Linux 用户可直接运行前端控制服务（`npm run frontend`）或核心服务（`npm start` / `npm run start:dist`）。

## 核心特性

- **双引擎协同编排（OpenAI Codex + 可选 DeepSeek Harness / DSH）**
  - 在统一的 `TaskManager` 与 SQLite 存储下接入 **Codex**（`codex_*` 工具，基于 `codex app-server` WS/stdio），并支持按需启用 **DSH**（在配置中设 `dsh.enabled: true` 或环境变量 `DSH_ENABLED=true` 即可挂载 `dsh_*` 工具，基于 `dsh --profile acp` JSON-RPC stdio）。
  - DSH 支持双桶沙箱隔离（`read-only` 与 `workspace-write` 分离）、自动识别本机 DeepSeek Account 登录模型（支持 `deepseek-flash` / `deepseek-v4-pro` 等别名覆盖）、与 Codex 共用单项目写互斥锁，且支持 Codex 与 DSH 并行执行只读调研/交叉审查。
- **独立前端启动器与五视图一体化工作台（`127.0.0.1:3788/ui`）**
  - 支持直接通过命令行先启动零编译前提的纯 Node ESM 前端控制服务（`npm run frontend` / `npm run frontend:open`），再由前端界面**一键启动、重启、重编译重启或通过 Node IPC 优雅停止 Collab Hub（`127.0.0.1:3789`）**，并附带实时 Hub 日志及 `/api/*` + SSE 透明反向代理。
  - 零外部构建依赖的单文件工作台（`src/ui/index.html`）整合五大视图：
    - **工作台**：支持 Worker / 状态 / 项目三维筛选、内联新建任务派发面板、实时 SSE 事件时间线、统一 Diff 查看器与 L2 人工审批台。
    - **角色与分工**：可视化任务归属矩阵，预置 3 套核心分工模板（默认使用无项目路径限制的 *Antigravity 全权指挥 + Codex/DSH 具体编写测试*，另提供 *Antigravity 前端 + Codex 后端* 与 *Antigravity 前端与方案指挥 + Codex/DSH 后端编写测试*）及 `custom` 自定义分工。默认启用**「具体编写、测试只执行、返回，不提供推进方案」**规则，自动向 Worker 注入角色职责与禁改路径、通过本地 MCP（`collab_policy_get` 与 `project_list`）热透出给 Antigravity、原子持久化至已加入 `.gitignore` 的 `config/division-policy.json`，并同步更新本机插件目录下的 `AGENTS.md` 受控策略区块。
    - **模式切换**：实时切换 `codex_only`（仅 Codex）、`dsh_only`（仅 DSH）、`dual`（双引擎并行）与 `remote_hybrid`（远端混合），并支持远端 OAuth Token 一键吊销。
    - **一键启动**：控制 Collab Hub 主服务与 Codex / DSH 双引擎的启停重启，提供冷启动快捷命令复制（`npm run frontend`、`start-workbench.bat`）。
    - **npm 与环境**：**Hub 未启动时也可全离线使用**；自动检测 Node / `node_modules` / `dist` / Codex / DSH 状态，支持白名单一键运行 `install`、`setup:local`、`typecheck`、`build`、`test`、`probe:dsh` 并查看日志，同时支持在线注册与移除已授权项目。
- **双端口安全隔离（`127.0.0.1:3789` vs `127.0.0.1:3790`）**
  - **本地控制面（`3789`）**：监视与 L2 人工审批台（`/ui`）、回环限定的本地工作台 REST API（`/api/*`）、OAuth 紧急吊销接口（`POST /api/oauth/revoke-all`）与本地 MCP 端点（`/mcp/local`）。严禁暴露到公网。
  - **远程网关（`3790`）**：运行于 **Tailscale Funnel**（`https://<node>.<tailnet>.ts.net`）之后，提供 OAuth 2.1 + PKCE `S256`（`/.well-known/*`、`/oauth/*`、RFC 7591 DCR）与受认证的 Streamable HTTP MCP（`/mcp/remote`；远程端点默认不暴露 DSH 工具，除非显式配置 `remote.allowRemoteDsh: true` 或 `HUB_REMOTE_ALLOW_DSH=true`）。
- **Antigravity 插件与零 Token SSE 等待**
  - 内置 `plugin/ai-collab-hub/`（`AGENTS.md`、`collab-orchestrator`、`codex-collab`、`dsh-collab`）与 `scripts/hub-wait-done.mjs`（零依赖 SSE 等待脚本，支持 Codex 与 DSH 的单/多任务 `--mode=all|any`），让 Antigravity 挂起等待而零轮询 Token 消耗。
  - 支持仅限本地的动态项目注册/移除（`project_register` / `project_remove`）与实时分工查询（`collab_policy_get`，已从 `/mcp/remote` 隔离排除）。
- **本地 L2 人工审批、二次确认自动审批与软超时保护**
  - 敏感命令/文件/权限操作默认暂停在 `WAITING_APPROVAL`，由用户在本地 Web 控制台人工决定。
  - 提供**仅内存生效的可选自动审批**（默认关闭，Hub 重启自动恢复关闭，绝不暴露给 MCP）：**仅限本地发起的 `execute` 任务**（绝不自动放行远程 `gemini_app` 任务或 `precheck`/`readonly_research` 越权请求），开启前必须在本地监控台通过二次确认弹窗（`confirmed: true`），支持按 Worker 范围选择（全部 / 仅 DSH / 仅 Codex）与放行当前本地挂起项、顶栏一键关闭、全量 SQLite + 审计日志留痕，并内置 DSH `allow_once` 单次授权可逆性校验。
  - 暴露 `contextUsage.pressure`，Codex 接近硬超时（82%）时通过 `turn/steer` 提醒收尾，硬超时保留已缓冲的中间诊断输出。

## 前置条件

- **Node.js 24+**（依赖内置 `node:sqlite`）与 **Git**
- **OpenAI Codex CLI** 已完成登录（`codex login status`）
- *（可选，启用 DSH Worker 时需要）* 本机已安装 **DeepSeek Harness** 桌面版（Windows 自动检测），或在 `PATH` / `DSH_BIN` 中配置 `dsh` CLI
- *（可选，仅接入 Gemini App 远程控制时需要）* 已启用 MagicDNS、HTTPS Certificates 与 Funnel 的 **Tailscale**，以及支持 **Connected Apps → Add a custom app** 的个人 Google 账号（需年满 18 岁且开启 **Keep Activity**）。

## 快速开始

### 方式一：命令行先启动前端，再由前端一键启动 Collab（推荐）

```powershell
npm run frontend:open
```
该命令会立刻在 `http://127.0.0.1:3788/ui` 打开独立前端工作台（即使尚未执行 `npm install` 或 `npm run build` 也能正常打开）：
1. 在 **「npm 与环境」** 中一键完成依赖安装（`install`）、本地配置与插件初始化（`setup:local`）及编译构建（`build`）。
2. 选择协作模式并点击 **「一键启动 Collab」** 拉起并托管 `ai-collab-hub`（`127.0.0.1:3789`）。
3. 在 **「角色与分工」** 中切换预设模板或自定义矩阵，在 **「工作台」** 中派发任务、查看 SSE 实时流与进行审批。

### 方式二：命令行初始化并直接启动 Hub

1. **安装依赖**
   ```powershell
   npm install
   ```

2. **初始化本地配置与 Antigravity 插件**
   ```powershell
   npm run setup:local
   ```
   该脚本会生成包含随机 `localToken` 的 `config/hub.json`（若已存在则保留原配置），并将 `plugin/ai-collab-hub/`（含 `AGENTS.md`、`collab-orchestrator`、`codex-collab`、`dsh-collab` 与 `scripts/hub-wait-done.mjs`）安装到 `~/.gemini/config/plugins/ai-collab-hub/`。

   项目 `permissionMode` 权限说明：
   - `read_only`：允许 `precheck`、`readonly_research` 以及只读 `fs_*` 工具
   - `docs_write`：`read_only` 加上仅限 `docsSubdir` 目录下的文档写入（`fs_write_doc`）
   - `codex_work`：允许 Codex / DSH 在 `execute` 模式下修改代码与运行测试

3. **构建并启动**
   ```powershell
   npm run build
   npm start
   ```
   在 Windows 上也可直接双击根目录 `start-workbench.bat` 或运行 `npm run workbench`。
   - **独立前端控制工作台**：`http://127.0.0.1:3788/ui`（`npm run frontend`）
   - **Hub 直连监视与审批台**：`http://127.0.0.1:3789/ui`
   - **本地 Streamable HTTP MCP**：`http://127.0.0.1:3789/mcp/local`

## 接入任意 MCP 客户端（`/mcp/local`）

Antigravity 用户运行 `npm run setup:local` 即可完成自动配置。其他支持带 Bearer 请求头的 Streamable HTTP MCP 客户端（如 Claude Desktop、Cursor 等）可直接配置连接到 `/mcp/local`：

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

## 接入 Gemini App（远程 MCP + OAuth 2.1）

请参考以下中文指南与设计文档（其中架构与契约文档目前为英文）：
- [docs/zh-CN/gemini-app-setup.md](docs/zh-CN/gemini-app-setup.md) — Tailscale Funnel（仅暴露 `3790`）、`config/hub.json` `"remote"` 配置、OAuth 2.1 授权与 `/api/oauth/revoke-all` 紧急吊销。
- [docs/zh-CN/gemini-gem-prompt.md](docs/zh-CN/gemini-gem-prompt.md) — 推荐的 Gemini 专用 Gem 指令模板（严谨派单与研究/执行分工）。
- [DESIGN.md](DESIGN.md) — 技术架构与设计说明（英文）。

## 在 TUI 中接管任意会话

每个任务都会记录持久化的 `threadId`。在工作台或 MCP 返回中复制 `resumeCommand` 即可在终端接管：
```powershell
# Codex 任务
codex resume <threadId>

# DSH 任务
dsh tui --resume <sessionId>
```

## Windows 开机自启（任务计划程序）

无需保持 IDE 或终端窗口开启，直接在 Windows 登录时后台拉起 `ai-collab-hub`：
```powershell
powershell -ExecutionPolicy Bypass -File scripts/install-autostart.ps1
powershell -ExecutionPolicy Bypass -File scripts/hub-ctl.ps1 -Action start
```
其他控制命令：`stop`、`restart`、`status`、`logs`。如需卸载计划任务，运行 `scripts/uninstall-autostart.ps1`。

## 开发与验证

```powershell
npm run typecheck
npm run build
npm test
npm run probe:codex:ws
npm run probe:dsh
npm run test:dsh:live
npm run test:dsh:write
```

如需在本地重新生成 Codex app-server 协议 TypeScript 类型参考（位于 `.gitignore` 忽略目录 `docs/codex-protocol/` 下）：
```powershell
npx codex app-server generate-ts --out docs/codex-protocol/ts
```

## 开源协议

[MIT](LICENSE)
