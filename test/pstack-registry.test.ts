import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { CodexAdapter, buildWrappedPrompt, type StartTurnInput } from '../src/codex/codex-adapter.js';
import { loadHubConfig } from '../src/config.js';
import { buildDshWrappedPrompt } from '../src/dsh/dsh-adapter.js';
import { createHubServer } from '../src/index.js';
import { createPstackRegistry, isExplicitPstackCue } from '../src/skills/pstack-registry.js';
import { SqliteTaskStore } from '../src/store/sqlite-store.js';
import type { ICodexRpcClient } from '../src/types.js';


const rootPath = resolve('skills/pstack');
const registry = createPstackRegistry({ rootPath });
const summary = registry.getSummary();

test('bundled dual-runtime skill, config defaults and bounded overrides', () => {
  const defaults = loadHubConfig({ cwd: rootPath, env: {} }).pstack;
  assert.deepEqual(defaults, { enabled: true, rootPath, maxInjectedBytes: 24000 });
  assert.deepEqual(loadHubConfig({ cwd: rootPath, env: {
    HUB_PSTACK_DIR: 'missing', HUB_PSTACK_ENABLED: 'false', HUB_PSTACK_MAX_BYTES: '4096',
  } }).pstack, { enabled: false, rootPath: join(rootPath, 'missing'), maxInjectedBytes: 4096 });
  for (const value of ['4095', '65537']) {
    assert.throws(() => loadHubConfig({ cwd: rootPath, env: { HUB_PSTACK_MAX_BYTES: value } }));
  }
  assert(!createPstackRegistry({ enabled: false }).isAvailable());
  assert(!createPstackRegistry({ rootPath: join(rootPath, 'missing') }).isAvailable());
  assert(summary.available && summary.workflowCount && summary.playbookCount);
  const skill = registry.readFile('SKILL.md').content;
  assert.match(skill, /# pstack for Codex & DSH/);
  assert.match(skill, /workersExecuteOnlyNoNextPlan/);
  const roles = JSON.parse(registry.readFile('roles.json').content);
  assert.deepEqual(roles.runtimes, ['codex', 'dsh']);
  assert.equal(roles.hub_integration, true);
  assert.equal(roles.reasoning_effort, 'inherit');
  assert.match(registry.readFile('runtime.md').content, /AI Collab Hub.*DSH/);
  for (const name of [...summary.workflows, ...summary.playbooks]) {
    const path = registry.route({ workflow: name }).at(-1)!;
    const head = registry.readFile(path).content.split('\n').slice(0, 3).join('\n');
    assert.match(head, /Codex & DSH/);
    assert.doesNotMatch(head, /\[Codex (?:execution rules|contract)\]/);
  }
});

test('route parity with Python for names, aliases, priorities, cues and fallback', () => {
  const queries = [...summary.workflows, ...summary.playbooks, '', '帮助', '设置', 'review', 'code-review',
    '/pstack:perf', '$pstack debug', '修复登录崩溃', '交接', 'review the diff', 'fix latency', '重构',
    'please refactor', '状态图', '对比两个设计', '测试驱动', '更新 README', 'how does it work', '新增功能', 'unknown'];
  const expected = JSON.parse(execFileSync('python', ['-B', '-c',
    'import json,sys,route; print(json.dumps([[f.relative_to(route.ROOT).as_posix() for f in route.route(q)] for q in sys.argv[1:]]))',
    ...queries], { cwd: rootPath, encoding: 'utf8', windowsHide: true }));
  assert.deepEqual(queries.map(query => registry.route({ query })), expected);
});

test('ordinary prompts stay unchanged and both wrappers honor bounded skill directives', () => {
  for (const prompt of ['fix a bug', 'pstack', '$pstacked', 'poteto-modeled', '/pstack']) {
    assert(!isExplicitPstackCue(prompt));
    assert.equal(registry.buildWorkerSkillDirective({ worker: 'codex', mode: 'execute', prompt }), undefined);
  }
  const small = createPstackRegistry({ rootPath, maxInjectedBytes: 4096 });
  for (const worker of ['codex', 'dsh'] as const) {
    const wrap = worker === 'codex' ? buildWrappedPrompt : buildDshWrappedPrompt;
    assert(!wrap('execute', 'ordinary').includes('pstack'));
    for (const mode of ['precheck', 'readonly_research', 'execute'] as const) {
      for (const [prompt, pstack] of [['ordinary', 'bug-fix'], ['修复登录崩溃', 'auto'], ['$pstack debug'], ['/pstack:bug-fix']]) {
        const directive = small.buildWorkerSkillDirective({ worker, mode, prompt, pstack });
        assert(directive && Buffer.byteLength(directive) <= 4096);
        assert(!directive.includes('\uFFFD'));
        const wrapped = wrap(mode, prompt, undefined, directive);
        assert.match(wrapped, /playbooks\/bug-fix.md/);
        assert.match(wrapped, worker === 'dsh' ? /DSH strict single-JSON/ : /Codex outputSchema/);
        assert(wrapped.includes('Hub mode ' + mode + (mode === 'execute' ? ' — scoped' : ' — strictly read-only')));
      }
    }
  }
  assert(isExplicitPstackCue('use poteto-mode'));
});

test('document reads reject traversal, absolute paths, unlisted files, junctions and hard links', t => {
  for (const path of ['../SKILL.md', 'roles/../SKILL.md', join(rootPath, 'SKILL.md'), '/etc/passwd',
    'route.py', 'agents/openai.yaml', 'roles/x.md:stream', 'workflows\\..\\SKILL.md', 'LICENSE']) {
    assert.throws(() => registry.readFile(path));
  }
  const dir = mkdtempSync(join(tmpdir(), 'pstack-docs-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'root');
  mkdirSync(join(root, 'workflows/poteto-mode'), { recursive: true });
  mkdirSync(join(root, 'roles'));
  writeFileSync(join(root, 'SKILL.md'), 'skill');
  writeFileSync(join(root, 'workflows/poteto-mode/guide.md'), 'guide');
  writeFileSync(join(dir, 'outside.md'), 'private');
  symlinkSync(dir, join(root, 'roles/escape'), 'junction');
  linkSync(join(dir, 'outside.md'), join(root, 'roles/link.md'));
  const isolated = createPstackRegistry({ rootPath: root });
  assert(isolated.isAvailable());
  assert.throws(() => isolated.readFile('roles/escape/outside.md'));
  assert.throws(() => isolated.readFile('roles/link.md'));
});

test('local and remote MCP expose audited reads and forward workflow selection to both workers', async t => {
  const config = loadHubConfig({ cwd: rootPath, env: {} });
  config.port = 0;
  config.projects = [{ id: 'demo', name: 'Demo', rootPath, permissionMode: 'codex_work', docsSubdir: 'docs' }];
  Object.assign(config.remote, { enabled: true, port: 0, allowRemoteDsh: true, publicBaseUrl: 'https://hub.example.test' });
  const store = new SqliteTaskStore(':memory:');
  const received: string[] = [];
  const subscribe = () => () => {};
  let thread = 0;
  const rpc: ICodexRpcClient = {
    start: async () => ({ userAgent: 'test', platformFamily: 'windows', platformOs: 'windows', raw: {} }),
    stop: async () => {}, isRunning: () => true,
    getTransportInfo: () => ({ transport: 'stdio', wsUrl: null, wsTokenEnvVar: null, wsToken: null }),
    async request<T>(method: string, params?: unknown): Promise<T> {
      if (method === 'thread/start') return { thread: { id: 'test-' + ++thread } } as T;
      if (method === 'turn/start') {
        received.push((params as { input: { text: string }[] }).input[0].text);
        return { turn: { id: 'turn-' + thread } } as T;
      }
      return {} as T;
    },
    notify() {}, respondToServerRequest() {}, rejectServerRequest() {},
    onNotification: subscribe, onServerRequest: subscribe, onExit: subscribe,
  };
  class TestDsh extends CodexAdapter {
    override readonly workerKind = 'dsh' as const;
    override async startTurn(input: StartTurnInput) {
      received.push(buildDshWrappedPrompt(input.mode, input.prompt, input.policyDirective, input.skillDirective));
      return { turnId: 'dsh-' + thread };
    }
  }
  const hub = createHubServer({
    config, store, rpcClient: rpc, dshAdapter: new TestDsh(rpc, config.codex), requireUiToken: false,
    oauthServer: {
      handleHttpRequest: async () => false,
      verifyAccessToken: header => header === 'Bearer remote-test'
        ? { tokenId: 'test', clientId: 'test', scope: 'mcp:tools', resource: null, expiresAt: Date.now() + 60000 } : null,
      buildWwwAuthenticateHeader: () => 'Bearer', revokeAllTokens: () => 0, countActiveTokens: () => 1, close() {},
    },
  });
  await hub.start();
  t.after(() => hub.stop());
  assert.deepEqual((await (await fetch(hub.url + '/api/pstack')).json()).pstack, summary);
  assert.deepEqual((await (await fetch(hub.url + '/api/health')).json()).pstack, {
    available: true, workflowCount: summary.workflowCount, playbookCount: summary.playbookCount,
  });
  for (const [url, token, origin] of [[hub.mcpLocalUrl, config.localToken, 'antigravity'],
    [hub.remoteMcpUrl!, 'remote-test', 'gemini_app']]) {
    const client = new Client({ name: 'pstack-test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: 'Bearer ' + token } },
    }));
    try {
      const { tools } = await client.listTools();
      for (const name of ['pstack_route', 'pstack_read']) {
        assert.deepEqual(tools.find(tool => tool.name === name)?.annotations, {
          readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
        });
      }
      const call = async (name: string, args: Record<string, unknown>) => {
        const result = CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));
        const first = result.content[0];
        assert(first.type === 'text' && !result.isError, JSON.stringify(result));
        return JSON.parse(first.text);
      };
      const route = await call('pstack_route', { query: '修复登录崩溃', includeCatalog: true });
      assert.deepEqual(route.matchedFiles, registry.route({ workflow: 'bug-fix' }));
      assert.match(route.catalog, /Codex & DSH/);
      assert.match((await call('pstack_read', { path: route.matchedFiles[1] })).content, /Codex & DSH/);
      assert((await client.callTool({ name: 'pstack_read', arguments: { path: '../SKILL.md' } })).isError);
      const logs = store.listAuditLogs().filter(log => log.origin === origin && log.action.startsWith('pstack_'));
      assert.deepEqual(logs.map(log => log.action).sort(), ['pstack_read', 'pstack_read', 'pstack_route']);
      for (const worker of ['codex', 'dsh']) {
        assert(tools.find(tool => tool.name === worker + '_followup')?.inputSchema.properties?.pstack);
        const before = received.length;
        await call(worker + '_submit', {
          projectId: 'demo', mode: 'precheck', prompt: 'inspect ' + origin, pstack: 'bug-fix',
        });
        assert.equal(received.length, before + 1);
        assert.match(received[before], /playbooks\/bug-fix.md/);
        assert.match(received[before], worker === 'dsh' ? /DSH strict single-JSON/ : /Codex outputSchema/);
      }
    } finally {
      await client.close();
    }
  }
});
