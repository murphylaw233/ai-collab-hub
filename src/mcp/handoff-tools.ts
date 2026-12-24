import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { computeContextUsage, type TaskManager } from '../orchestrator/task-manager.js';
import type { ClientOrigin, IFileSandbox, ITaskStore } from '../types.js';
import { READ_ONLY_ANNOTATIONS } from './pstack-tools.js';

const action = 'project_handoff_snapshot';

async function readHandoff(sandbox: IFileSandbox, projectId: string, path: string, maxBytes: number) {
  try {
    const doc = await sandbox.readLines(projectId, path, 1, 400, { maxBytes });
    return { path, exists: true, content: doc.content, truncated: doc.truncated || doc.totalLines > 400 };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
    return { path, exists: false, content: null, truncated: false };
  }
}

export function registerHandoffTools(server: McpServer, {
  taskManager, sandbox, store, origin, monitorUrl,
}: {
  taskManager: TaskManager;
  sandbox: IFileSandbox;
  store?: ITaskStore;
  origin: ClientOrigin;
  monitorUrl: string;
}) {
  if (!store) return;
  const auditedInput = z.strictObject({
    projectId: z.string().min(1),
    recentTaskLimit: z.number().int().min(0).max(10).default(3),
    handoffMaxBytes: z.number().int().min(256).max(8192).default(2400),
    includeGit: z.boolean().default(true),
    handoffPath: z.string().min(1).max(256).optional(),
  }).refine(input => {
    const id = input?.projectId;
    try {
      store.appendAuditLog({ origin, actor: origin, action,
        projectId: typeof id === 'string' && id ? id : null, detail: {} });
      return true;
    } catch {
      return false;
    }
  }, { when: () => true, message: 'Handoff call could not be audited' });

  server.registerTool(action, {
    description: 'Resume a project with its handoff note, Git status, recent task summaries and pending approvals.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: auditedInput,
  }, async ({ projectId, recentTaskLimit, handoffMaxBytes, includeGit, handoffPath }) => {
    const { id, name, permissionMode, docsSubdir } = sandbox.getProject(projectId);
    const path = handoffPath ?? (docsSubdir || 'docs') + '/HANDOFF.md';
    const handoffDoc = await readHandoff(sandbox, projectId, path, handoffMaxBytes);
    if (includeGit && !sandbox.gitStatusSnapshot) throw new Error('Git status snapshot unavailable');
    const git = includeGit ? await sandbox.gitStatusSnapshot!(projectId, {
      maxStatusEntries: 30, includeUntracked: true,
    }) : null;
    const policy = taskManager.getDivisionPolicy();
    const recentTasks = store.listTasks({ projectId, limit: recentTaskLimit }).map(task => {
      const report = task.structuredReport;
      return {
        taskId: task.id, worker: task.worker, mode: task.mode, status: task.status,
        turnCount: task.turnCount, verdict: report?.verdict ?? null,
        summary: report?.summary.slice(0, 240) ?? null,
        changedFiles: report?.changed_files.slice(0, 15) ?? [],
        risks: report?.risks_or_disagreements.slice(0, 5).map(risk => risk.slice(0, 160)) ?? [],
        lastError: task.lastError?.slice(0, 200) ?? null,
        contextPressure: computeContextUsage(task.tokenUsageJson).pressure,
        resumeCommand: taskManager.formatTaskResumeCommand(task), updatedAt: task.updatedAt,
      };
    });
    const pendingApprovals = [];
    for (const { id, taskId, kind, status, summary, command, cwd } of store.listPendingApprovals()) {
      if (status !== 'PENDING' || store.getTask(taskId)?.projectId !== projectId) continue;
      pendingApprovals.push({ id, taskId, kind, summary, command, cwd });
      if (pendingApprovals.length === 20) break;
    }
    return { content: [{ type: 'text', text: JSON.stringify({
      project: { id, name, permissionMode, docsSubdir },
      activeDivisionPolicy: {
        presetId: policy.presetId, name: policy.name,
        workersExecuteOnlyNoNextPlan: policy.workersExecuteOnlyNoNextPlan, taskRoles: policy.taskRoles,
      },
      handoffDoc, git, recentTasks, pendingApprovals, monitorUrl,
    }) }] };
  });
}
