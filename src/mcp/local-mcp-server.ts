import { registerHandoffTools } from './handoff-tools.js';
import type { PstackRegistry } from '../skills/pstack-registry.js';
import { registerPstackTools } from './pstack-tools.js';
import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import type { ClientOrigin, IFileSandbox, ITaskStore, ProjectConfig, TaskStatus, WorkerKind } from '../types.js';
import {
  ProjectConfigSchema,
  removeProjectFromConfigFile,
  upsertProjectInConfigFile,
  validateProjectRootForRegistration,
} from '../config.js';
import {
  compactEventsForWait,
  computeContextUsage,
  type TaskManager,
} from '../orchestrator/task-manager.js';

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function writeJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function toolOk(data: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
  };
}

function toolErr(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    isError: true,
    content: [{ type: 'text' as const, text: message }],
  };
}

function readJsonBody(req: IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        reject(new Error('Request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON request body'));
      }
    });
    req.once('aborted', () => {
      settled = true;
      resolve(undefined);
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const MUTATING_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  openWorldHint: false,
} as const;

function registerWorkerToolSet(
  server: McpServer,
  taskManager: TaskManager,
  origin: ClientOrigin,
  monitorUrl: string,
  worker: WorkerKind
): void {
  const prefix = worker === 'dsh' ? 'dsh' : 'codex';
  const label = worker === 'dsh' ? 'DSH (DeepSeek Harness)' : 'Codex';
  const assertTaskWorker = (taskId: string) => {
    const detail = taskManager.getTaskDetail(taskId);
    if (!detail) throw new Error(`Task not found: ${taskId}`);
    const actualWorker = detail.task.worker ?? 'codex';
    if (actualWorker !== worker) {
      throw new Error(`Task "${taskId}" belongs to worker "${actualWorker}", not "${worker}"`);
    }
    return detail;
  };

  server.registerTool(
    `${prefix}_submit`,
    {
      title: `Submit ${label} Task`,
      description: `Submit an asynchronous task to local ${label} (precheck, readonly_research, or execute). Returns immediately with taskId.`,
      annotations: MUTATING_ANNOTATIONS,
      inputSchema: {
        projectId: z.string().min(1).describe('Registered project ID from project_list'),
        mode: z
          .enum(['precheck', 'readonly_research', 'execute'])
          .describe('precheck/readonly_research run read-only; execute allows scoped workspace edits'),
        pstack: z.string().min(1).max(128).optional().describe("pstack workflow, playbook or auto"),
        prompt: z.string().min(1).describe(`Clear task instruction for ${label}`),
        idempotencyKey: z.string().min(1).optional().describe('Optional deduplication key'),
        model: z.string().min(1).optional().describe(`Optional ${label} model override`),
      },
    },
    async ({ projectId, mode, prompt, pstack, idempotencyKey, model }) => {
      try {
        const result = taskManager.submitTask({
          worker,
          origin,
          projectId,
          mode,
          prompt,
          pstack,
          idempotencyKey,
          model,
        });
        return toolOk({
          taskId: result.task.id,
          worker: result.task.worker,
          status: result.task.status,
          mode: result.task.mode,
          projectId: result.task.projectId,
          deduplicated: result.deduplicated,
          threadId: result.task.threadId,
          resumeCommand: result.resumeCommand,
          monitorUrl,
        });
      } catch (err) {
        return toolErr(err);
      }
    }
  );

  server.registerTool(
    `${prefix}_wait`,
    {
      title: `Wait for ${label} Task`,
      description: `Wait briefly (up to 15s) until the ${label} task finishes, fails, cancels, or pauses for L2 human approval.`,
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        taskId: z.string().min(1).describe(`Task ID returned by ${prefix}_submit`),
        timeoutMs: z
          .number()
          .int()
          .min(500)
          .max(15_000)
          .optional()
          .describe(`Wait timeout in ms (500..15000, default ${origin === 'gemini_app' ? 8000 : 12000})`),
        afterSeq: z
          .number()
          .int()
          .min(0)
          .max(1_000_000)
          .optional()
          .describe('Incremental event cursor; only return events with seq > afterSeq'),
      },
    },
    async ({ taskId, timeoutMs, afterSeq }) => {
      try {
        assertTaskWorker(taskId);
        const res = await taskManager.waitTask(taskId, timeoutMs ?? (origin === 'gemini_app' ? 8_000 : 12_000), afterSeq ?? 0);
        const pendingApprovals = res.approvals.filter((a) => a.status === 'PENDING');
        return toolOk({
          taskId: res.task.id,
          worker: res.task.worker,
          status: res.task.status,
          timedOut: res.timedOut,
          ...(res.timedOut && {
            retryable: true,
            resumeHint: `Call ${prefix}_wait again with taskId and afterSeq=${res.lastSeq}`,
          }),
          threadId: res.task.threadId,
          resumeCommand: res.resumeCommand,
          turnCount: res.task.turnCount,
          lastSeq: res.lastSeq,
          lastError: res.task.lastError,
          structuredReport: res.task.structuredReport,
          progress: res.progress,
          contextUsage: res.contextUsage,
          pendingApprovals: pendingApprovals.map((a) => ({
            id: a.id,
            kind: a.kind,
            summary: a.summary.replace(/\s+/g, ' ').trim().slice(0, 240),
            command: a.command?.slice(0, 1200) ?? null,
            ...((a.command?.length ?? 0) > 1200 && { commandTruncated: true }),
            cwd: a.cwd,
            reason: a.reason,
          })),
          actionHint:
            res.task.status === 'WAITING_APPROVAL'
              ? `Task is paused awaiting human approval at ${monitorUrl}`
              : null,
          recentEvents: res.compactedEvents,
          monitorUrl,
        });
      } catch (err) {
        return toolErr(err);
      }
    }
  );

  server.registerTool(
    `${prefix}_status`,
    {
      title: `Get ${label} Task Status`,
      description: 'Inspect current task status, threadId, approvals, and resume command.',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        taskId: z.string().min(1).describe('Task ID'),
      },
    },
    async ({ taskId }) => {
      try {
        const detail = assertTaskWorker(taskId);
        return toolOk({
          task: detail.task,
          approvals: detail.approvals,
          progress: taskManager.getTaskProgress(detail.task),
          contextUsage: computeContextUsage(detail.task.tokenUsageJson),
          resumeCommand: detail.resumeCommand,
          monitorUrl,
        });
      } catch (err) {
        return toolErr(err);
      }
    }
  );

  server.registerTool(
    `${prefix}_result`,
    {
      title: `Get ${label} Task Result`,
      description:
        'Retrieve structured report, final message, latest diff, approvals, and optional event log for a task.',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        taskId: z.string().min(1).describe('Task ID'),
        diffMaxBytes: z
          .number()
          .int()
          .min(1024)
          .max(200_000)
          .optional()
          .describe('Max UTF-8 bytes of latestDiff to return (default 32768)'),
        includeEvents: z.boolean().optional().describe('Whether to include recent events'),
      },
    },
    async ({ taskId, diffMaxBytes = 32_768, includeEvents = false }) => {
      try {
        const detail = assertTaskWorker(taskId);
        const rawDiff = detail.task.latestDiff ?? '';
        const diffBuf = Buffer.from(rawDiff, 'utf8');
        const diffTruncated = diffBuf.length > diffMaxBytes;
        const diff = diffTruncated
          ? diffBuf.subarray(0, diffMaxBytes).toString('utf8') + '\n...[diff truncated]...'
          : rawDiff;

        const events = includeEvents
          ? compactEventsForWait(taskManager.getTaskEvents(taskId, 0, 500), 30)
          : undefined;
        return toolOk({
          taskId: detail.task.id,
          worker: detail.task.worker,
          projectId: detail.task.projectId,
          mode: detail.task.mode,
          status: detail.task.status,
          threadId: detail.task.threadId,
          resumeCommand: detail.resumeCommand,
          turnCount: detail.task.turnCount,
          lastError: detail.task.lastError,
          structuredReport: detail.task.structuredReport,
          progress: taskManager.getTaskProgress(detail.task),
          contextUsage: computeContextUsage(detail.task.tokenUsageJson),
          finalMessage: detail.task.finalMessage,
          latestDiff: diff || null,
          diffTruncated,
          approvals: detail.approvals,
          events,
          monitorUrl,
        });
      } catch (err) {
        return toolErr(err);
      }
    }
  );

  server.registerTool(
    `${prefix}_followup`,
    {
      title: `Send Follow-up to ${label} Task`,
      description: `Continue an existing ${label} session/thread with a follow-up instruction.`,
      annotations: MUTATING_ANNOTATIONS,
      inputSchema: {
        taskId: z.string().min(1).describe('Existing task ID with threadId'),
        pstack: z.string().min(1).max(128).optional().describe("pstack workflow, playbook or auto"),
        prompt: z.string().min(1).describe('Follow-up instruction'),
        mode: z.enum(['precheck', 'readonly_research', 'execute']).optional(),
        model: z.string().min(1).optional(),
      },
    },
    async ({ taskId, prompt, pstack, mode, model }) => {
      try {
        assertTaskWorker(taskId);
        const task = taskManager.followupTask({
          origin,
          taskId,
          prompt,
          pstack,
          mode,
          model,
        });
        const detail = taskManager.getTaskDetail(task.id);
        return toolOk({
          taskId: task.id,
          worker: task.worker,
          status: task.status,
          threadId: task.threadId,
          turnCount: task.turnCount,
          resumeCommand: detail?.resumeCommand ?? null,
          monitorUrl,
        });
      } catch (err) {
        return toolErr(err);
      }
    }
  );

  server.registerTool(
    `${prefix}_interrupt`,
    {
      title: `Interrupt ${label} Task`,
      description: 'Interrupt and cancel a queued, running, or waiting task.',
      annotations: MUTATING_ANNOTATIONS,
      inputSchema: {
        taskId: z.string().min(1).describe('Task ID to cancel'),
      },
    },
    async ({ taskId }) => {
      try {
        assertTaskWorker(taskId);
        const task = await taskManager.interruptTask(taskId, origin, origin);
        return toolOk({
          taskId: task.id,
          worker: task.worker,
          status: task.status,
          monitorUrl,
        });
      } catch (err) {
        return toolErr(err);
      }
    }
  );

  server.registerTool(
    `${prefix}_list_tasks`,
    {
      title: `List ${label} Tasks`,
      description: `List recent ${label} tasks optionally filtered by status or projectId.`,
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        status: z
          .enum(['QUEUED', 'RUNNING', 'WAITING_APPROVAL', 'COMPLETED', 'FAILED', 'CANCELLED'])
          .optional(),
        projectId: z.string().min(1).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
    },
    async ({ status, projectId, limit }) => {
      try {
        const tasks = taskManager.listTasks({
          worker,
          status: status as TaskStatus | undefined,
          projectId,
          limit: limit ?? 25,
        });
        return toolOk({
          tasks: tasks.map((t) => ({
            id: t.id,
            worker: t.worker,
            origin: t.origin,
            projectId: t.projectId,
            mode: t.mode,
            status: t.status,
            threadId: t.threadId,
            turnCount: t.turnCount,
            verdict: t.structuredReport?.verdict ?? null,
            updatedAt: t.updatedAt,
          })),
          monitorUrl,
        });
      } catch (err) {
        return toolErr(err);
      }
    }
  );
}

export function registerCodexTools(
  server: McpServer,
  taskManager: TaskManager,
  sandbox: IFileSandbox,
  origin: ClientOrigin,
  monitorUrl: string
): void {
  server.registerTool(
    'project_list',
    {
      title: 'List Authorized Projects',
      description: 'List authorized workspace projects, their permission modes, and the active division of labor.',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {},
    },
    async () => {
      try {
        const { presetId, name, summary, workersExecuteOnlyNoNextPlan, requirePrecheckBeforeExecute,
          taskRoles, antigravityDirective } = taskManager.getDivisionPolicy();
        return toolOk({ projects: sandbox.listProjects(), activeDivisionPolicy: { presetId, name, summary,
          workersExecuteOnlyNoNextPlan, requirePrecheckBeforeExecute, taskRoles, antigravityDirective } });
      } catch (err) {
        return toolErr(err);
      }
    }
  );

  registerWorkerToolSet(server, taskManager, origin, monitorUrl, 'codex');
}

export function registerDshTools(
  server: McpServer,
  taskManager: TaskManager,
  origin: ClientOrigin,
  monitorUrl: string
): void {
  registerWorkerToolSet(server, taskManager, origin, monitorUrl, 'dsh');
}

export interface LocalMcpHandlerOptions {
  pstackRegistry?: PstackRegistry;
  localToken: string;
  taskManager: TaskManager;
  sandbox: IFileSandbox;
  store?: ITaskStore;
  configPath?: string;
  getMonitorUrl: () => string;
}

export function registerLocalProjectAdminTools(
  server: McpServer,
  taskManager: TaskManager,
  sandbox: IFileSandbox,
  store: ITaskStore | undefined,
  configPath: string | undefined,
  monitorUrl: string
): void {
  server.registerTool('collab_policy_get', {
    description: 'Read the live division of labor and available presets.',
    inputSchema: {}, annotations: READ_ONLY_ANNOTATIONS,
  }, async () => toolOk({
    policy: taskManager.getDivisionPolicy(),
    presets: taskManager.listDivisionPresets().map(({ id, name, summary }) => ({ id, name, summary })),
  }));

  server.registerTool(
    'project_register',
    {
      title: 'Register Authorized Project',
      description:
        'Register or update an authorized local workspace project (local Antigravity MCP only; persists to config and hot-reloads immediately).',
      annotations: MUTATING_ANNOTATIONS,
      inputSchema: {
        id: z
          .string()
          .trim()
          .min(1)
          .regex(/^[a-zA-Z0-9_-]+$/, 'Project id must match /^[a-zA-Z0-9_-]+$/')
          .describe('Unique project ID (letters, digits, _, -)'),
        name: z.string().trim().min(1).describe('Human-readable project name'),
        rootPath: z.string().trim().min(1).describe('Existing absolute local directory path'),
        permissionMode: z
          .enum(['read_only', 'docs_write', 'codex_work'])
          .optional()
          .describe('Access level for this project (default codex_work)'),
        docsSubdir: z.string().trim().min(1).optional().describe('Docs subdirectory (default docs)'),
        description: z.string().optional().describe('Optional short description'),
        overwrite: z
          .boolean()
          .optional()
          .describe('Set true to update an existing project with the same id (default false)'),
      },
    },
    async ({ id, name, rootPath, permissionMode, docsSubdir, description, overwrite }) => {
      try {
        const allowOverwrite = Boolean(overwrite);
        const existing = sandbox.listProjects().some((p) => p.id === id);
        if (existing && !allowOverwrite) {
          throw new Error(`Project "${id}" already exists (set overwrite=true to update)`);
        }

        const safeRoot = validateProjectRootForRegistration(rootPath);
        const normalizedProject: ProjectConfig = ProjectConfigSchema.parse({
          id,
          name,
          rootPath: safeRoot,
          permissionMode: permissionMode ?? 'codex_work',
          docsSubdir: docsSubdir ?? 'docs',
          ...(description !== undefined ? { description } : {}),
        });

        let created = !existing;
        if (configPath) {
          const persisted = upsertProjectInConfigFile(configPath, normalizedProject, allowOverwrite);
          created = persisted.created;
        }

        const project = sandbox.upsertProject(normalizedProject);
        store?.appendAuditLog({
          origin: 'antigravity',
          actor: 'antigravity',
          action: 'project_registered',
          projectId: id,
          detail: {
            permissionMode: normalizedProject.permissionMode,
            overwrite: allowOverwrite,
            persisted: Boolean(configPath),
          },
        });

        return toolOk({
          ok: true,
          created,
          persisted: Boolean(configPath),
          project,
          monitorUrl,
        });
      } catch (err) {
        return toolErr(err);
      }
    }
  );

  server.registerTool(
    'project_remove',
    {
      title: 'Remove Authorized Project',
      description:
        'Unregister an authorized local workspace project (local Antigravity MCP only; blocks removal while tasks are active).',
      annotations: MUTATING_ANNOTATIONS,
      inputSchema: {
        projectId: z.string().trim().min(1).describe('Project ID to remove'),
      },
    },
    async ({ projectId }) => {
      try {
        for (const activeStatus of ['QUEUED', 'RUNNING', 'WAITING_APPROVAL'] as const) {
          const active = taskManager.listTasks({ projectId, status: activeStatus, limit: 10 });
          if (active.length > 0) {
            throw new Error(
              `Cannot remove project "${projectId}" while task "${active[0].id}" is ${activeStatus}`
            );
          }
        }

        const removedFromConfig = configPath
          ? removeProjectFromConfigFile(configPath, projectId)
          : false;
        const removedFromSandbox = sandbox.removeProject(projectId);
        const removed = removedFromConfig || removedFromSandbox;

        store?.appendAuditLog({
          origin: 'antigravity',
          actor: 'antigravity',
          action: 'project_removed',
          projectId,
          detail: {
            removed,
            persisted: Boolean(configPath),
          },
        });

        return toolOk({
          ok: true,
          removed,
          persisted: Boolean(configPath),
          projectId,
          monitorUrl,
        });
      } catch (err) {
        return toolErr(err);
      }
    }
  );
}

export function createLocalMcpHandler(options: LocalMcpHandlerOptions) {
  return async function handleLocalMcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const authHeader = req.headers.authorization;
    const expected = `Bearer ${options.localToken}`;
    if (!authHeader || !constantTimeEquals(authHeader, expected)) {
      writeJson(res, 401, { error: 'Unauthorized: invalid or missing Bearer token' });
      return;
    }

    if (req.method !== 'POST') {
      writeJson(res, 405, {
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Method not allowed on stateless MCP endpoint; use POST.' },
        id: null,
      });
      return;
    }

    let parsedBody: unknown;
    try {
      parsedBody = await readJsonBody(req);
      if (req.aborted || res.destroyed) return;
    } catch (err) {
      if (req.aborted || res.destroyed || (err as NodeJS.ErrnoException).code === 'ECONNRESET') return;
      writeJson(res, 400, {
        jsonrpc: '2.0',
        error: { code: -32700, message: err instanceof Error ? err.message : 'Invalid JSON' },
        id: null,
      });
      return;
    }

    const mcpServer = new McpServer({
      name: 'ai-collab-hub',
      version: '0.1.0',
    });
    const monitorUrl = options.getMonitorUrl();
    registerHandoffTools(mcpServer, { ...options, origin: 'antigravity', monitorUrl });
    registerPstackTools(mcpServer, options.pstackRegistry, options.store, 'antigravity');
    registerCodexTools(mcpServer, options.taskManager, options.sandbox, 'antigravity', monitorUrl);
    if (options.taskManager.hasWorker('dsh')) {
      registerDshTools(mcpServer, options.taskManager, 'antigravity', monitorUrl);
    }
    registerLocalProjectAdminTools(
      mcpServer,
      options.taskManager,
      options.sandbox,
      options.store,
      options.configPath,
      monitorUrl
    );

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    res.once('close', () => {
      void transport.close().catch(() => undefined);
      void mcpServer.close().catch(() => undefined);
    });

    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
    } catch (err) {
      if (!res.headersSent) {
        writeJson(res, 500, {
          jsonrpc: '2.0',
          error: {
            code: -32603,
            message: err instanceof Error ? err.message : 'Internal MCP error',
          },
          id: null,
        });
      }
    }
  };
}
