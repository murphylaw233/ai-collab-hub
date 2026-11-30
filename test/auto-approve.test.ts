import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { DshAdapter } from '../src/dsh/dsh-adapter.js';
import { createHubServer } from '../src/index.js';
import { createSqliteTaskStore } from '../src/store/sqlite-store.js';
import type {
  CodexTransportInfo,
  HubConfig,
  ICodexRpcClient,
  IncomingServerRequest,
  InitializeResultSummary,
} from '../src/types.js';

function parseToolJson(result: unknown): Record<string, unknown> {
  const parsed = CallToolResultSchema.parse(result);
  assert.notEqual(parsed.isError, true, `Unexpected tool error: ${JSON.stringify(parsed)}`);
  const first = parsed.content[0];
  assert.equal(first?.type, 'text');
  return JSON.parse(first.text) as Record<string, unknown>;
}

class ApprovalMockCodexRpc implements ICodexRpcClient {
  private running = false;
  private threadSeq = 1;
  private turnSeq = 1;
  private reqSeq = 100;
  public readonly replies: Array<{ id: string | number; result: unknown }> = [];
  private readonly notifs = new Set<(method: string, params: unknown) => void>();
  private readonly reqs = new Set<(req: IncomingServerRequest) => void>();
  private readonly exits = new Set<(info: { code: number | null; signal: string | null }) => void>();
  private readonly waiters = new Map<string | number, { threadId: string; turnId: string }>();

  async start(): Promise<InitializeResultSummary> {
    this.running = true;
    return { userAgent: 'mock-codex', platformFamily: 'win32', platformOs: 'windows', raw: {} };
  }
  async stop(): Promise<void> {
    this.running = false;
  }
  isRunning(): boolean {
    return this.running;
  }
  getTransportInfo(): CodexTransportInfo {
    return { transport: 'stdio', wsUrl: null, wsTokenEnvVar: null, wsToken: null };
  }
  async request<T = unknown>(method: string, params?: unknown): Promise<T> {
    const p = (params ?? {}) as Record<string, unknown>;
    if (method === 'thread/start') {
      return { thread: { id: `codex_thr_${this.threadSeq++}` } } as T;
    }
    if (method === 'turn/start') {
      const threadId = String(p.threadId);
      const turnId = `codex_turn_${this.turnSeq++}`;
      const reqId = this.reqSeq++;
      this.waiters.set(reqId, { threadId, turnId });
      setTimeout(() => {
        for (const fn of this.reqs) {
          fn({
            id: reqId,
            method: 'item/commandExecution/requestApproval',
            params: { threadId, turnId, command: 'npm test', cwd: 'C:/demo', reason: 'Run tests' },
          });
        }
      }, 15);
      return { turn: { id: turnId } } as T;
    }
    return {} as T;
  }
  notify(): void {}
  respondToServerRequest(id: string | number, result: unknown): void {
    this.replies.push({ id, result });
    const ctx = this.waiters.get(id);
    if (!ctx) return;
    this.waiters.delete(id);
    const finalJson = JSON.stringify({
      verdict: 'completed',
      summary: 'Codex approved and completed',
      risks_or_disagreements: [],
      changed_files: [],
      verification_output: 'ok',
      next_suggested_action: null,
    });
    setTimeout(() => {
      for (const fn of this.notifs) {
        fn('item/agentMessage/delta', { threadId: ctx.threadId, turnId: ctx.turnId, itemId: 'm1', delta: finalJson });
        fn('turn/completed', { threadId: ctx.threadId, turn: { id: ctx.turnId, status: 'completed' } });
      }
    }, 10);
  }
  rejectServerRequest(): void {}
  onNotification(handler: (method: string, params: unknown) => void): () => void {
    this.notifs.add(handler);
    return () => this.notifs.delete(handler);
  }
  onServerRequest(handler: (req: IncomingServerRequest) => void): () => void {
    this.reqs.add(handler);
    return () => this.reqs.delete(handler);
  }
  onExit(handler: (info: { code: number | null; signal: string | null }) => void): () => void {
    this.exits.add(handler);
    return () => this.exits.delete(handler);
  }
}

class ApprovalMockDshAcp implements ICodexRpcClient {
  private running = false;
  private sessionSeq = 1;
  private reqSeq = 200;
  public readonly replies: Array<{ id: string | number; result: unknown }> = [];
  private readonly notifs = new Set<(method: string, params: unknown) => void>();
  private readonly reqs = new Set<(req: IncomingServerRequest) => void>();
  private readonly exits = new Set<(info: { code: number | null; signal: string | null }) => void>();
  private readonly waiters = new Map<string | number, (result: unknown) => void>();

  async start(): Promise<InitializeResultSummary> {
    this.running = true;
    return { userAgent: 'deepseek-harness-acp/0.0.1', platformFamily: 'win32', platformOs: 'win32', raw: {} };
  }
  async stop(): Promise<void> {
    this.running = false;
  }
  isRunning(): boolean {
    return this.running;
  }
  getTransportInfo(): CodexTransportInfo {
    return { transport: 'stdio', wsUrl: null, wsTokenEnvVar: null, wsToken: null };
  }
  async request<T = unknown>(method: string, params?: unknown): Promise<T> {
    const p = (params ?? {}) as Record<string, unknown>;
    if (method === 'session/new') {
      return { sessionId: `dsh_sess_${this.sessionSeq++}`, configOptions: [] } as T;
    }
    if (method === 'session/prompt') {
      const sessionId = String(p.sessionId);
      const promptItems = Array.isArray(p.prompt) ? (p.prompt as Array<{ text?: string }>) : [];
      const text = promptItems.map((i) => i.text ?? '').join('\n');
      const allowAlwaysOnly = text.includes('ALLOW_ALWAYS_ONLY');
      const reqId = this.reqSeq++;

      for (const fn of this.notifs) {
        fn('session/update', {
          sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: `tc_${reqId}`,
            title: 'pwsh',
            kind: 'other',
            status: 'in_progress',
            rawInput: { command: 'echo test', description: 'Run test command' },
          },
        });
      }

      const options = allowAlwaysOnly
        ? [
            { optionId: 'allow-always', name: 'Always allow', kind: 'allow_always' },
            { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
          ]
        : [
            { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
          ];

      const reply = await new Promise<unknown>((resolveReply) => {
        this.waiters.set(reqId, resolveReply);
        setTimeout(() => {
          for (const fn of this.reqs) {
            fn({
              id: reqId,
              method: 'session/request_permission',
              params: { sessionId, toolCall: { toolCallId: `tc_${reqId}` }, options },
            });
          }
        }, 15);
      });

      const outcome = (reply as { outcome?: { outcome?: string; optionId?: string } })?.outcome;
      if (outcome?.outcome !== 'selected' || !outcome.optionId?.startsWith('allow-')) {
        return { stopReason: 'cancelled' } as T;
      }

      const finalJson = JSON.stringify({
        verdict: 'completed',
        summary: 'DSH approved and completed',
        risks_or_disagreements: [],
        changed_files: [],
        verification_output: 'ok',
        next_suggested_action: null,
      });
      for (const fn of this.notifs) {
        fn('session/update', {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: `msg_${reqId}`,
            content: { type: 'text', text: finalJson },
          },
        });
      }
      return { stopReason: 'end_turn' } as T;
    }
    return {} as T;
  }
  notify(): void {}
  respondToServerRequest(id: string | number, result: unknown): void {
    this.replies.push({ id, result });
    const waiter = this.waiters.get(id);
    if (waiter) {
      this.waiters.delete(id);
      waiter(result);
    }
  }
  rejectServerRequest(): void {}
  onNotification(handler: (method: string, params: unknown) => void): () => void {
    this.notifs.add(handler);
    return () => this.notifs.delete(handler);
  }
  onServerRequest(handler: (req: IncomingServerRequest) => void): () => void {
    this.reqs.add(handler);
    return () => this.reqs.delete(handler);
  }
  onExit(handler: (info: { code: number | null; signal: string | null }) => void): () => void {
    this.exits.add(handler);
    return () => this.exits.delete(handler);
  }
}

test('Auto-approval requires secondary confirmation, respects scope & allow_once guard, supports 1-click disable, and stays off MCP', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-auto-approve-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'README.md'), '# Demo\n', 'utf8');

  const store = createSqliteTaskStore(':memory:');
  const codexRpc = new ApprovalMockCodexRpc();
  const dshAcp = new ApprovalMockDshAcp();
  const dshAdapter = new DshAdapter(
    { enabled: true, profile: 'acp', defaultSandbox: 'workspace-write' },
    () => dshAcp
  );

  const localToken = 'auto-approve-test-token-123456';
  const config: HubConfig = {
    host: '127.0.0.1',
    port: 0,
    localToken,
    localTokenGenerated: false,
    dbPath: ':memory:',
    projects: [
      { id: 'p1', name: 'Project 1', rootPath: dir, permissionMode: 'codex_work', docsSubdir: 'docs' },
      { id: 'p2', name: 'Project 2', rootPath: dir, permissionMode: 'codex_work', docsSubdir: 'docs' },
    ],
    codex: {
      transport: 'stdio',
      wsPort: 0,
      defaultApprovalPolicy: 'on-request',
      defaultSandbox: 'workspace-write',
      ephemeralThreads: false,
    },
    dsh: { enabled: true, profile: 'acp', defaultSandbox: 'workspace-write' },
    guardrails: {
      idempotencyCooldownMs: 0,
      maxTaskDurationMs: 30_000,
      maxFollowupTurns: 4,
      maxConsecutiveErrors: 3,
      maxCommandOutputBytes: 65_536,
      deltaFlushIntervalMs: 25,
    },
    remote: {
      enabled: false,
      host: '127.0.0.1',
      port: 3790,
      allowedRedirectUriPrefixes: [],
      accessTokenTtlSec: 3600,
      refreshTokenTtlSec: 86400,
      maxStateLength: 16384,
      allowRemoteDocsWrite: false,
    },
  };

  const hub = createHubServer({ config, store, rpcClient: codexRpc, dshAdapter });
  await hub.start();
  t.after(() => hub.stop());

  const uiHeaders = {
    'Content-Type': 'application/json',
    'X-Requested-With': 'ai-collab-hub-ui',
  };

  // 1. Default OFF state & UI HTML contains secondary confirmation controls
  const initialGet = (await (await fetch(`${hub.url}/api/auto-approve`)).json()) as {
    autoApprove: { enabled: boolean; scope: string };
  };
  assert.equal(initialGet.autoApprove.enabled, false);

  const uiHtml = await (await fetch(`${hub.url}/ui`)).text();
  for (const id of [
    'auto-approve-toggle',
    'auto-approve-dialog',
    'auto-approve-scope',
    'auto-approve-pending',
    'auto-approve-confirm-check',
    'auto-approve-confirm-btn',
  ]) {
    assert.ok(uiHtml.includes(id), `Expected UI HTML to include #${id}`);
  }

  // 2. Reject missing X-Requested-With (403) and missing confirmed: true (400)
  const noXrw = await fetch(`${hub.url}/api/auto-approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true, confirmed: true }),
  });
  assert.equal(noXrw.status, 403);

  const noConfirm = await fetch(`${hub.url}/api/auto-approve`, {
    method: 'POST',
    headers: uiHeaders,
    body: JSON.stringify({ enabled: true, scope: 'dsh' }),
  });
  assert.equal(noConfirm.status, 400);
  assert.equal(hub.taskManager.getAutoApproveState().enabled, false);

  // 3. Connect MCP client and verify NO auto-approve tool is exposed
  const client = new Client({ name: 'test-antigravity', version: '0.1.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(hub.mcpLocalUrl), {
      requestInit: { headers: { Authorization: `Bearer ${localToken}` } },
    })
  );
  t.after(() => client.close());

  const toolNames = (await client.listTools()).tools.map((tool) => tool.name);
  assert.equal(
    toolNames.some((n) => n.toLowerCase().includes('auto_approve') || n.toLowerCase().includes('approve')),
    false
  );

  // 4. Enable auto-approve for scope='dsh' with secondary confirmation
  const enableDshRes = await fetch(`${hub.url}/api/auto-approve`, {
    method: 'POST',
    headers: uiHeaders,
    body: JSON.stringify({ enabled: true, confirmed: true, scope: 'dsh', approvePending: false }),
  });
  assert.equal(enableDshRes.status, 200);

  // 4a. DSH request with allow_once -> auto-approved immediately without WAITING_APPROVAL
  const dshAutoSub = parseToolJson(
    await client.callTool({
      name: 'dsh_submit',
      arguments: { projectId: 'p1', mode: 'execute', prompt: 'run command with allow_once' },
    })
  );
  const dshAutoWait = parseToolJson(
    await client.callTool({
      name: 'dsh_wait',
      arguments: { taskId: dshAutoSub.taskId, timeoutMs: 5000 },
    })
  );
  assert.equal(dshAutoWait.status, 'COMPLETED');
  const dshDetail = hub.taskManager.getTaskDetail(String(dshAutoSub.taskId));
  assert.equal(dshDetail?.approvals[0]?.decidedBy, 'auto-approve');
  assert.equal(dshDetail?.approvals[0]?.decision, 'accept');
  assert.ok(store.listAuditLogs(50).some((log) => log.action === 'approval_auto_decided'));

  // 4b. DSH request with ONLY allow_always (no allow_once) -> MUST stay in WAITING_APPROVAL
  const dshAlwaysSub = parseToolJson(
    await client.callTool({
      name: 'dsh_submit',
      arguments: { projectId: 'p1', mode: 'execute', prompt: 'ALLOW_ALWAYS_ONLY command' },
    })
  );
  const dshAlwaysWait = parseToolJson(
    await client.callTool({
      name: 'dsh_wait',
      arguments: { taskId: dshAlwaysSub.taskId, timeoutMs: 5000 },
    })
  );
  assert.equal(dshAlwaysWait.status, 'WAITING_APPROVAL');
  const dshAlwaysEvents = hub.taskManager.getTaskEvents(String(dshAlwaysSub.taskId));
  assert.ok(dshAlwaysEvents.some((ev) => ev.type === 'warning'));
  await hub.taskManager.interruptTask(String(dshAlwaysSub.taskId), 'test', 'system');

  // 4c. Codex request while scope='dsh' -> MUST stay in WAITING_APPROVAL
  const codexSub = parseToolJson(
    await client.callTool({
      name: 'codex_submit',
      arguments: { projectId: 'p2', mode: 'execute', prompt: 'run codex command' },
    })
  );
  const codexWait = parseToolJson(
    await client.callTool({
      name: 'codex_wait',
      arguments: { taskId: codexSub.taskId, timeoutMs: 5000 },
    })
  );
  assert.equal(codexWait.status, 'WAITING_APPROVAL');

  // 5. Switch to scope='all' with approvePending=true -> releases waiting Codex task immediately
  const enableAllRes = (await (
    await fetch(`${hub.url}/api/auto-approve`, {
      method: 'POST',
      headers: uiHeaders,
      body: JSON.stringify({ enabled: true, confirmed: true, scope: 'all', approvePending: true }),
    })
  ).json()) as { ok: boolean; approvedPendingCount: number };
  assert.equal(enableAllRes.ok, true);
  assert.equal(enableAllRes.approvedPendingCount, 1);

  const codexDone = parseToolJson(
    await client.callTool({
      name: 'codex_wait',
      arguments: { taskId: codexSub.taskId, timeoutMs: 5000 },
    })
  );
  assert.equal(codexDone.status, 'COMPLETED');

  // 5b. Remote gemini_app task MUST NOT be auto-approved even when scope='all' is enabled
  const remoteTask = hub.taskManager.submitTask({
    worker: 'dsh',
    origin: 'gemini_app',
    projectId: 'p1',
    mode: 'execute',
    prompt: 'remote dsh command',
  });
  const remoteWait = await hub.taskManager.waitTask(remoteTask.task.id, 5000);
  assert.equal(remoteWait.task.status, 'WAITING_APPROVAL');
  assert.ok(hub.taskManager.getTaskEvents(remoteTask.task.id).some((ev) => ev.type === 'warning'));
  await hub.taskManager.interruptTask(remoteTask.task.id, 'test', 'system');

  // 5c. Local non-execute (precheck) task MUST NOT be auto-approved (live or via approvePending)
  const precheckTask = hub.taskManager.submitTask({
    worker: 'codex',
    origin: 'antigravity',
    projectId: 'p2',
    mode: 'precheck',
    prompt: 'precheck trying command',
  });
  const precheckWait = await hub.taskManager.waitTask(precheckTask.task.id, 5000);
  assert.equal(precheckWait.task.status, 'WAITING_APPROVAL');
  assert.ok(hub.taskManager.getTaskEvents(precheckTask.task.id).some((ev) => ev.type === 'warning'));
  const pendingReEnable = (await (
    await fetch(`${hub.url}/api/auto-approve`, {
      method: 'POST',
      headers: uiHeaders,
      body: JSON.stringify({ enabled: true, confirmed: true, scope: 'all', approvePending: true }),
    })
  ).json()) as { ok: boolean; approvedPendingCount: number };
  assert.equal(pendingReEnable.ok, true);
  assert.equal(pendingReEnable.approvedPendingCount, 0);
  assert.equal(hub.taskManager.getTaskDetail(precheckTask.task.id)?.task.status, 'WAITING_APPROVAL');
  await hub.taskManager.interruptTask(precheckTask.task.id, 'test', 'system');

  // 5d. Non-loopback Host header is rejected with 403 on /api/auto-approve and /api/approvals/*/decide
  const port = Number(new URL(hub.url).port);
  for (const [reqMethod, reqPath, payload] of [
    ['GET', '/api/auto-approve', undefined],
    ['POST', '/api/auto-approve', JSON.stringify({ enabled: false })],
    ['POST', '/api/approvals/fake/decide', JSON.stringify({ decision: 'accept' })],
  ] as const) {
    const statusCode = await new Promise<number | undefined>((resolveStatus, rejectStatus) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port,
          method: reqMethod,
          path: reqPath,
          headers: {
            Host: `evil.example:${port}`,
            ...(payload ? { 'Content-Type': 'application/json', 'X-Requested-With': 'ai-collab-hub-ui' } : {}),
          },
        },
        (res) => {
          res.resume();
          resolveStatus(res.statusCode);
        }
      );
      req.on('error', rejectStatus);
      req.end(payload);
    });
    assert.equal(statusCode, 403, `Expected 403 for non-loopback Host on ${reqMethod} ${reqPath}`);
  }

  // 6. 1-click disable (no confirmed needed) restores manual WAITING_APPROVAL gating
  const disableRes = await fetch(`${hub.url}/api/auto-approve`, {
    method: 'POST',
    headers: uiHeaders,
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(disableRes.status, 200);
  assert.equal(hub.taskManager.getAutoApproveState().enabled, false);

  const postDisableSub = parseToolJson(
    await client.callTool({
      name: 'dsh_submit',
      arguments: { projectId: 'p1', mode: 'execute', prompt: 'post-disable check' },
    })
  );
  const postDisableWait = parseToolJson(
    await client.callTool({
      name: 'dsh_wait',
      arguments: { taskId: postDisableSub.taskId, timeoutMs: 5000 },
    })
  );
  assert.equal(postDisableWait.status, 'WAITING_APPROVAL');
  await hub.taskManager.interruptTask(String(postDisableSub.taskId), 'test', 'system');
});
