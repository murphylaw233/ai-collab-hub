import { randomUUID } from 'node:crypto';
import {
  buildWrappedPrompt,
  type NormalizedApprovalRequest,
  type NormalizedCodexEvent,
  type StartThreadInput,
  type StartThreadResult,
  type StartTurnInput,
} from '../codex/codex-adapter.js';
import type {
  ApprovalDecision,
  ApprovalKind,
  ApprovalRecord,
  CodexTransportInfo,
  DshRuntimeConfig,
  ICodexRpcClient,
  IncomingServerRequest,
  InitializeResultSummary,
  TaskMode,
  WorkerKind,
} from '../types.js';
import type { IWorkerAdapter } from '../worker/worker-adapter.js';
import { createDshAcpClient, type DshAcpClientOptions } from './acp-client.js';

type DshBucket = 'read_only' | 'execute';

interface CachedToolCall {
  title: string;
  kind: string | null;
  rawInput: Record<string, unknown>;
}

interface AcpPermissionOption {
  optionId: string;
  name?: string;
  kind?: string;
}

interface PendingAcpApproval {
  bucket: DshBucket;
  sessionId: string;
  rpcId: string | number;
  options: AcpPermissionOption[];
}

interface ActiveDshTurn {
  controller: AbortController;
  completion?: Promise<void>;
  turnId: string;
  lastMessageId: string | null;
  lastMessageText: string;
  settled: boolean;
}

interface FlatModelOption {
  group: string | null;
  value: string;
  name: string;
  innerModelId: string | null;
}

export type DshClientFactory = (options: DshAcpClientOptions) => ICodexRpcClient;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function parseInnerModelId(value: string): string | null {
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed) && typeof parsed[1] === 'string') {
      return parsed[1];
    }
  } catch {
    // not a JSON tuple
  }
  return null;
}

function extractFlatModelOptions(configOptions: unknown): {
  currentValue: string | null;
  options: FlatModelOption[];
} {
  if (!Array.isArray(configOptions)) return { currentValue: null, options: [] };
  const modelEntry = configOptions.find(
    (entry) => entry && typeof entry === 'object' && (entry as Record<string, unknown>).id === 'model'
  ) as Record<string, unknown> | undefined;
  if (!modelEntry) return { currentValue: null, options: [] };

  const currentValue = asString(modelEntry.currentValue);
  const options: FlatModelOption[] = [];
  const rawOptions = Array.isArray(modelEntry.options) ? modelEntry.options : [];
  for (const item of rawOptions) {
    const rec = asRecord(item);
    if (Array.isArray(rec.options)) {
      const group = asString(rec.group);
      for (const sub of rec.options) {
        const subRec = asRecord(sub);
        const value = asString(subRec.value);
        if (!value) continue;
        options.push({
          group,
          value,
          name: asString(subRec.name) ?? value,
          innerModelId: parseInnerModelId(value),
        });
      }
    } else {
      const value = asString(rec.value);
      if (!value) continue;
      options.push({
        group: null,
        value,
        name: asString(rec.name) ?? value,
        innerModelId: parseInnerModelId(value),
      });
    }
  }
  return { currentValue, options };
}

export function resolveDshModelSelection(
  configOptions: unknown,
  requestedModel?: string,
  hasApiKey = Boolean(process.env.DEEPSEEK_API_KEY)
): string | null {
  const { currentValue, options } = extractFlatModelOptions(configOptions);
  const req = requestedModel?.trim();

  if (req) {
    const lower = req.toLowerCase();
    const exactValue = options.find((o) => o.value === req);
    if (exactValue) return exactValue.value;

    const groupPrefixed = options.find(
      (o) => o.group && o.innerModelId && `${o.group}/${o.innerModelId}`.toLowerCase() === lower
    );
    if (groupPrefixed) return groupPrefixed.value;

    // Prefer deepseek-account when no API key is configured
    const ordered = hasApiKey
      ? options
      : [...options].sort(
          (a, b) => Number(b.group === 'deepseek-account') - Number(a.group === 'deepseek-account')
        );

    const byNameOrId = ordered.find(
      (o) =>
        o.name.toLowerCase() === lower ||
        (o.innerModelId !== null && o.innerModelId.toLowerCase() === lower)
    );
    if (byNameOrId) return byNameOrId.value;

    return req;
  }

  // No explicit model requested: prefer logged-in deepseek-account when DEEPSEEK_API_KEY is absent
  if (!hasApiKey) {
    const accountDefault = options.find((o) => o.group === 'deepseek-account');
    if (accountDefault && accountDefault.value !== currentValue) {
      return accountDefault.value;
    }
  }

  return null;
}

export function buildDshWrappedPrompt(mode: TaskMode, userPrompt: string, policyDirective?: string, skillDirective?: string): string {
  const base = buildWrappedPrompt(mode, userPrompt, policyDirective, skillDirective);
  const jsonContract = [
    'FINAL OUTPUT FORMAT (REQUIRED):',
    'Your FINAL assistant message MUST be a single valid JSON object (no surrounding prose or markdown outside the JSON) matching this exact schema:',
    '{"verdict":"completed"|"plan_concern"|"blocked","summary":"string","risks_or_disagreements":["string"],"changed_files":["string"],"verification_output":"string","next_suggested_action":"string|null"}',
  ].join('\n');
  return `${base}\n\n${jsonContract}`;
}

function summarizeToolCommand(title: string, rawInput: Record<string, unknown>): string {
  const cmd = asString(rawInput.command);
  if (cmd) return `${title}: ${cmd}`;
  const filePath =
    asString(rawInput.file_path) ?? asString(rawInput.path) ?? asString(rawInput.target_file);
  if (filePath) return `${title} ${filePath}`;
  const desc = asString(rawInput.description) ?? asString(rawInput.pattern) ?? asString(rawInput.query);
  if (desc) return `${title}: ${desc}`;
  return title;
}

function extractToolUpdateText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const entry of content) {
    const rec = asRecord(entry);
    if (typeof rec.text === 'string') {
      parts.push(rec.text);
      continue;
    }
    const inner = asRecord(rec.content);
    if (typeof inner.text === 'string') {
      parts.push(inner.text);
    }
  }
  return parts.join('\n');
}

function isFileWriteTool(title: string, kind: string | null): boolean {
  const t = title.toLowerCase();
  const k = (kind ?? '').toLowerCase();
  return (
    k === 'edit' ||
    k === 'write' ||
    t.includes('write') ||
    t.includes('edit') ||
    t.includes('patch') ||
    t.includes('delete')
  );
}

/**
 * Worker adapter translating Hub orchestration commands and L2 approvals
 * onto DeepSeek Harness (`dsh --profile acp`) JSON-RPC over stdio.
 *
 * Uses separate lazily-started ACP processes for read-only vs execute tasks
 * so `DSH_PERMISSION_MODE` is strictly enforced by DSH's own sandbox.
 */
export class DshAdapter implements IWorkerAdapter {
  readonly workerKind: WorkerKind = 'dsh';

  private readonly clients = new Map<DshBucket, ICodexRpcClient>();
  private readonly clientUnsubs = new Map<DshBucket, Array<() => void>>();
  private readonly startPromises = new Map<DshBucket, Promise<InitializeResultSummary>>();
  private readonly sessionToBucket = new Map<string, DshBucket>();
  private readonly sessionConfigOptions = new Map<string, unknown>();
  private readonly activeTurns = new Map<string, ActiveDshTurn>();
  private readonly toolCallsById = new Map<string, CachedToolCall>();
  private readonly pendingByRpcKey = new Map<string, PendingAcpApproval>();
  private readonly pendingByApprovalId = new Map<string, PendingAcpApproval>();

  private readonly eventListeners = new Set<(event: NormalizedCodexEvent) => void>();
  private readonly approvalListeners = new Set<(req: NormalizedApprovalRequest) => void>();
  private readonly exitListeners = new Set<(info: { code: number | null; signal: string | null }) => void>();

  constructor(
    private readonly config: DshRuntimeConfig,
    private readonly clientFactory: DshClientFactory = createDshAcpClient
  ) {}

  async start(): Promise<InitializeResultSummary> {
    return this.ensureBucketStarted('read_only');
  }

  async stop(): Promise<void> {
    const stopTasks: Array<Promise<void>> = [];
    for (const [bucket, unsubs] of this.clientUnsubs.entries()) {
      for (const unsub of unsubs) unsub();
      this.clientUnsubs.delete(bucket);
    }
    for (const [bucket, client] of this.clients.entries()) {
      this.clients.delete(bucket);
      this.startPromises.delete(bucket);
      stopTasks.push(client.stop().catch(() => undefined));
    }
    this.sessionToBucket.clear();
    this.sessionConfigOptions.clear();
    this.activeTurns.clear();
    this.toolCallsById.clear();
    this.pendingByRpcKey.clear();
    this.pendingByApprovalId.clear();
    await Promise.all(stopTasks);
  }

  isRunning(): boolean {
    for (const client of this.clients.values()) {
      if (client.isRunning()) return true;
    }
    return false;
  }

  getTransportInfo(): CodexTransportInfo {
    return {
      transport: 'stdio',
      wsUrl: null,
      wsTokenEnvVar: null,
      wsToken: null,
    };
  }

  formatResumeCommand(threadId: string | null): string | null {
    return threadId ? `dsh tui --resume ${threadId}` : null;
  }

  async startThread(input: StartThreadInput): Promise<StartThreadResult> {
    if (input.mode === 'execute' && input.permissionMode !== 'codex_work') {
      throw new Error(`Project permissionMode "${input.permissionMode}" forbids execute mode`);
    }
    const bucket: DshBucket = input.mode === 'execute' ? 'execute' : 'read_only';
    await this.ensureBucketStarted(bucket);
    const client = this.clients.get(bucket)!;

    const raw = asRecord(
      await client.request('session/new', {
        cwd: input.cwd,
        mcpServers: [],
      })
    );
    const sessionId = asString(raw.sessionId);
    if (!sessionId) {
      throw new Error('dsh session/new did not return a sessionId');
    }

    this.sessionToBucket.set(sessionId, bucket);
    this.sessionConfigOptions.set(sessionId, raw.configOptions);

    const resolvedModel = resolveDshModelSelection(
      raw.configOptions,
      input.model ?? this.config.defaultModel
    );
    if (resolvedModel) {
      await client.request('session/set_config_option', {
        sessionId,
        configId: 'model',
        value: resolvedModel,
      });
    }

    if (this.config.defaultReasoningEffort) {
      await client
        .request('session/set_config_option', {
          sessionId,
          configId: 'reasoning_effort',
          value: this.config.defaultReasoningEffort,
        })
        .catch(() => undefined);
    }

    return {
      threadId: sessionId,
      model: resolvedModel ?? input.model ?? this.config.defaultModel ?? null,
      modelProvider: 'deepseek-harness',
    };
  }

  async resumeThread(threadId: string, cwd: string, mode?: TaskMode): Promise<void> {
    const existingBucket = this.sessionToBucket.get(threadId);
    const targetBucket: DshBucket =
      mode === 'execute'
        ? 'execute'
        : mode === 'precheck' || mode === 'readonly_research'
          ? 'read_only'
          : existingBucket ?? 'read_only';

    await this.ensureBucketStarted(targetBucket);
    const client = this.clients.get(targetBucket)!;

    // If session is already active in this same bucket client, skip redundant resume.
    if (existingBucket === targetBucket && client.isRunning()) {
      return;
    }

    const raw = asRecord(
      await client.request('session/resume', {
        sessionId: threadId,
        cwd,
        mcpServers: [],
      })
    );
    this.sessionToBucket.set(threadId, targetBucket);
    this.sessionConfigOptions.set(threadId, raw.configOptions);

    const resolvedModel = resolveDshModelSelection(raw.configOptions, this.config.defaultModel);
    if (resolvedModel) {
      await client
        .request('session/set_config_option', {
          sessionId: threadId,
          configId: 'model',
          value: resolvedModel,
        })
        .catch(() => undefined);
    }
  }

  async startTurn(input: StartTurnInput): Promise<{ turnId: string }> {
    const expectedBucket: DshBucket = input.mode === 'execute' ? 'execute' : 'read_only';
    const existingBucket = this.sessionToBucket.get(input.threadId);
    if (existingBucket && existingBucket !== expectedBucket) {
      throw new Error(
        `Refusing to run DSH "${input.mode}" turn on mismatched "${existingBucket}" bucket`
      );
    }
    const bucket = existingBucket ?? expectedBucket;
    await this.ensureBucketStarted(bucket);
    const client = this.clients.get(bucket)!;

    if (input.model) {
      const targetModel = resolveDshModelSelection(
        this.sessionConfigOptions.get(input.threadId),
        input.model
      );
      if (targetModel) {
        await client
          .request('session/set_config_option', {
            sessionId: input.threadId,
            configId: 'model',
            value: targetModel,
          })
          .catch(() => undefined);
      }
    }

    const turnId = `dsh_turn_${randomUUID()}`;
    const turnState: ActiveDshTurn = {
      controller: new AbortController(),
      turnId,
      lastMessageId: null,
      lastMessageText: '',
      settled: false,
    };
    this.activeTurns.set(input.threadId, turnState);

    const promptText =
      input.useStructuredOutput !== false
        ? buildDshWrappedPrompt(input.mode, input.prompt, input.policyDirective, input.skillDirective)
        : buildWrappedPrompt(input.mode, input.prompt, input.policyDirective, input.skillDirective);

    // ACP `session/prompt` resolves only when the full turn completes.
    // Dispatch it asynchronously (timeout=0; Hub's TaskManager enforces maxTaskDurationMs)
    // and emit normalized `turn_completed` upon resolution or failure.
    turnState.completion = client
      .request<Record<string, unknown>>(
        'session/prompt',
        {
          sessionId: input.threadId,
          prompt: [{ type: 'text', text: promptText }],
        },
        0,
        turnState.controller.signal
      )
      .then((res) => {
        if (turnState.settled || this.activeTurns.get(input.threadId) !== turnState) return;
        turnState.settled = true;
        this.activeTurns.delete(input.threadId);

        const rec = asRecord(res);
        const stopReason = asString(rec.stopReason) ?? 'end_turn';
        const finalText = turnState.lastMessageText.trim();
        if (finalText) {
          this.emitEvent({
            kind: 'agent_message',
            threadId: input.threadId,
            turnId,
            itemId: turnState.lastMessageId,
            text: finalText,
          });
        }
        const status = stopReason === 'cancelled' ? 'interrupted' : 'completed';
        this.emitEvent({
          kind: 'turn_completed',
          threadId: input.threadId,
          turnId,
          status,
          error: null,
          turn: {
            id: turnId,
            status,
            stopReason,
            ...(finalText ? { items: [{ type: 'agentMessage', text: finalText }] } : {}),
          },
        });
      })
      .catch((err) => {
        if (turnState.settled || this.activeTurns.get(input.threadId) !== turnState) return;
        turnState.settled = true;
        this.activeTurns.delete(input.threadId);
        const message = err instanceof Error ? err.message : String(err);
        this.emitEvent({
          kind: 'turn_completed',
          threadId: input.threadId,
          turnId,
          status: 'failed',
          error: message,
          turn: { id: turnId, status: 'failed', error: message },
        });
      });

    return { turnId };
  }

  async steerTurn(_threadId: string, _expectedTurnId: string, _prompt: string): Promise<void> {
    // ACP does not support mid-turn steering; TaskManager emits a warning and preserves partial output on hard timeout.
  }

  async interruptTurn(threadId: string, turnId: string): Promise<void> {
    const active = this.activeTurns.get(threadId);
    if (!active || active.turnId !== turnId) return;
    active.settled = true;
    this.activeTurns.delete(threadId);
    const bucket = this.sessionToBucket.get(threadId);
    if (!bucket) return;
    const client = this.clients.get(bucket);
    for (const [id, pending] of this.pendingByApprovalId.entries()) {
      if (pending.sessionId === threadId) {
        this.pendingByApprovalId.delete(id);
        if (client) {
          try {
            client.respondToServerRequest(pending.rpcId, { outcome: { outcome: 'cancelled' } });
          } catch {
            // ignore if process already closed
          }
        }
      }
    }
    for (const [key, pending] of this.pendingByRpcKey.entries()) {
      if (pending.sessionId === threadId) {
        this.pendingByRpcKey.delete(key);
        if (client) {
          try {
            client.respondToServerRequest(pending.rpcId, { outcome: { outcome: 'cancelled' } });
          } catch {
            // ignore if process already closed
          }
        }
      }
    }
    if (!client?.isRunning()) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      client.notify('session/cancel', { sessionId: threadId });
      await Promise.race([
        active.completion,
        new Promise<void>(resolve => { timer = setTimeout(resolve, 5_000); }),
      ]);
    } finally {
      clearTimeout(timer);
      active.controller.abort();
    }
  }

  trackApprovalRpcId(approvalId: string, rpcRequestId: string | number): void {
    const key = String(rpcRequestId);
    const pending = this.pendingByRpcKey.get(key);
    if (pending) {
      this.pendingByRpcKey.delete(key);
      this.pendingByApprovalId.set(approvalId, pending);
    }
  }

  canAutoApproveSingleUse(approval: ApprovalRecord): boolean {
    const pending =
      this.pendingByApprovalId.get(approval.id) ??
      this.pendingByRpcKey.get(String(approval.rpcRequestId));
    if (!pending) return false;
    return pending.options.some((o) => o.kind === 'allow_once');
  }

  replyApproval(approval: ApprovalRecord, decision: ApprovalDecision): void {
    const pending =
      this.pendingByApprovalId.get(approval.id) ??
      this.pendingByRpcKey.get(String(approval.rpcRequestId));
    this.pendingByApprovalId.delete(approval.id);
    this.pendingByRpcKey.delete(String(approval.rpcRequestId));

    if (!pending) return;
    const client = this.clients.get(pending.bucket);
    if (!client) return;

    const options = pending.options;
    if (decision === 'cancel') {
      client.respondToServerRequest(pending.rpcId, {
        outcome: { outcome: 'cancelled' },
      });
      return;
    }

    const pick = (preferredKind: string, fallbackKind: string): string | null => {
      const exact = options.find((o) => o.kind === preferredKind);
      if (exact?.optionId) return exact.optionId;
      const fallback = options.find((o) => o.kind === fallbackKind);
      return fallback?.optionId ?? null;
    };

    let optionId: string | null = null;
    if (decision === 'accept') {
      optionId = options.find((o) => o.kind === 'allow_once')?.optionId ?? null;
    } else if (decision === 'acceptForSession') {
      optionId = pick('allow_always', 'allow_once');
    } else if (decision === 'decline') {
      optionId = pick('reject_once', 'reject_always');
    }

    if (optionId) {
      client.respondToServerRequest(pending.rpcId, {
        outcome: { outcome: 'selected', optionId },
      });
    } else {
      client.respondToServerRequest(pending.rpcId, {
        outcome: { outcome: 'cancelled' },
      });
    }
  }

  rejectApprovalIfPending(approvalId: string, fallbackRpcRequestId: string, _message: string): void {
    const pending =
      this.pendingByApprovalId.get(approvalId) ?? this.pendingByRpcKey.get(fallbackRpcRequestId);
    this.pendingByApprovalId.delete(approvalId);
    this.pendingByRpcKey.delete(fallbackRpcRequestId);
    if (!pending) return;
    const client = this.clients.get(pending.bucket);
    if (!client) return;
    try {
      client.respondToServerRequest(pending.rpcId, {
        outcome: { outcome: 'cancelled' },
      });
    } catch {
      // ignore if process already closed
    }
  }

  onEvent(handler: (event: NormalizedCodexEvent) => void): () => void {
    this.eventListeners.add(handler);
    return () => this.eventListeners.delete(handler);
  }

  onApprovalRequest(handler: (req: NormalizedApprovalRequest) => void): () => void {
    this.approvalListeners.add(handler);
    return () => this.approvalListeners.delete(handler);
  }

  onExit(handler: (info: { code: number | null; signal: string | null }) => void): () => void {
    this.exitListeners.add(handler);
    return () => this.exitListeners.delete(handler);
  }

  private async ensureBucketStarted(bucket: DshBucket): Promise<InitializeResultSummary> {
    const existing = this.clients.get(bucket);
    if (existing?.isRunning()) {
      return {
        userAgent: 'deepseek-harness-acp',
        platformFamily: process.platform,
        platformOs: process.platform,
        raw: {},
      };
    }
    const inflight = this.startPromises.get(bucket);
    if (inflight) return inflight;

    const permissionMode =
      bucket === 'execute' ? this.config.defaultSandbox : 'read-only';

    const client = this.clientFactory({
      binPath: this.config.binPath,
      profile: this.config.profile,
      permissionMode,
    });
    this.clients.set(bucket, client);

    const unsubs = [
      client.onNotification((method, params) => this.handleNotification(method, params)),
      client.onServerRequest((req) => this.handleServerRequest(bucket, client, req)),
      client.onExit((info) => this.handleClientExit(bucket, client, info)),
    ];
    this.clientUnsubs.set(bucket, unsubs);

    const promise = client.start().catch((err) => {
      if (this.clients.get(bucket) === client) {
        this.clients.delete(bucket);
      }
      this.startPromises.delete(bucket);
      for (const unsub of unsubs) unsub();
      this.clientUnsubs.delete(bucket);
      throw err;
    });
    this.startPromises.set(bucket, promise);
    try {
      return await promise;
    } finally {
      if (this.startPromises.get(bucket) === promise) {
        this.startPromises.delete(bucket);
      }
    }
  }

  private handleClientExit(
    bucket: DshBucket,
    client: ICodexRpcClient,
    info: { code: number | null; signal: string | null }
  ): void {
    if (this.clients.get(bucket) === client) {
      this.clients.delete(bucket);
      const unsubs = this.clientUnsubs.get(bucket);
      if (unsubs) {
        for (const unsub of unsubs) unsub();
        this.clientUnsubs.delete(bucket);
      }
    }
    const bucketSessionIds = new Set<string>();
    for (const [sessionId, b] of this.sessionToBucket.entries()) {
      if (b === bucket) {
        bucketSessionIds.add(sessionId);
        this.sessionToBucket.delete(sessionId);
        this.sessionConfigOptions.delete(sessionId);
      }
    }
    for (const [id, pending] of this.pendingByApprovalId.entries()) {
      if (pending.bucket === bucket) this.pendingByApprovalId.delete(id);
    }
    for (const [key, pending] of this.pendingByRpcKey.entries()) {
      if (pending.bucket === bucket) this.pendingByRpcKey.delete(key);
    }
    const exitMessage = `DSH ${bucket} ACP exited unexpectedly (code=${info.code}, signal=${info.signal})`;
    for (const sessionId of bucketSessionIds) {
      const activeTurn = this.activeTurns.get(sessionId);
      if (activeTurn && !activeTurn.settled) {
        activeTurn.settled = true;
        this.activeTurns.delete(sessionId);
        this.emitEvent({
          kind: 'turn_completed',
          threadId: sessionId,
          turnId: activeTurn.turnId,
          status: 'failed',
          error: exitMessage,
          turn: { id: activeTurn.turnId, status: 'failed', error: exitMessage },
        });
      }
    }
    // Only notify TaskManager exit listeners when no DSH client remains running.
    if (!this.isRunning()) {
      for (const listener of this.exitListeners) {
        listener(info);
      }
    }
  }

  private emitEvent(event: NormalizedCodexEvent): void {
    for (const listener of this.eventListeners) {
      listener(event);
    }
  }

  private handleNotification(method: string, rawParams: unknown): void {
    if (method !== 'session/update') return;
    const p = asRecord(rawParams);
    const sessionId = asString(p.sessionId);
    if (!sessionId) return;

    const update = asRecord(p.update);
    const kind = asString(update.sessionUpdate);
    if (!kind) return;

    const activeTurn = this.activeTurns.get(sessionId);
    const turnId = activeTurn?.turnId ?? null;

    switch (kind) {
      case 'agent_thought_chunk': {
        const content = asRecord(update.content);
        const text = typeof content.text === 'string' ? content.text : null;
        if (text) {
          this.emitEvent({
            kind: 'reasoning_summary',
            threadId: sessionId,
            turnId,
            itemId: asString(update.messageId),
            delta: text,
          });
        }
        break;
      }
      case 'agent_message_chunk': {
        const content = asRecord(update.content);
        const text = typeof content.text === 'string' ? content.text : null;
        const messageId = asString(update.messageId);
        if (text) {
          if (activeTurn) {
            if (messageId && messageId !== activeTurn.lastMessageId) {
              activeTurn.lastMessageId = messageId;
              activeTurn.lastMessageText = text;
            } else {
              activeTurn.lastMessageText += text;
            }
          }
          this.emitEvent({
            kind: 'agent_message_delta',
            threadId: sessionId,
            turnId,
            itemId: messageId,
            delta: text,
          });
        }
        break;
      }
      case 'usage_update': {
        const used = typeof update.used === 'number' && Number.isFinite(update.used) ? update.used : null;
        const size = typeof update.size === 'number' && Number.isFinite(update.size) ? update.size : null;
        if (used !== null || size !== null) {
          this.emitEvent({
            kind: 'token_usage',
            threadId: sessionId,
            turnId,
            tokenUsage: {
              modelContextWindow: size,
              last: { totalTokens: used },
              total: { totalTokens: used },
            },
          });
        }
        break;
      }
      case 'tool_call': {
        const toolCallId = asString(update.toolCallId);
        const title = asString(update.title) ?? 'tool';
        const toolKind = asString(update.kind);
        const rawInput = asRecord(update.rawInput);
        if (toolCallId) {
          this.toolCallsById.set(toolCallId, { title, kind: toolKind, rawInput });
        }
        if (isFileWriteTool(title, toolKind)) {
          const target =
            asString(rawInput.file_path) ?? asString(rawInput.path) ?? asString(rawInput.target_file);
          this.emitEvent({
            kind: 'file_change_updated',
            threadId: sessionId,
            turnId,
            itemId: toolCallId,
            changes: target ? [{ path: target, kind: title }] : [{ kind: title }],
            status: asString(update.status) ?? 'in_progress',
          });
        } else {
          this.emitEvent({
            kind: 'command_started',
            threadId: sessionId,
            turnId,
            itemId: toolCallId,
            item: {
              command: summarizeToolCommand(title, rawInput),
              title,
              kind: toolKind,
              rawInput,
            },
          });
        }
        break;
      }
      case 'tool_call_update': {
        const toolCallId = asString(update.toolCallId);
        const status = asString(update.status);
        const cached = toolCallId ? this.toolCallsById.get(toolCallId) : undefined;
        const title = cached?.title ?? asString(update.title) ?? 'tool';
        const toolKind = cached?.kind ?? asString(update.kind);
        const rawInput = cached?.rawInput ?? asRecord(update.rawInput);
        const outputText = extractToolUpdateText(update.content);

        if (outputText) {
          this.emitEvent({
            kind: 'command_output',
            threadId: sessionId,
            turnId,
            itemId: toolCallId,
            delta: outputText,
          });
        }

        if (status === 'completed' || status === 'failed' || status === 'cancelled') {
          if (toolCallId) {
            this.toolCallsById.delete(toolCallId);
          }
          if (isFileWriteTool(title, toolKind)) {
            const target =
              asString(rawInput.file_path) ?? asString(rawInput.path) ?? asString(rawInput.target_file);
            this.emitEvent({
              kind: 'file_change_updated',
              threadId: sessionId,
              turnId,
              itemId: toolCallId,
              changes: target ? [{ path: target, kind: title }] : [{ kind: title }],
              status,
            });
          } else {
            this.emitEvent({
              kind: 'command_completed',
              threadId: sessionId,
              turnId,
              itemId: toolCallId,
              item: {
                command: summarizeToolCommand(title, rawInput),
                exitCode: status === 'failed' || status === 'cancelled' ? 1 : 0,
                status,
              },
            });
          }
        }
        break;
      }
      case 'plan': {
        const entries = Array.isArray(update.entries) ? update.entries : [];
        this.emitEvent({
          kind: 'plan_updated',
          threadId: sessionId,
          turnId,
          explanation: null,
          plan: entries,
        });
        break;
      }
      default:
        break;
    }
  }

  private handleServerRequest(
    bucket: DshBucket,
    client: ICodexRpcClient,
    req: IncomingServerRequest
  ): void {
    if (req.method !== 'session/request_permission') {
      client.rejectServerRequest(req.id, -32601, `Unsupported DSH ACP server request: ${req.method}`);
      return;
    }

    const p = asRecord(req.params);
    const sessionId = asString(p.sessionId);
    const toolCallObj = asRecord(p.toolCall);
    const toolCallId = asString(toolCallObj.toolCallId);
    const rawOptions = Array.isArray(p.options) ? p.options : [];
    const options: AcpPermissionOption[] = [];
    for (const o of rawOptions) {
      const rec = asRecord(o);
      const optionId = asString(rec.optionId);
      if (!optionId) continue;
      options.push({
        optionId,
        name: asString(rec.name) ?? undefined,
        kind: asString(rec.kind) ?? undefined,
      });
    }

    if (bucket === 'read_only' || !sessionId || this.approvalListeners.size === 0) {
      const rejectOpt = options.find((o) => o.kind === 'reject_once' || o.kind === 'reject_always');
      if (rejectOpt) {
        client.respondToServerRequest(req.id, {
          outcome: { outcome: 'selected', optionId: rejectOpt.optionId },
        });
      } else {
        client.respondToServerRequest(req.id, { outcome: { outcome: 'cancelled' } });
      }
      if (bucket === 'read_only' && sessionId) {
        const cached = toolCallId ? this.toolCallsById.get(toolCallId) : undefined;
        const title = cached?.title ?? asString(toolCallObj.title) ?? 'DSH tool';
        this.emitEvent({
          kind: 'warning',
          threadId: sessionId,
          message: `Denied permission request "${title}" on read_only DSH bucket`,
          raw: p,
        });
      }
      return;
    }

    const cached = toolCallId ? this.toolCallsById.get(toolCallId) : undefined;
    const title = cached?.title ?? asString(toolCallObj.title) ?? 'DSH tool';
    const toolKind = cached?.kind ?? asString(toolCallObj.kind);
    const rawInput = cached?.rawInput ?? asRecord(toolCallObj.rawInput);
    const command = asString(rawInput.command) ?? summarizeToolCommand(title, rawInput);
    const cwd = asString(rawInput.cwd) ?? asString(rawInput.workdir);
    const reason = asString(rawInput.description) ?? `DSH requests permission for ${title}`;
    const approvalKind: ApprovalKind = isFileWriteTool(title, toolKind) ? 'file_change' : 'command';

    const rpcKey = `${bucket}:${String(req.id)}`;
    this.pendingByRpcKey.set(rpcKey, {
      bucket,
      sessionId,
      rpcId: req.id,
      options,
    });

    const activeTurn = this.activeTurns.get(sessionId);
    const normalized: NormalizedApprovalRequest = {
      rpcRequestId: rpcKey,
      threadId: sessionId,
      turnId: activeTurn?.turnId ?? null,
      kind: approvalKind,
      summary: `[DSH] ${summarizeToolCommand(title, rawInput)}`,
      command,
      cwd,
      reason,
      rawParams: {
        ...p,
        toolCallResolved: cached ?? null,
      },
    };
    for (const listener of this.approvalListeners) {
      listener(normalized);
    }
  }
}
