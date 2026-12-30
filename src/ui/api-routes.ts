import type { PstackRegistry } from '../skills/pstack-registry.js';
import { timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { ProjectConfigSchema, removeProjectFromConfigFile, upsertProjectInConfigFile, validateProjectRootForRegistration } from '../config.js';
import type { ApprovalDecision, AutoApproveScope, CollabMode, IFileSandbox, IOAuthServer, IOpsRunner, ITaskStore, TaskStatus, WorkerKind } from '../types.js';
import { RemoteFastUpdateSchema, TrustedSshConfigSchema } from '../config.js';
import { computeProjectScriptSha256 } from '../policy/ssh-allowlist.js';
import type { RemoteFastBridge } from '../mcp/remote-fast-bridge.js';
import { ALLOWED_NPM_ACTIONS } from './ops-runner.js';
import type { TaskManager } from '../orchestrator/task-manager.js';
import { DivisionPolicyUpdateSchema } from '../policy/division-policy.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

function resolveUiHtmlPath(): string {
  const candidates = [
    resolve(__dirname, 'index.html'),
    resolve(__dirname, '../../src/ui/index.html'),
    resolve(__dirname, '../../../src/ui/index.html'),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  throw new Error(`Unable to locate src/ui/index.html (checked: ${candidates.join(', ')})`);
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function writeJson(res: ServerResponse, statusCode: number, body: unknown): void {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

function isAllowedLocalHostHeader(hostHeader: string | undefined, boundHost: string): boolean {
  if (!hostHeader) return false;
  const hostname = hostHeader.replace(/:\d+$/, '').toLowerCase();
  if (boundHost === '127.0.0.1' || boundHost === 'localhost' || boundHost === '::1') {
    return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]';
  }
  return true;
}

function isLoopbackLocalControlRequest(req: IncomingMessage, remotePort?: number): boolean {
  if (remotePort !== undefined && req.socket.localPort === remotePort) {
    return false;
  }
  const peer = req.socket.remoteAddress?.replace(/^::ffff:/, '');
  if (!(peer === '::1' || peer?.startsWith('127.'))) {
    return false;
  }
  return isAllowedLocalHostHeader(req.headers.host, '127.0.0.1');
}

function readJsonBody(req: IncomingMessage, maxBytes = 64 * 1024): Promise<Record<string, unknown>> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        rejectBody(new Error('Request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) {
        resolveBody({});
        return;
      }
      try {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          rejectBody(new Error('Request body must be a JSON object'));
          return;
        }
        resolveBody(parsed as Record<string, unknown>);
      } catch {
        rejectBody(new Error('Invalid JSON body'));
      }
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      rejectBody(err);
    });
  });
}

function parseIntParam(raw: string | null, defaultValue: number, min: number, max: number): number {
  if (!raw) return defaultValue;
  const n = Number(raw);
  if (!Number.isInteger(n)) return defaultValue;
  return Math.max(min, Math.min(max, n));
}

const VALID_STATUSES = new Set<TaskStatus>([
  'QUEUED',
  'RUNNING',
  'WAITING_APPROVAL',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
]);

const VALID_DECISIONS = new Set<ApprovalDecision>([
  'accept',
  'acceptForSession',
  'decline',
  'cancel',
]);

const collabModeSchema = z.enum(['codex_only', 'dsh_only', 'dual', 'remote_hybrid']);
const sshUpdateSchema = z.strictObject({
  enabled: z.boolean().optional(),
  // A switch-only update must preserve existing rules and their SHA-256 pins.
  rules: TrustedSshConfigSchema.shape.rules.removeDefault().optional(),
  pinWrapperSha256: z.boolean().optional(),
});
const modeDescriptions: Record<CollabMode, [string, string]> = {
  codex_only: ['Codex only', 'Send new tasks to Codex.'],
  dsh_only: ['DSH only', 'Send new tasks to DSH.'],
  dual: ['Dual worker', 'Use either worker. New tasks default to Codex.'],
  remote_hybrid: ['Remote hybrid', 'Default to Codex with optional DSH. Remote access follows Hub configuration.'],
};
const taskSubmissionSchema = z.object({
  projectId: z.string().trim().min(1),
  mode: z.enum(['precheck', 'readonly_research', 'execute']),
  pstack: z.string().min(1).max(128).optional(),
  prompt: z.string().trim().min(1),
  worker: z.enum(['codex', 'dsh']).optional(),
  model: z.string().trim().min(1).optional(),
  idempotencyKey: z.string().trim().min(1).optional(),
});

export interface UiApiRoutesOptions {
  pstackRegistry?: PstackRegistry;
  boundHost: string;
  remotePort?: number;
  localToken: string;
  requireUiToken: boolean;
  taskManager: TaskManager;
  sandbox: IFileSandbox;
  store?: ITaskStore;
  configPath?: string;
  remoteFastBridge?: RemoteFastBridge;
  opsRunner?: IOpsRunner;
  oauthServer?: IOAuthServer;
  remoteInfo?: {
    enabled: boolean;
    publicBaseUrl: string | null;
  };
}

export function createUiApiHandler(options: UiApiRoutesOptions) {
  const uiHtmlPath = resolveUiHtmlPath();

  return async function handleUiOrApi(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL
  ): Promise<boolean> {
    if (!isAllowedLocalHostHeader(req.headers.host, options.boundHost)) {
      writeJson(res, 403, { error: 'Forbidden Host header' });
      return true;
    }

    const pathname = url.pathname;
    const method = req.method ?? 'GET';

    if (method === 'GET' && pathname === '/') {
      res.writeHead(302, { Location: '/ui' });
      res.end();
      return true;
    }

    if (method === 'GET' && pathname === '/ui') {
      const html = readFileSync(uiHtmlPath, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'X-Frame-Options': 'DENY',
        'Content-Security-Policy': "frame-ancestors 'none'",
        'Referrer-Policy': 'no-referrer',
        'Cache-Control': 'no-store',
      });
      res.end(html);
      return true;
    }

    if (!pathname.startsWith('/api/')) {
      return false;
    }

    if (options.requireUiToken) {
      const headerToken = req.headers['x-hub-token'];
      const tokenStr = Array.isArray(headerToken) ? headerToken[0] : headerToken;
      if (!tokenStr || !constantTimeEquals(tokenStr, options.localToken)) {
        writeJson(res, 401, { error: 'Unauthorized: invalid X-Hub-Token' });
        return true;
      }
    }

    if (method === 'POST' || method === 'DELETE') {
      const xrw = req.headers['x-requested-with'];
      const xrwValue = Array.isArray(xrw) ? xrw[0] : xrw;
      if (xrwValue !== 'ai-collab-hub-ui') {
        writeJson(res, 403, { error: 'Forbidden: missing X-Requested-With: ai-collab-hub-ui' });
        return true;
      }
    }

    const workerAction = /^\/api\/workers\/([^/]+)\/([^/]+)$/.exec(pathname);
    const projectRemoval = /^\/api\/projects\/([^/]+)$/.exec(pathname);
    const workbenchRequest = (['/api/remote-fast', '/api/ssh-allowlist'].includes(pathname) && (method === 'GET' || method === 'POST'))
      || (method === 'GET' && ['/api/collab-mode', '/api/division-policy', '/api/env', '/api/pstack'].includes(pathname))
      || (method === 'POST' && (workerAction || ['/api/collab-mode', '/api/division-policy', '/api/projects', '/api/tasks', '/api/ops/npm'].includes(pathname)))
      || (method === 'DELETE' && projectRemoval);
    if (workbenchRequest) {
      // Even a custom wildcard bind must keep Workbench controls on the local machine.
      if (!isLoopbackLocalControlRequest(req, options.remotePort)) {
        writeJson(res, 403, { error: 'Workbench requires the local loopback listener' });
        return true;
      }
      const { taskManager, sandbox, configPath, store, opsRunner } = options;
      const actor = 'desktop-ui';
      let errorStatus = 500;
      try {
        if (pathname === '/api/pstack') {
          writeJson(res, 200, { pstack: options.pstackRegistry?.getSummary() ?? { available: false } });
          return true;
        }
        if (pathname === '/api/ssh-allowlist') {
          if (method === 'GET') {
            writeJson(res, 200, { trustedSsh: taskManager.getTrustedSshConfig(), projects: sandbox.listProjects() });
            return true;
          }
          errorStatus = 400;
          const { pinWrapperSha256, ...update } = sshUpdateSchema.parse(await readJsonBody(req));
          const current = taskManager.getTrustedSshConfig();
          const next = TrustedSshConfigSchema.parse({ ...current, ...update });
          for (const rule of next.rules) {
            if (update.rules || pinWrapperSha256) {
              for (const id of rule.projectIds) sandbox.getProject(id);
            }
            if (pinWrapperSha256 && rule.allowedWrapperScripts?.length) {
              const pins: Record<string, string> = {};
              for (const path of rule.allowedWrapperScripts) {
                pins[path] = await computeProjectScriptSha256(sandbox, rule.projectIds[0], path);
              }
              rule.allowedWrapperSha256 = pins;
            }
          }
          if (JSON.stringify(current) !== JSON.stringify(taskManager.getTrustedSshConfig())) {
            writeJson(res, 409, { error: 'SSH rules changed during validation. Reload the rules.' });
            return true;
          }
          errorStatus = 500;
          const trustedSsh = taskManager.setTrustedSshConfig(next, configPath, actor);
          writeJson(res, 200, { ok: true, trustedSsh });
        } else if (pathname === '/api/remote-fast') {
          const bridge = options.remoteFastBridge;
          if (!bridge) throw new Error('Remote fast unavailable');
          if (method === 'GET') {
            writeJson(res, 200, { remoteFast: await bridge.getStatus({ forceProbe: url.searchParams.get('refresh') === '1' }) });
          } else {
            errorStatus = 400;
            const update = RemoteFastUpdateSchema.parse(await readJsonBody(req));
            errorStatus = 500;
            writeJson(res, 200, { ok: true, remoteFast: await bridge.updateConfig(update, configPath, actor) });
          }
        } else if (method === 'GET' && pathname === '/api/division-policy') {
          writeJson(res, 200, { policy: taskManager.getDivisionPolicy(), presets: taskManager.listDivisionPresets(),
            syncedAgentsFiles: taskManager.getSyncedAgentsFiles() });
        } else if (method === 'GET' && pathname === '/api/collab-mode') {
          const modes = collabModeSchema.options.map(id => ({
            id, label: modeDescriptions[id][0], description: modeDescriptions[id][1],
            available: (id !== 'dual' && id !== 'dsh_only') || taskManager.hasWorker('dsh'),
          }));
          writeJson(res, 200, { collabMode: taskManager.getCollabModeState(), modes });
        } else if (pathname === '/api/env') {
          if (!opsRunner) throw new Error('Operations runner unavailable');
          writeJson(res, 200, opsRunner.getEnvSnapshot());
        } else if (method === 'DELETE' && projectRemoval) {
          errorStatus = 400;
          const projectId = ProjectConfigSchema.shape.id.parse(decodeURIComponent(projectRemoval[1]));
          if (taskManager.hasActiveTasks({ projectId })) {
            writeJson(res, 409, { error: `Project "${projectId}" has active tasks` });
            return true;
          }
          errorStatus = 500;
          const fromConfig = configPath ? removeProjectFromConfigFile(configPath, projectId) : false;
          const removed = sandbox.removeProject(projectId) || fromConfig;
          store?.appendAuditLog({ action: 'project_removed', origin: 'system', actor, projectId, detail: { removed } });
          writeJson(res, 200, { ok: true, removed, projectId });
        } else {
          errorStatus = 400;
          const body = await readJsonBody(req);
          if (pathname === '/api/division-policy') {
            const update = DivisionPolicyUpdateSchema.parse(body);
            errorStatus = 500;
            writeJson(res, 200, { ok: true, ...taskManager.setDivisionPolicy(update, actor) });
          } else if (pathname === '/api/collab-mode') {
            const mode = collabModeSchema.parse(body.mode);
            errorStatus = 409;
            writeJson(res, 200, { ok: true, collabMode: taskManager.setCollabMode(mode, actor) });
          } else if (workerAction) {
            const worker = z.enum(['codex', 'dsh']).parse(workerAction[1]);
            const action = z.enum(['start', 'stop', 'restart']).parse(workerAction[2]);
            const methodName = { start: 'startWorker', stop: 'stopWorker', restart: 'restartWorker' } as const;
            errorStatus = 409;
            const result = await taskManager[methodName[action]](worker, actor);
            writeJson(res, 200, { ok: true, result, health: taskManager.getHealthSummary() });
          } else if (pathname === '/api/tasks') {
            const input = taskSubmissionSchema.parse(body);
            const worker = input.worker ?? taskManager.getCollabModeState().defaultWorker;
            errorStatus = 409;
            const result = taskManager.submitTask({ ...input, worker, origin: 'antigravity' });
            writeJson(res, 201, { ok: true, ...result });
          } else if (pathname === '/api/projects') {
            const project = ProjectConfigSchema.parse(body);
            project.rootPath = validateProjectRootForRegistration(project.rootPath);
            const exists = sandbox.listProjects().some(p => p.id === project.id);
            errorStatus = 500;
            const created = configPath ? upsertProjectInConfigFile(configPath, project, true).created : !exists;
            const registered = sandbox.upsertProject(project);
            const persisted = Boolean(configPath);
            store?.appendAuditLog({ action: 'project_registered', origin: 'system', actor, projectId: project.id,
              detail: { created, persisted, permissionMode: project.permissionMode } });
            writeJson(res, 200, { ok: true, created, persisted, project: registered });
          } else if (pathname === '/api/ops/npm') {
            const action = z.enum(ALLOWED_NPM_ACTIONS).parse(body.action);
            errorStatus = 500;
            if (!opsRunner) throw new Error('Operations runner unavailable');
            const result = await opsRunner.runNpmAction(action);
            writeJson(res, 200, { ok: true, result });
          }
        }
      } catch (err) {
        const locked = err && typeof err === 'object' && 'code' in err && err.code === 'OP_RUNNING';
        writeJson(res, locked ? 409 : errorStatus, { error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }

    if (method === 'GET' && pathname === '/api/health') {
      const health = options.taskManager.getHealthSummary();
      const { available = false, workflowCount = 0, playbookCount = 0 } = options.pstackRegistry?.getSummary() ?? {};
      const fast = await options.remoteFastBridge?.getStatus();
      writeJson(res, 200, {
        ...health,
        pstack: { available, workflowCount, playbookCount },
        remoteFast: fast && { mode: fast.mode, effectiveExposed: fast.effectiveExposed, reason: fast.reason },
        remoteEnabled: Boolean(options.remoteInfo?.enabled),
        remotePublicUrl: options.remoteInfo?.publicBaseUrl ?? null,
        activeOAuthTokensCount: options.oauthServer ? options.oauthServer.countActiveTokens() : 0,
      });
      return true;
    }

    if (method === 'GET' && pathname === '/api/projects') {
      writeJson(res, 200, { projects: options.sandbox.listProjects() });
      return true;
    }

    if (method === 'GET' && pathname === '/api/tasks') {
      const statusParam = url.searchParams.get('status');
      const status = statusParam && VALID_STATUSES.has(statusParam as TaskStatus)
        ? (statusParam as TaskStatus)
        : undefined;
      if (statusParam && !status) {
        writeJson(res, 400, { error: `Invalid status filter: ${statusParam}` });
        return true;
      }
      const workerParam = url.searchParams.get('worker');
      const worker: WorkerKind | undefined =
        workerParam === 'codex' || workerParam === 'dsh' ? workerParam : undefined;
      if (workerParam && !worker) {
        writeJson(res, 400, { error: `Invalid worker filter: ${workerParam}` });
        return true;
      }
      const projectId = url.searchParams.get('projectId') || undefined;
      const limit = parseIntParam(url.searchParams.get('limit'), 50, 1, 200);
      const offset = parseIntParam(url.searchParams.get('offset'), 0, 0, 100_000);
      const tasks = options.taskManager.listTasks({ worker, status, projectId, limit, offset });
      writeJson(res, 200, { tasks });
      return true;
    }

    const taskMatch = /^\/api\/tasks\/([^/]+)$/.exec(pathname);
    if (method === 'GET' && taskMatch) {
      const taskId = decodeURIComponent(taskMatch[1]);
      const detail = options.taskManager.getTaskDetail(taskId);
      if (!detail) {
        writeJson(res, 404, { error: 'Task not found' });
        return true;
      }
      writeJson(res, 200, detail);
      return true;
    }

    const eventsMatch = /^\/api\/tasks\/([^/]+)\/events$/.exec(pathname);
    if (method === 'GET' && eventsMatch) {
      const taskId = decodeURIComponent(eventsMatch[1]);
      const afterSeq = parseIntParam(url.searchParams.get('afterSeq'), 0, 0, Number.MAX_SAFE_INTEGER);
      const limit = parseIntParam(url.searchParams.get('limit'), 500, 1, 1000);
      try {
        const events = options.taskManager.getTaskEvents(taskId, afterSeq, limit);
        writeJson(res, 200, { events });
      } catch (err) {
        writeJson(res, 404, { error: err instanceof Error ? err.message : 'Task not found' });
      }
      return true;
    }

    const streamMatch = /^\/api\/tasks\/([^/]+)\/stream$/.exec(pathname);
    if (method === 'GET' && streamMatch) {
      const taskId = decodeURIComponent(streamMatch[1]);
      const detail = options.taskManager.getTaskDetail(taskId);
      if (!detail) {
        writeJson(res, 404, { error: 'Task not found' });
        return true;
      }
      const afterSeq = parseIntParam(url.searchParams.get('afterSeq'), 0, 0, Number.MAX_SAFE_INTEGER);

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });

      const sendFrame = (event: string, data: unknown, id?: number) => {
        if (res.writableEnded || res.destroyed) return;
        if (id !== undefined) res.write(`id: ${id}\n`);
        res.write(`event: ${event}\n`);
        res.write(`data: ${JSON.stringify(data)}\n\n`);
      };

      const history = options.taskManager.getTaskEvents(taskId, afterSeq, 500);
      let lastSentSeq = afterSeq;
      for (const ev of history) {
        sendFrame('task_event', ev, ev.seq);
        lastSentSeq = Math.max(lastSentSeq, ev.seq);
      }
      sendFrame('task_snapshot', detail);

      const unsub = options.taskManager.subscribeTask(taskId, (msg) => {
        if (msg.kind === 'task_event') {
          if (msg.data.seq <= lastSentSeq) return;
          lastSentSeq = msg.data.seq;
          sendFrame('task_event', msg.data, msg.data.seq);
        } else if (msg.kind === 'task_snapshot') {
          sendFrame('task_snapshot', msg.data);
        } else if (msg.kind === 'approval_update') {
          sendFrame('approval_update', msg.data);
        }
      });

      const heartbeat = setInterval(() => {
        sendFrame('heartbeat', { ts: Date.now() });
      }, 15_000);

      req.on('close', () => {
        clearInterval(heartbeat);
        unsub();
      });
      return true;
    }

    const interruptMatch = /^\/api\/tasks\/([^/]+)\/interrupt$/.exec(pathname);
    if (method === 'POST' && interruptMatch) {
      if (!isLoopbackLocalControlRequest(req, options.remotePort)) {
        writeJson(res, 403, { error: 'Local control actions require the local loopback listener' });
        return true;
      }
      const taskId = decodeURIComponent(interruptMatch[1]);
      try {
        await readJsonBody(req);
        const task = await options.taskManager.interruptTask(taskId, 'desktop-ui', 'system');
        writeJson(res, 200, { ok: true, task });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const code = msg.includes('not found') ? 404 : 409;
        writeJson(res, code, { error: msg });
      }
      return true;
    }

    const decideMatch = /^\/api\/approvals\/([^/]+)\/decide$/.exec(pathname);
    if (method === 'POST' && decideMatch) {
      if (!isLoopbackLocalControlRequest(req, options.remotePort)) {
        writeJson(res, 403, { error: 'L2 approval decisions require the local loopback listener' });
        return true;
      }
      const approvalId = decodeURIComponent(decideMatch[1]);
      try {
        const body = await readJsonBody(req);
        const decision = body.decision;
        if (typeof decision !== 'string' || !VALID_DECISIONS.has(decision as ApprovalDecision)) {
          writeJson(res, 400, { error: 'Invalid decision; expected accept | acceptForSession | decline | cancel' });
          return true;
        }
        const approval = options.taskManager.decideApproval(
          approvalId,
          decision as ApprovalDecision,
          'desktop-ui'
        );
        writeJson(res, 200, { ok: true, approval });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const code = msg.includes('not found') ? 404 : 409;
        writeJson(res, code, { error: msg });
      }
      return true;
    }

    if (method === 'GET' && pathname === '/api/auto-approve') {
      if (!isLoopbackLocalControlRequest(req, options.remotePort)) {
        writeJson(res, 403, { error: 'Auto-approve controls require the local loopback listener' });
        return true;
      }
      writeJson(res, 200, { autoApprove: options.taskManager.getAutoApproveState() });
      return true;
    }

    if (method === 'POST' && pathname === '/api/auto-approve') {
      if (!isLoopbackLocalControlRequest(req, options.remotePort)) {
        writeJson(res, 403, { error: 'Auto-approve controls require the local loopback listener' });
        return true;
      }
      try {
        const body = await readJsonBody(req);
        if (typeof body.enabled !== 'boolean') {
          writeJson(res, 400, { error: 'Invalid enabled flag; expected boolean' });
          return true;
        }
        if (body.enabled && body.confirmed !== true) {
          writeJson(res, 400, {
            error: 'Explicit secondary confirmation (confirmed: true) is required to enable auto-approval',
          });
          return true;
        }
        const rawScope = body.scope;
        if (rawScope !== undefined && rawScope !== 'all' && rawScope !== 'codex' && rawScope !== 'dsh') {
          writeJson(res, 400, { error: 'Invalid scope; expected all | codex | dsh' });
          return true;
        }
        const result = options.taskManager.setAutoApprove({
          enabled: body.enabled,
          confirmed: body.confirmed === true,
          scope: rawScope as AutoApproveScope | undefined,
          approvePending: body.approvePending === true,
          actor: 'desktop-ui',
        });
        writeJson(res, 200, {
          ok: true,
          autoApprove: result.state,
          approvedPendingCount: result.approvedPendingCount,
        });
      } catch (err) {
        writeJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }

    if (method === 'POST' && pathname === '/api/oauth/revoke-all') {
      if (!isLoopbackLocalControlRequest(req, options.remotePort)) {
        writeJson(res, 403, { error: 'OAuth revocation requires the local loopback listener' });
        return true;
      }
      try {
        await readJsonBody(req);
      } catch (err) {
        writeJson(res, 400, { error: err instanceof Error ? err.message : 'Invalid JSON request body' });
        return true;
      }
      const revoked = options.oauthServer ? options.oauthServer.revokeAllTokens() : 0;
      writeJson(res, 200, { ok: true, revoked });
      return true;
    }

    writeJson(res, 404, { error: 'Not found' });
    return true;
  };
}
