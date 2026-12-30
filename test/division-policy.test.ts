import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { loadHubConfig } from '../src/config.js';
import { createHubServer } from '../src/index.js';
import { createSqliteTaskStore } from '../src/store/sqlite-store.js';
import { DshAdapter } from '../src/dsh/dsh-adapter.js';
import type { ICodexRpcClient } from '../src/types.js';

const single = 'ag_frontend_codex_backend';
const dual = 'ag_frontend_lead_dual_backend';
const commander = 'ag_commander_dual_workers';
const begin = '<!-- BEGIN HUB-DIVISION-POLICY -->';
const end = '<!-- END HUB-DIVISION-POLICY -->';
const executionRule = 'EXECUTION-ONLY OUTPUT RULE: Only execute the assigned coding/testing scope and return factual results, changed_files, and verification_output. Do NOT propose roadmap ideas, follow-up plans, or next-step recommendations; set next_suggested_action to null unless blocked by an external prerequisite.';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hub-policy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const agents = join(root, 'AGENTS.md');
  const policyPath = join(root, 'division-policy.json');
  const configPath = join(root, 'hub.json');
  writeFileSync(configPath, JSON.stringify({ localToken: 'policy-test-token', projects: [
    { id: 'demo', name: 'Demo', rootPath: root, docsSubdir: 'docs', permissionMode: 'codex_work' },
  ] }));
  const config = loadHubConfig({ configPath, env: {} });
  config.port = 0;
  config.dbPath = ':memory:';
  config.remote.enabled = false;
  const calls: { method: string; params: Record<string, any> }[] = [];
  const rpc: ICodexRpcClient = {
    start: async () => ({ raw: {}, userAgent: null, platformFamily: null, platformOs: null }),
    stop: async () => {}, isRunning: () => true,
    getTransportInfo: () => ({ transport: 'stdio', wsUrl: null, wsTokenEnvVar: null, wsToken: null }),
    request: async <T>(method: string, params: Record<string, any> = {}) => {
      calls.push({ method, params });
      const responses: Record<string, unknown> = {
        'thread/start': { thread: { id: 'codex-thread' } }, 'turn/start': { turn: { id: 'codex-turn' } },
        'session/new': { sessionId: 'dsh-session', configOptions: [] }, 'session/prompt': { stopReason: 'end_turn' },
      };
      return (responses[method] ?? {}) as T;
    },
    notify() {}, respondToServerRequest() {}, rejectServerRequest() {},
    onNotification: () => () => {}, onExit: () => () => {}, onServerRequest: () => () => {},
  };
  function open() {
    const store = createSqliteTaskStore(':memory:');
    const hub = createHubServer({ config, store, rpcClient: rpc,
      dshAdapter: new DshAdapter(config.dsh!, () => rpc),
      divisionPolicyOptions: { pluginAgentsPaths: [agents, join(root, 'missing.md')] } });
    t.after(() => hub.stop());
    return { hub, store };
  }
  return { ...open(), open, agents, policyPath, root, calls, config };
}

test('Workbench reads the default, validates updates and persists complete custom policies across restart', async t => {
  const { hub, store, open, agents, policyPath, root } = fixture(t);
  await hub.start();
  const url = hub.url + '/api/division-policy';
  const post = (body: unknown, header = true) => fetch(url, { method: 'POST', body: JSON.stringify(body),
    headers: header ? { 'X-Requested-With': 'ai-collab-hub-ui' } : {} });
  const response = await fetch(url);
  assert.equal(response.status, 200);
  const initial = await response.json();
  assert.equal(initial.policy.presetId, commander);
  assert.deepEqual(initial.presets.map((p: { id: string }) => p.id), [single, dual, commander]);
  for (const preset of initial.presets) {
    const { policy } = preset;
    assert.equal(policy.presetId, preset.id);
    assert.equal(policy.workersExecuteOnlyNoNextPlan, true);
    assert.deepEqual(policy.taskRoles, {
      planning: 'antigravity', finalReview: 'antigravity', frontend: preset.id === commander ? 'codex_or_dsh' : 'antigravity',
      backend: preset.id === single ? 'codex' : 'codex_or_dsh', testing: preset.id === single ? 'codex' : 'codex_or_dsh',
      research: preset.id === single ? 'dsh' : 'codex_or_dsh', precheck: preset.id === single ? 'codex' : 'codex_and_dsh',
    });
    for (const worker of ['codex', 'dsh']) {
      assert.deepEqual(policy.workers[worker].forbiddenPaths, preset.id === commander ? [] : ['src/ui/index.html']);
      assert.deepEqual(policy.workers[worker].allowedModes, preset.id === single && worker === 'dsh'
        ? ['precheck', 'readonly_research'] : ['precheck', 'readonly_research', 'execute']);
      assert.match(policy.workers[worker].roleDirective, /不提供推进方案/);
    }
  }
  assert.equal((await post({ presetId: single }, false)).status, 403);
  for (const invalid of [{ presetId: 'missing' }, { taskRoles: { testing: 'nobody' } },
    { workers: { dsh: { allowedModes: ['invalid'] } } }, { typo: true }]) {
    assert.equal((await post(invalid)).status, 400);
  }
  writeFileSync(agents, '# Manual\r\n');
  const reset = await (await post({ presetId: single })).json();
  assert.deepEqual(reset.syncedAgentsFiles, [agents]);
  assert.equal(reset.policy.presetId, single);
  assert.ok(readFileSync(agents, 'utf8').startsWith('# Manual\r\n'));
  writeFileSync(agents, 'before $&\r\n' + begin + '\r\nold\r\n' + end + '\r\nafter\r\n');
  const { policy, ok } = await (await post({ taskRoles: { backend: 'dsh' }, antigravityDirective: 'Coordinate $&',
    workers: { dsh: { forbiddenPaths: ['web/'], roleDirective: 'Inspect API' } } })).json();
  assert.equal(ok, true);
  assert.equal(policy.presetId, 'custom');
  assert.equal(policy.updatedBy, 'desktop-ui');
  assert.equal(policy.taskRoles.backend, 'dsh');
  assert.equal(policy.taskRoles.testing, 'codex');
  assert.deepEqual(policy.workers.dsh, { ...reset.policy.workers.dsh, forbiddenPaths: ['web/'], roleDirective: 'Inspect API' });
  assert.deepEqual(JSON.parse(readFileSync(policyPath, 'utf8')), policy);
  assert.deepEqual(readdirSync(root).sort(), ['AGENTS.md', 'division-policy.json', 'hub.json']);
  const content = readFileSync(agents, 'utf8');
  assert.ok(content.startsWith('before $&\r\n' + begin));
  assert.ok(content.endsWith(end + '\r\nafter\r\n'));
  assert.match(content, /Coordinate \$&/);
  assert.match(content, /collab_policy_get/);
  assert.equal(content.split(begin).length, 2);
  assert.deepEqual(open().hub.taskManager.getDivisionPolicy(), policy);
  assert.equal(store.listAuditLogs().filter(log => log.action === 'division_policy_updated').length, 2);
  // An existing hard link retains the old bytes only when the update replaces the file.
  const prior = join(root, 'previous.json');
  linkSync(policyPath, prior);
  const dualRes = await (await post({ presetId: dual })).json();
  assert.equal(dualRes.policy.presetId, dual);
  const restored = await (await post({ presetId: commander })).json();
  assert.deepEqual(JSON.parse(readFileSync(prior, 'utf8')), policy);
  assert.deepEqual(restored.policy.workers, initial.policy.workers);
  assert.deepEqual(restored.policy.taskRoles, initial.policy.taskRoles);
  assert.equal((await (await fetch(hub.url + '/api/health')).json()).divisionPolicy.presetId, commander);
});

test('local MCP returns the live policy and project_list returns its compact summary', async t => {
  const { hub, config } = fixture(t);
  await hub.start();
  const client = new Client({ name: 'policy-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(hub.mcpLocalUrl), {
    requestInit: { headers: { Authorization: 'Bearer ' + config.localToken } },
  }));
  t.after(() => client.close());
  assert.ok((await client.listTools()).tools.some(tool => tool.name === 'collab_policy_get' && tool.annotations?.readOnlyHint));
  async function call(name: string) {
    const result = CallToolResultSchema.parse(await client.callTool({ name, arguments: {} }));
    assert.equal(result.content[0].type, 'text');
    return JSON.parse(result.content[0].text);
  }
  hub.taskManager.setDivisionPolicy({ presetId: commander }, 'test');
  const { policy, presets } = await call('collab_policy_get');
  assert.deepEqual(policy, hub.taskManager.getDivisionPolicy());
  assert.deepEqual(presets.map(Object.keys), Array(3).fill(['id', 'name', 'summary']));
  const { projects, activeDivisionPolicy } = await call('project_list');
  assert.equal(projects[0].id, 'demo');
  const keys = ['presetId', 'name', 'summary', 'taskRoles', 'antigravityDirective',
    'requirePrecheckBeforeExecute', 'workersExecuteOnlyNoNextPlan'] as const;
  assert.deepEqual(activeDivisionPolicy, Object.fromEntries(keys.map(key => [key, policy[key]])));
});

test('a failed policy rename restores the manual rules and leaves the active policy and audit intact', t => {
  const { hub, agents, policyPath, store, root } = fixture(t);
  const manager = hub.taskManager;
  const initial = manager.getDivisionPolicy();
  const manual = 'Manual rules without a trailing newline';
  writeFileSync(agents, manual);
  mkdirSync(policyPath);
  assert.throws(() => manager.setDivisionPolicy({ presetId: single }, 'test'));
  assert.equal(readFileSync(agents, 'utf8'), manual);
  assert.deepEqual(manager.getDivisionPolicy(), initial);
  assert.deepEqual(manager.getSyncedAgentsFiles(), []);
  assert.deepEqual(store.listAuditLogs(), []);
  assert.ok(readdirSync(root).every(name => !name.endsWith('.tmp')));
});

test('full policy edits retain server-owned metadata and detached reads cannot modify live state', t => {
  const { hub } = fixture(t);
  const manager = hub.taskManager;
  const draft = manager.getDivisionPolicy();
  draft.workers.codex.allowedModes = [];
  draft.workersExecuteOnlyNoNextPlan = false;
  draft.updatedBy = 'stale';
  draft.updatedAt = 1;
  assert.ok(manager.getDivisionPolicy().workers.codex.allowedModes.includes('execute'));
  const { policy } = manager.setDivisionPolicy(draft, 'operator');
  assert.equal(policy.presetId, 'custom');
  assert.deepEqual(policy.workers.codex.allowedModes, []);
  assert.equal(policy.workersExecuteOnlyNoNextPlan, false);
  assert.equal(policy.updatedBy, 'operator');
  assert.ok(policy.updatedAt > 1);
  manager.setDivisionPolicy({ workers: { codex: { defaultModel: 'example' } } }, 'operator');
  manager.setDivisionPolicy({ workers: { codex: { defaultModel: null } } }, 'operator');
  assert.equal(manager.getDivisionPolicy().workers.codex.defaultModel, undefined);
});

test('worker admission and follow-ups use the active policy, with directives in both outgoing transport prompts', async t => {
  const { hub, calls } = fixture(t);
  const manager = hub.taskManager;
  const base = { projectId: 'demo', origin: 'antigravity', prompt: 'Check build', mode: 'execute' } as const;
  manager.setDivisionPolicy({ presetId: single }, 'test');
  assert.throws(() => manager.submitTask({ ...base, worker: 'dsh' }), /dsh.*Antigravity 前端 \+ Codex 后端/);
  const { task } = manager.submitTask({ ...base, worker: 'dsh', mode: 'readonly_research' });
  await manager.waitTask(task.id);
  const follow = { origin: base.origin, taskId: task.id, mode: base.mode, prompt: 'Follow up' };
  assert.throws(() => manager.followupTask(follow), /dsh.*Antigravity 前端 \+ Codex 后端/);
  manager.setDivisionPolicy({ presetId: dual, workers: { codex: { defaultModel: 'codex-policy' },
    dsh: { defaultModel: 'dsh-policy' } }, customInstructions: 'Trace the build' }, 'test');
  manager.followupTask({ ...follow, model: 'dsh-override' });
  await manager.waitTask(task.id);
  const dsh = manager.submitTask({ ...base, worker: 'dsh' });
  await manager.waitTask(dsh.task.id);
  manager.submitTask({ ...base, worker: 'codex' });
  await new Promise(resolve => setImmediate(resolve));
  const codex = calls.find(call => call.method === 'turn/start')?.params;
  assert.equal(codex?.model, 'codex-policy');
  const dshPrompts = calls.filter(call => call.method === 'session/prompt');
  assert.equal(dshPrompts.length, 3);
  for (const expected of ['dsh-override', 'dsh-policy']) {
    assert.ok(calls.some(call => call.method === 'session/set_config_option' && call.params.value === expected));
  }
  for (const prompt of [codex.input[0].text, ...dshPrompts.slice(1).map(call => call.params.prompt[0].text)]) {
    const [header, user] = prompt.split('USER TASK:');
    assert.ok(user.trim());
    for (const part of ['[ACTIVE DIVISION OF LABOR POLICY]', 'src/ui/index.html', 'Trace the build', executionRule]) {
      assert.ok(header.includes(part), part);
    }
  }
});

test('setup merges only the last complete policy and stays idempotent', async () => {
  const script = '../scripts/setup-local.mjs';
  const { mergeAgents } = await import(script);
  const begin = '<!-- BEGIN HUB-DIVISION-POLICY -->';
  const end = '<!-- END HUB-DIVISION-POLICY -->';
  const old = [begin, 'old', end].join('\n');
  const live = [begin, 'live', end].join('\n');
  const source = 'rules\r\n' + old + '\r\n';
  const merged = mergeAgents(source, [old, begin, live, begin].join('\n'));
  assert.equal(merged, 'rules\r\n\r\n' + live.replaceAll('\n', '\r\n') + '\r\n');
  assert.equal(mergeAgents(source, merged), merged);
  assert.equal(mergeAgents(source, ''), 'rules\r\n');
});
