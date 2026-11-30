import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { DivisionPolicy, DivisionPresetDefinition, TaskMode, WorkerKind, WorkerPolicyConfig } from '../types.js';

const ids = ['ag_frontend_codex_backend', 'ag_frontend_lead_dual_backend', 'ag_commander_dual_workers'] as const;
const modes = ['precheck', 'readonly_research', 'execute'] as const;
const owner = z.enum(['antigravity', 'codex', 'dsh', 'codex_or_dsh', 'codex_and_dsh']);
const roles = z.strictObject({
  planning: owner, frontend: owner, backend: owner, testing: owner, research: owner, precheck: owner, finalReview: owner,
});
const workerSchema = z.strictObject({
  allowedModes: z.array(z.enum(modes)),
  roleDirective: z.string().max(2000),
  forbiddenPaths: z.array(z.string().trim().min(1).max(260)).max(50),
  defaultModel: z.string().trim().min(1).max(160).optional(),
});
const policySchema = z.strictObject({
  presetId: z.enum([...ids, 'custom']), name: z.string().trim().min(1).max(120), summary: z.string().max(500),
  workersExecuteOnlyNoNextPlan: z.boolean(), requirePrecheckBeforeExecute: z.boolean(),
  antigravityDirective: z.string().max(2000), taskRoles: roles, workers: z.strictObject({ codex: workerSchema, dsh: workerSchema }),
  customInstructions: z.string().max(2000), updatedAt: z.number().int().nonnegative(), updatedBy: z.string().max(120),
});
const workerUpdate = workerSchema.partial().extend({ defaultModel: workerSchema.shape.defaultModel.nullable() });
export const DivisionPolicyUpdateSchema = policySchema.extend({
  taskRoles: roles.partial(), workers: z.strictObject({ codex: workerUpdate, dsh: workerUpdate }).partial(),
}).partial().refine(update => Object.keys(update).some(key => key !== 'updatedAt' && key !== 'updatedBy'), 'Empty policy update');
export type DivisionPolicyUpdate = z.infer<typeof DivisionPolicyUpdateSchema>;

const frontendPath = ['src/ui/index.html'];
const dualBackend = '严格按 Antigravity 给定的构建与测试方案执行后端具体编码与测试，只执行并返回结果、改动文件与测试输出，不修改前端文件，不提供推进方案。';
const allCoding = '严格按 Antigravity 的指令执行具体代码编写与测试，只执行并返回结果、改动文件与测试输出，不提供推进方案。';
const dualRoles = {
  planning: 'antigravity', frontend: 'antigravity', backend: 'codex_or_dsh', testing: 'codex_or_dsh',
  research: 'codex_or_dsh', precheck: 'codex_and_dsh', finalReview: 'antigravity',
} as const;

function worker(roleDirective: string, forbiddenPaths: string[], allowedModes: TaskMode[] = [...modes]): WorkerPolicyConfig {
  return { roleDirective, forbiddenPaths, allowedModes };
}

function preset(id: DivisionPresetDefinition['id'], name: string, summary: string, antigravityDirective: string,
  taskRoles: DivisionPolicy['taskRoles'], codex: WorkerPolicyConfig, dsh: WorkerPolicyConfig): DivisionPresetDefinition {
  return { id, name, summary, policy: {
    presetId: id, name, summary, antigravityDirective, taskRoles, workers: { codex, dsh },
    workersExecuteOnlyNoNextPlan: true, requirePrecheckBeforeExecute: false, customInstructions: '',
  } };
}

const presets = [
  preset(ids[0], 'Antigravity 前端 + Codex 后端', 'Codex 负责后端与测试，DSH 负责只读调研。',
    '负责架构规划、全部前端 UI 编写与最终验收审查；后端实现与测试派发给 Codex。',
    { ...dualRoles, backend: 'codex', testing: 'codex', research: 'dsh', precheck: 'codex' },
    worker('仅负责后端代码编写与测试验证，不得修改前端界面文件；严格按需求执行并回报事实与测试证据，不提供推进方案。', frontendPath),
    worker('按需执行只读调研与核查，返回精确路径与行号证据，不提供推进方案。', frontendPath, ['precheck', 'readonly_research'])),
  preset(ids[1], 'Antigravity 前端与方案指挥 + Codex/DSH 后端编写测试', 'Antigravity 负责前端和方案，Codex 或 DSH 执行后端编码与测试。',
    '负责前端界面编写，并主导后端架构、构建与测试方案制定；将后端具体编码与测试派发给 Codex 或 DSH 执行，最后统一审查。',
    dualRoles, worker(dualBackend, frontendPath), worker(dualBackend, frontendPath)),
  preset(ids[2], 'Antigravity 全权指挥 + Codex/DSH 具体编写测试', 'Antigravity 统筹与验收，Codex 或 DSH 执行前后端编码与测试。',
    '全权负责需求拆解、架构规划、任务编排、指令下发与最终审查，不直接做大段编码，将全部具体编写与测试工作委派给 Codex 或 DSH。',
    { ...dualRoles, frontend: 'codex_or_dsh' }, worker(allCoding, []), worker(allCoding, [])),
];

const executionRule = 'EXECUTION-ONLY OUTPUT RULE: Only execute the assigned coding/testing scope and return factual results, changed_files, and verification_output. Do NOT propose roadmap ideas, follow-up plans, or next-step recommendations; set next_suggested_action to null unless blocked by an external prerequisite.';

export function formatWorkerPolicyDirective(policy: DivisionPolicy, kind: WorkerKind): string {
  const config = policy.workers[kind];
  return [
    '[ACTIVE DIVISION OF LABOR POLICY]', config.roleDirective,
    config.forbiddenPaths.length && 'Forbidden paths: ' + config.forbiddenPaths.join(', '),
    policy.customInstructions && 'Custom instructions: ' + policy.customInstructions,
    policy.workersExecuteOnlyNoNextPlan && executionRule,
  ].filter(Boolean).join('\n');
}

function readExisting(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export function loadDivisionPolicy(policyPath?: string): DivisionPolicy {
  const data = policyPath ? readExisting(policyPath) : null;
  if (data !== null) return policySchema.parse(JSON.parse(data));
  return { ...structuredClone(presets[2].policy), updatedAt: Date.now(), updatedBy: 'system' };
}

function atomicWrite(path: string, content: string): void {
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temp, content, { flag: 'wx' });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function saveDivisionPolicy(policyPath: string, policy: DivisionPolicy): void {
  atomicWrite(policyPath, JSON.stringify(policy, null, 2) + '\n');
}

const begin = '<!-- BEGIN HUB-DIVISION-POLICY -->';
const end = '<!-- END HUB-DIVISION-POLICY -->';

function agentsText(policy: DivisionPolicy, original: string, path: string): string {
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const lines = [
    '## Active division of labor', 'Antigravity must call `collab_policy_get` (or inspect `project_list`) for the live policy before assigning work. The active assignments take precedence over static role descriptions.',
    policy.name, policy.antigravityDirective,
    ...Object.entries(policy.taskRoles).map(([role, owner]) => '- ' + role + ': ' + owner),
    ...(['codex', 'dsh'] as const).map(kind => kind + ': ' + policy.workers[kind].roleDirective),
    policy.requirePrecheckBeforeExecute && 'Antigravity must complete the assigned precheck before dispatching execute.',
    policy.customInstructions, policy.workersExecuteOnlyNoNextPlan && executionRule,
  ];
  const body = lines.filter(Boolean).join('\n').replaceAll('<!--', '&lt;!--').replaceAll('-->', '--&gt;').replace(/\r?\n/g, eol);
  const block = [begin, body, end].join(eol);
  const start = original.indexOf(begin);
  const finish = original.indexOf(end);
  if (start === -1 && finish === -1) {
    return original + (original && !original.endsWith('\n') ? eol : '') + block + eol;
  }
  if (start < 0 || finish < start || original.lastIndexOf(begin) !== start || original.lastIndexOf(end) !== finish) {
    throw new Error('Ambiguous division policy markers in ' + path);
  }
  return original.slice(0, start) + block + original.slice(finish + end.length);
}

// Prepare all mirrors before changing any file. Restore earlier mirrors if a later write fails.
function publishPolicy(policy: DivisionPolicy, paths: string[], policyPath?: string): string[] {
  const files = [...new Set(paths)].flatMap(path => {
    const original = readExisting(path);
    return original === null ? [] : [{ path, original, next: agentsText(policy, original, path) }];
  });
  const changed = [];
  try {
    for (const file of files) {
      if (file.next === file.original) continue;
      atomicWrite(file.path, file.next);
      changed.push(file);
    }
    if (policyPath) saveDivisionPolicy(policyPath, policy);
  } catch (error) {
    for (const file of changed.reverse()) {
      try {
        atomicWrite(file.path, file.original);
      } catch {
        // Best-effort rollback so remaining files can still be restored and original error surfaces.
      }
    }
    throw error;
  }
  return files.map(file => file.path);
}

export function syncDivisionPolicyToAgentsFiles(policy: DivisionPolicy, filePaths: string[]): string[] {
  return publishPolicy(policy, filePaths);
}

export interface DivisionPolicyOptions {
  policyPath?: string;
  pluginAgentsPaths?: string[];
}

export class DivisionPolicyManager {
  private active: DivisionPolicy;
  private syncedFiles: string[] = [];

  constructor(private readonly options: DivisionPolicyOptions = {}) {
    this.active = loadDivisionPolicy(options.policyPath);
  }

  getPolicy(): DivisionPolicy { return structuredClone(this.active); }
  listPresets(): DivisionPresetDefinition[] { return structuredClone(presets); }
  getSyncedFiles(): string[] { return [...this.syncedFiles]; }

  setPolicy(input: DivisionPolicyUpdate, actor: string) {
    const update = DivisionPolicyUpdateSchema.parse(input);
    const definition = presets.find(preset => preset.id === (update.presetId ?? this.active.presetId));
    const base = update.presetId && definition ? definition.policy : this.active;
    const mergeWorker = (kind: WorkerKind) => {
      const config = { ...base.workers[kind], ...update.workers?.[kind] };
      const { defaultModel, ...rest } = config;
      return defaultModel ? { ...rest, defaultModel } : rest;
    };
    const policy: DivisionPolicy = {
      ...base, ...update, taskRoles: { ...base.taskRoles, ...update.taskRoles },
      workers: { codex: mergeWorker('codex'), dsh: mergeWorker('dsh') }, updatedAt: Date.now(), updatedBy: actor,
    };
    if (!definition || !isDeepStrictEqual(policy, { ...definition.policy, updatedAt: policy.updatedAt, updatedBy: actor })) {
      policy.presetId = 'custom';
    }
    this.syncedFiles = publishPolicy(policy, this.options.pluginAgentsPaths ?? [], this.options.policyPath);
    this.active = policy;
    return { policy: this.getPolicy(), syncedAgentsFiles: this.getSyncedFiles() };
  }
}
