import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { DshAdapter, resolveDshModelSelection } from '../src/dsh/dsh-adapter.js';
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

const SAMPLE_CONFIG_OPTIONS = [
  {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: '["deepseek-official","deepseek-v4-flash"]',
    options: [
      {
        group: 'deepseek-official',
        name: 'DeepSeek',
        options: [
          { value: '["deepseek-official","deepseek-v4-flash"]', name: 'deepseek-v4-flash' },
        ],
      },
      {
        group: 'deepseek-account',
        name: 'DeepSeek Account',
        options: [
          { value: '["deepseek-account","deepseek-flash"]', name: 'DeepSeek-V4.1-Flash' },
          { value: '["deepseek-account","deepseek-v4-pro"]', name: 'DeepSeek-V4-Pro' },
        ],
      },
    ],
  },
];

class MockCodexRpcClient implements ICodexRpcClient {
  private running = false;
  private threadSeq = 1;
  private turnSeq = 1;
  private readonly notifs = new Set<(method: string, params: unknown) => void>();
  private readonly reqs = new Set<(req: IncomingServerRequest) => void>();
  private readonly exits = new Set<(info: { code: number | null; signal: string | null }) => void>();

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
    if (method === 'thread/resume') {
      return {} as T;
    }
    if (method === 'turn/start') {
      const threadId = String(p.threadId);
      const turnId = `codex_turn_${this.turnSeq++}`;
      setTimeout(() => {
        const finalJson = JSON.stringify({
          verdict: 'completed',
          summary: 'Codex completed',
          risks_or_disagreements: [],
          changed_files: [],
          verification_output: 'ok',
          next_suggested_action: null,
        });
        for (const fn of this.notifs) {
          fn('item/agentMessage/delta', { threadId, turnId, itemId: 'msg1', delta: finalJson });
          fn('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } });
        }
      }, 15);
      return { turn: { id: turnId } } as T;
    }
    return {} as T;
  }
  notify(): void {}
  respondToServerRequest(): void {}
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

class MockDshAcpClient implements ICodexRpcClient {
  public readonly setConfigCalls: Array<Record<string, unknown>> = [];
  public readonly approvalReplies: Array<{ id: string | number; result: unknown }> = [];
  private running = false;
  private sessionSeq = 1;
  private readonly notifs = new Set<(method: string, params: unknown) => void>();
  private readonly reqs = new Set<(req: IncomingServerRequest) => void>();
  private readonly exits = new Set<(info: { code: number | null; signal: string | null }) => void>();
  private readonly approvalWaiters = new Map<string | number, (result: unknown) => void>();

  constructor(public readonly permissionMode: string) {}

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

  private emitNotif(method: string, params: unknown): void {
    for (const fn of this.notifs) fn(method, params);
  }

  private emitServerReq(req: IncomingServerRequest): void {
    for (const fn of this.reqs) fn(req);
  }

  async request<T = unknown>(method: string, params?: unknown): Promise<T> {
    const p = (params ?? {}) as Record<string, unknown>;
    if (method === 'session/new') {
      return {
        sessionId: `dsh_sess_${this.permissionMode}_${this.sessionSeq++}`,
        configOptions: SAMPLE_CONFIG_OPTIONS,
      } as T;
    }
    if (method === 'session/resume') {
      return { configOptions: SAMPLE_CONFIG_OPTIONS } as T;
    }
    if (method === 'session/set_config_option') {
      this.setConfigCalls.push(p);
      return { configOptions: SAMPLE_CONFIG_OPTIONS } as T;
    }
    if (method === 'session/prompt') {
      const sessionId = String(p.sessionId);
      const promptItems = Array.isArray(p.prompt) ? (p.prompt as Array<{ text?: string }>) : [];
      const text = promptItems.map((i) => i.text ?? '').join('\n');

      // Emit thought + interim message (different messageId) + tool call + usage
      this.emitNotif('session/update', {
        sessionId,
        update: {
          sessionUpdate: 'agent_thought_chunk',
          messageId: 'm-interim',
          content: { type: 'text', text: 'Inspecting project files...' },
        },
      });
      this.emitNotif('session/update', {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'm-interim',
          content: { type: 'text', text: 'Let me inspect the repository first.' },
        },
      });
      this.emitNotif('session/update', {
        sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc_1',
          title: 'pwsh',
          kind: 'other',
          status: 'in_progress',
          rawInput: { command: 'npm test', description: 'Run test suite' },
        },
      });

      if (text.includes('REQUIRE_APPROVAL')) {
        const decision = await new Promise<unknown>((resolveDecision) => {
          this.approvalWaiters.set(99, resolveDecision);
          setTimeout(() => {
            this.emitServerReq({
              id: 99,
              method: 'session/request_permission',
              params: {
                sessionId,
                toolCall: { toolCallId: 'tc_1' },
                options: [
                  { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
                  { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
                ],
              },
            });
          }, 20);
        });
        const rec = decision as { outcome?: { outcome?: string; optionId?: string } };
        if (rec?.outcome?.optionId !== 'allow-once') {
          return { stopReason: 'cancelled' } as T;
        }
      }

      this.emitNotif('session/update', {
        sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc_1',
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: 'All tests passed' } }],
        },
      });
      this.emitNotif('session/update', {
        sessionId,
        update: {
          sessionUpdate: 'usage_update',
          used: 120_000,
          size: 1_000_000,
        },
      });

      const finalJson = JSON.stringify({
        verdict: 'completed',
        summary: `DSH (${this.permissionMode}) verified project`,
        risks_or_disagreements: [],
        changed_files: text.includes('REQUIRE_APPROVAL') ? ['src/demo.ts'] : [],
        verification_output: 'All tests passed',
        next_suggested_action: null,
      });

      this.emitNotif('session/update', {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'm-final',
          content: { type: 'text', text: finalJson },
        },
      });

      return { stopReason: 'end_turn' } as T;
    }
    return {} as T;
  }

  notify(): void {}

  respondToServerRequest(id: string | number, result: unknown): void {
    this.approvalReplies.push({ id, result });
    const waiter = this.approvalWaiters.get(id);
    if (waiter) {
      this.approvalWaiters.delete(id);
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

test('resolveDshModelSelection picks deepseek-account default and resolves friendly aliases', () => {
  assert.equal(
    resolveDshModelSelection(SAMPLE_CONFIG_OPTIONS, undefined, false),
    '["deepseek-account","deepseek-flash"]'
  );
  assert.equal(resolveDshModelSelection(SAMPLE_CONFIG_OPTIONS, undefined, true), null);
  assert.equal(
    resolveDshModelSelection(SAMPLE_CONFIG_OPTIONS, 'deepseek-v4-pro', false),
    '["deepseek-account","deepseek-v4-pro"]'
  );
  assert.equal(
    resolveDshModelSelection(SAMPLE_CONFIG_OPTIONS, 'DeepSeek-V4.1-Flash', false),
    '["deepseek-account","deepseek-flash"]'
  );
  assert.equal(
    resolveDshModelSelection(SAMPLE_CONFIG_OPTIONS, 'deepseek-official/deepseek-v4-flash', false),
    '["deepseek-official","deepseek-v4-flash"]'
  );
});

test('SqliteTaskStore migrates legacy tasks table without worker column', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-dsh-migrate-'));
  const dbPath = join(dir, 'legacy.sqlite');
  try {
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE tasks (
        id TEXT NOT NULL PRIMARY KEY,
        idempotency_key TEXT,
        origin TEXT NOT NULL,
        project_id TEXT NOT NULL,
        mode TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'QUEUED',
        prompt TEXT NOT NULL,
        prompt_hash TEXT NOT NULL,
        thread_id TEXT,
        active_turn_id TEXT,
        turn_count INTEGER NOT NULL DEFAULT 0,
        consecutive_errors INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        structured_report TEXT,
        final_message TEXT,
        latest_diff TEXT,
        token_usage_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        completed_at INTEGER
      );
      INSERT INTO tasks (id, origin, project_id, mode, prompt, prompt_hash, created_at, updated_at)
      VALUES ('legacy_1', 'antigravity', 'proj1', 'precheck', 'hello', 'abc', 1000, 1000);
    `);
    legacyDb.close();

    const store = createSqliteTaskStore(dbPath);
    try {
      const legacyTask = store.getTask('legacy_1');
      assert.ok(legacyTask);
      assert.equal(legacyTask.worker, 'codex');

      const dshTask = store.createTask({
        id: 'dsh_1',
        worker: 'dsh',
        origin: 'antigravity',
        projectId: 'proj1',
        mode: 'readonly_research',
        prompt: 'scan',
        promptHash: 'def',
      });
      assert.equal(dshTask.worker, 'dsh');
      assert.equal(store.listTasks({ worker: 'dsh' }).length, 1);
      assert.equal(store.listTasks({ worker: 'codex' }).length, 1);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Dual-worker Hub supports dsh_* MCP tools, L2 approval, shared write lock, and cross-worker parallel reads', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-dsh-int-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'README.md'), '# Demo\n', 'utf8');

  const dshClients: MockDshAcpClient[] = [];
  const dshAdapter = new DshAdapter(
    {
      enabled: true,
      profile: 'acp',
      defaultModel: 'deepseek-flash',
      defaultSandbox: 'workspace-write',
    },
    (opts) => {
      const client = new MockDshAcpClient(opts.permissionMode);
      dshClients.push(client);
      return client;
    }
  );

  const localToken = 'test-dsh-hub-local-token-123456';
  const config: HubConfig = {
    host: '127.0.0.1',
    port: 0,
    localToken,
    localTokenGenerated: false,
    dbPath: ':memory:',
    projects: [
      {
        id: 'demo',
        name: 'Demo Repo',
        rootPath: dir,
        permissionMode: 'codex_work',
        docsSubdir: 'docs',
      },
    ],
    codex: {
      transport: 'stdio',
      wsPort: 0,
      defaultApprovalPolicy: 'on-request',
      defaultSandbox: 'workspace-write',
      ephemeralThreads: false,
    },
    dsh: {
      enabled: true,
      profile: 'acp',
      defaultModel: 'deepseek-flash',
      defaultSandbox: 'workspace-write',
    },
    guardrails: {
      idempotencyCooldownMs: 60_000,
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

  const hub = createHubServer({
    config,
    rpcClient: new MockCodexRpcClient(),
    dshAdapter,
  });
  await hub.start();
  t.after(() => hub.stop());

  const client = new Client({ name: 'test-antigravity', version: '0.1.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(hub.mcpLocalUrl), {
      requestInit: { headers: { Authorization: `Bearer ${localToken}` } },
    })
  );
  t.after(() => client.close());

  // 1. Verify both codex_* and dsh_* tools are registered
  const listed = (await client.listTools()).tools.map((tool) => tool.name);
  for (const name of [
    'codex_submit',
    'dsh_submit',
    'dsh_wait',
    'dsh_status',
    'dsh_result',
    'dsh_followup',
    'dsh_interrupt',
    'dsh_list_tasks',
  ]) {
    assert.ok(listed.includes(name), `Expected MCP tool ${name} to be exposed`);
  }

  // 2. Submit identical readonly_research prompt to BOTH Codex and DSH (must NOT deduplicate across workers)
  const sharedPrompt = 'Inspect demo repo architecture';
  const codexSub = parseToolJson(
    await client.callTool({
      name: 'codex_submit',
      arguments: { projectId: 'demo', mode: 'readonly_research', prompt: sharedPrompt },
    })
  );
  const dshSub = parseToolJson(
    await client.callTool({
      name: 'dsh_submit',
      arguments: { projectId: 'demo', mode: 'readonly_research', prompt: sharedPrompt },
    })
  );
  assert.equal(codexSub.worker, 'codex');
  assert.equal(dshSub.worker, 'dsh');
  assert.notEqual(codexSub.taskId, dshSub.taskId);
  assert.equal(dshSub.deduplicated, false);

  // Wait for DSH readonly task
  const dshWaited = parseToolJson(
    await client.callTool({
      name: 'dsh_wait',
      arguments: { taskId: dshSub.taskId, timeoutMs: 5000 },
    })
  );
  assert.equal(dshWaited.status, 'COMPLETED');
  assert.equal(dshWaited.worker, 'dsh');
  assert.match(String(dshWaited.resumeCommand), /^dsh tui --resume dsh_sess_read-only_/);
  const report = dshWaited.structuredReport as { verdict: string; summary: string };
  assert.equal(report.verdict, 'completed');
  assert.match(report.summary, /DSH \(read-only\)/);
  const ctx = dshWaited.contextUsage as { utilizationPercent: number; pressure: string };
  assert.equal(ctx.utilizationPercent, 12);
  assert.equal(ctx.pressure, 'low');

  // Verify model option was configured on DSH ACP
  const roClient = dshClients.find((c) => c.permissionMode === 'read-only');
  assert.ok(roClient);
  assert.ok(
    roClient.setConfigCalls.some(
      (c) => c.configId === 'model' && c.value === '["deepseek-account","deepseek-flash"]'
    )
  );

  // 3. Submit DSH execute task requiring L2 human approval, verify shared write lock blocks Codex execute
  const dshExec = parseToolJson(
    await client.callTool({
      name: 'dsh_submit',
      arguments: { projectId: 'demo', mode: 'execute', prompt: 'REQUIRE_APPROVAL run npm test' },
    })
  );
  const dshWaiting = parseToolJson(
    await client.callTool({
      name: 'dsh_wait',
      arguments: { taskId: dshExec.taskId, timeoutMs: 5000 },
    })
  );
  assert.equal(dshWaiting.status, 'WAITING_APPROVAL');
  const pending = dshWaiting.pendingApprovals as Array<{ id: string; summary: string; command: string }>;
  assert.equal(pending.length, 1);
  assert.match(pending[0].summary, /^\[DSH\] pwsh: npm test/);

  // While DSH holds the project write lock, Codex execute on same project MUST be blocked
  const blockedCodex = CallToolResultSchema.parse(
    await client.callTool({
      name: 'codex_submit',
      arguments: { projectId: 'demo', mode: 'execute', prompt: 'Conflicting write' },
    })
  );
  assert.equal(blockedCodex.isError, true);

  // Approve via Desktop UI REST API
  const approveRes = await fetch(`${hub.url}/api/approvals/${pending[0].id}/decide`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Requested-With': 'ai-collab-hub-ui',
    },
    body: JSON.stringify({ decision: 'accept' }),
  });
  assert.equal(approveRes.status, 200);

  // Wait for completion after approval
  const dshDone = parseToolJson(
    await client.callTool({
      name: 'dsh_wait',
      arguments: { taskId: dshExec.taskId, timeoutMs: 5000 },
    })
  );
  assert.equal(dshDone.status, 'COMPLETED');
  const execClient = dshClients.find((c) => c.permissionMode === 'workspace-write');
  assert.ok(execClient);
  assert.deepEqual(execClient.approvalReplies[0]?.result, {
    outcome: { outcome: 'selected', optionId: 'allow-once' },
  });

  // 4. Verify dsh_list_tasks only lists DSH tasks and /api/health reports both workers
  const dshListed = parseToolJson(
    await client.callTool({ name: 'dsh_list_tasks', arguments: {} })
  );
  const dshTasks = dshListed.tasks as Array<{ worker: string }>;
  assert.equal(dshTasks.length, 2);
  assert.ok(dshTasks.every((task) => task.worker === 'dsh'));

  const healthRes = await fetch(`${hub.url}/api/health`);
  const health = (await healthRes.json()) as {
    ok: boolean;
    dshRunning: boolean;
    workers: { dsh: { enabled: boolean; running: boolean } };
  };
  assert.equal(health.ok, true);
  assert.equal(health.dshRunning, true);
  assert.equal(health.workers.dsh.enabled, true);
});

test('DSH read_only bucket denies permission requests, accept never escalates to allow_always, and followup enforces collabMode', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-dsh-sec-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'README.md'), '# Demo\n', 'utf8');

  const dshClients: MockDshAcpClient[] = [];
  const dshAdapter = new DshAdapter(
    { enabled: true, profile: 'acp', defaultSandbox: 'workspace-write' },
    (opts) => {
      const client = new MockDshAcpClient(opts.permissionMode);
      dshClients.push(client);
      return client;
    }
  );
  const config: HubConfig = {
    host: '127.0.0.1',
    port: 0,
    localToken: 'test-dsh-sec-token-123456',
    localTokenGenerated: false,
    dbPath: ':memory:',
    projects: [{ id: 'demo', name: 'Demo', rootPath: dir, permissionMode: 'codex_work', docsSubdir: 'docs' }],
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

  const hub = createHubServer({
    config,
    rpcClient: new MockCodexRpcClient(),
    dshAdapter,
  });
  await hub.start();
  t.after(() => hub.stop());

  // 1. Enable auto-approve and run a readonly_research task that attempts REQUIRE_APPROVAL
  hub.taskManager.setAutoApprove({ enabled: true, confirmed: true, scope: 'all', actor: 'desktop-ui' });
  const roSub = hub.taskManager.submitTask({
    worker: 'dsh',
    origin: 'antigravity',
    projectId: 'demo',
    mode: 'readonly_research',
    prompt: 'REQUIRE_APPROVAL while read_only',
  });
  const roWait = await hub.taskManager.waitTask(roSub.task.id, 5000);
  // read_only bucket immediately rejects permission instead of entering WAITING_APPROVAL or approving
  assert.notEqual(roWait.task.status, 'WAITING_APPROVAL');
  const roClient = dshClients.find((c) => c.permissionMode === 'read-only');
  assert.ok(roClient);
  assert.deepEqual(roClient.approvalReplies[0]?.result, {
    outcome: { outcome: 'selected', optionId: 'reject-once' },
  });
  assert.ok(hub.taskManager.getTaskEvents(roSub.task.id).some((ev) => ev.type === 'warning'));

  // 2. followupTask enforces collabModeState
  hub.taskManager.setCollabMode('codex_only', 'desktop-ui');
  assert.throws(
    () =>
      hub.taskManager.followupTask({
        origin: 'antigravity',
        taskId: roSub.task.id,
        prompt: 'Should fail in codex_only',
      }),
    /disallowed in collaboration mode/
  );

  // 3. Direct DshAdapter.replyApproval('accept') does NOT silently escalate to allow_always
  const replies: unknown[] = [];
  let reqHandler: ((req: IncomingServerRequest) => void) | undefined;
  const fakeExecuteClient: ICodexRpcClient = {
    start: async () => ({ userAgent: 'mock', platformFamily: 'win32', platformOs: 'windows', raw: {} }),
    stop: async () => {},
    isRunning: () => true,
    getTransportInfo: () => ({ transport: 'stdio', wsUrl: null, wsTokenEnvVar: null, wsToken: null }),
    request: async <T>(method: string) =>
      (method === 'session/new' ? { sessionId: 'sess_no_once', configOptions: [] } : {}) as T,
    notify: () => {},
    respondToServerRequest: (_id, result) => replies.push(result),
    rejectServerRequest: () => {},
    onNotification: () => () => {},
    onServerRequest: (fn) => {
      reqHandler = fn;
      return () => {};
    },
    onExit: () => () => {},
  };
  const directAdapter = new DshAdapter(
    { enabled: true, profile: 'acp', defaultSandbox: 'workspace-write' },
    () => fakeExecuteClient
  );
  let capturedReqId: string | number | undefined;
  directAdapter.onApprovalRequest((req) => {
    capturedReqId = req.rpcRequestId;
  });
  await directAdapter.startThread({ cwd: dir, mode: 'execute', permissionMode: 'codex_work' });
  reqHandler?.({
    id: 77,
    method: 'session/request_permission',
    params: {
      sessionId: 'sess_no_once',
      toolCall: { toolCallId: 'tc_77', title: 'Write' },
      options: [{ optionId: 'always-opt', name: 'Always allow', kind: 'allow_always' }],
    },
  });
  assert.ok(capturedReqId);
  directAdapter.replyApproval(
    {
      id: 'app_1',
      taskId: 'task_1',
      rpcRequestId: String(capturedReqId),
      kind: 'file_change',
      summary: 'Write',
      command: null,
      cwd: dir,
      reason: null,
      rawParams: {},
      status: 'PENDING',
      decision: null,
      decidedBy: null,
      createdAt: Date.now(),
      decidedAt: null,
    },
    'accept'
  );
  assert.deepEqual(replies[0], { outcome: { outcome: 'cancelled' } });
});
