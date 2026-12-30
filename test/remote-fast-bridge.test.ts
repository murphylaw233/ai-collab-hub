import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { loadHubConfig } from '../src/config.js';
import { createHubServer } from '../src/index.js';
import { createRemoteFastBridge } from '../src/mcp/remote-fast-bridge.js';
import { FileSandbox } from '../src/sandbox/file-sandbox.js';
import { SqliteTaskStore } from '../src/store/sqlite-store.js';

async function fixture(t: TestContext) {
  const parent = await mkdtemp(join(tmpdir(), 'fast-sandbox-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, 'project');
  const configPath = join(parent, 'hub.json');
  await mkdir(root);
  await writeFile(configPath, JSON.stringify({
    projects: [{ id: 'p', name: 'Sandbox', rootPath: root }],
    remote: { fastServerScript: process.execPath, ownerPassphrase: 'preserve-secret' }, custom: 42,
  }));
  const config = loadHubConfig({ configPath, env: {} });
  const sandbox = new FileSandbox(config.projects);
  const store = new SqliteTaskStore(':memory:');
  return { root, parent, configPath, config, store, sandbox };
}

test('modes, probe cache, forced refresh, script availability and strict config overrides', async t => {
  const { store, sandbox, config, configPath } = await fixture(t);
  t.after(() => store.close());
  const bridge = createRemoteFastBridge({ config: config.remote, sandbox, store });
  assert.equal((await bridge.getStatus()).reason, 'disabled');
  assert.equal((await bridge.updateConfig({ mode: 'on' })).reason, 'forced_on');
  assert.equal((await bridge.updateConfig({ mode: 'auto' })).reason, 'auto_no_probe_url');
  const server = createServer((_, res) => res.writeHead(401).end()).listen(0, '127.0.0.1');
  t.after(() => { server.close(); });
  await once(server, 'listening');
  const addr = server.address();
  assert(addr && typeof addr === 'object');
  const conflictProbeUrl = 'http://localhost:' + addr.port + '/probe';
  assert.equal((await bridge.updateConfig({ conflictProbeUrl })).reason, 'conflict_detected');
  await new Promise<void>(resolve => server.close(() => resolve()));
  assert.equal(await bridge.shouldExpose(), false);
  assert.equal((await bridge.getStatus({ forceProbe: true })).reason, 'auto_no_conflict');
  assert.equal(await bridge.shouldExpose(), true);
  const missing = loadHubConfig({ configPath, env: {
    HUB_REMOTE_FAST_SCRIPT: configPath + '.missing', HUB_REMOTE_FAST_READONLY_MODE: 'auto',
    HUB_REMOTE_FAST_CONFLICT_PROBE_URL: conflictProbeUrl,
  } });
  assert.equal(missing.remote.fastConflictProbeUrl, conflictProbeUrl);
  const empty = createRemoteFastBridge({ config: missing.remote, sandbox, store });
  assert.equal((await empty.getStatus()).reason, 'script_missing');
  assert.equal((await empty.updateConfig({ mode: 'on' })).reason, 'script_missing');
  for (const url of ['http://example.org:80', 'https://localhost:80', 'http://127.1:80',
    'http://localhost:80@evil.com', 'http://127.0.0.1.evil:80', 'http://localhost:99999']) {
    assert.throws(() => loadHubConfig({ configPath, env: { HUB_REMOTE_FAST_CONFLICT_PROBE_URL: url } }));
  }
});

test('sandbox search excludes credentials, links and parent Git data, validates all files before delegation', async t => {
  const { root, parent, config, store, sandbox } = await fixture(t);
  execFileSync('git', ['init', '-q', '--template='], { cwd: parent });
  await writeFile(join(parent, 'outside.txt'), 'marker SECRET_PARENT');
  execFileSync('git', ['add', 'outside.txt'], { cwd: parent });
  await mkdir(join(root, 'src'));
  await mkdir(join(root, '.git'));
  await writeFile(join(root, 'src', 'ok.ts'), 'first\nmarker public\nlast');
  for (const file of ['credentials.json', '.env', 'auth.json', 'id_rsa.pub', 'cert.pem', '.git/config']) {
    await writeFile(join(root, file), 'marker SECRET_FILE');
  }
  await writeFile(join(root, 'binary'), 'marker SECRET_BINARY\0');
  await writeFile(join(root, 'large'), 'marker SECRET_BIG' + 'x'.repeat(1024 * 1024));
  await symlink(parent, join(root, 'escape'), 'junction');
  await link(join(parent, 'outside.txt'), join(root, 'hard'));
  const calls: Record<string, unknown>[] = [];
  config.remote.fastReadOnlyMode = 'on';
  const bridge = createRemoteFastBridge({ config: config.remote, store, sandbox, invoker: async (name, args) => {
    calls.push({ name, ...args });
    return { content: [{ type: 'text', text: 'ok' }] };
  } });
  const server = new McpServer({ name: 'test', version: '1' });
  bridge.registerTools(server, 'gemini_app');
  const client = new Client({ name: 'caller', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), server.connect(b)]);
  t.after(async () => { await client.close(); await bridge.close(); store.close(); });
  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: { projectId: 'p', ...args } });
  const batch = (query: object) => call('fast_batch_search', { queries: [query] });
  const originalResolve = sandbox.resolveSafePath.bind(sandbox);
  let active = 0;
  let peak = 0;
  sandbox.resolveSafePath = async (id, path) => {
    peak = Math.max(peak, ++active);
    try { return await originalResolve(id, path); }
    finally { active--; }
  };
  const bounded = await call('fast_batch_search', {
    queries: Array.from({ length: 12 }, () => ({ type: 'text', path: 'src/ok.ts', pattern: 'marker' })),
  });
  sandbox.resolveSafePath = originalResolve;
  assert.ok(!bounded.isError);
  assert.ok(peak > 0 && peak <= 4);
  assert.match(JSON.stringify(bounded), /#12/);
  const result = await batch({ type: 'text', path: '.', pattern: 'marker' });
  assert.match(JSON.stringify(result), /marker public/);
  assert.doesNotMatch(JSON.stringify(result), /SECRET|credentials\.json|\.env|outside\.txt/);
  for (const query of [
    { type: 'git', pattern: 'diff --cached' }, { type: 'text', pattern: 'marker', path: '../outside.txt' },
    { type: 'text', pattern: 'marker', path: 'escape' }, { type: 'glob', pattern: '../*' },
    { type: 'regex', pattern: '[' }, { type: 'text', pattern: 'marker', glob: 'C:/outside/*' },
  ]) assert.equal((await batch(query)).isError, true);
  const multi = await call('fast_batch_search', { maxChars: 500, queries: [
    { type: 'regex', pattern: '^MARK', caseSensitive: false, contextLines: 1, glob: '**/*.ts' },
    { type: 'glob', pattern: '*.ts', sortBy: 'mtime', outputMode: 'count' },
    { type: 'fuzzy', pattern: 'sokt', outputMode: 'files_with_matches' },
  ] });
  assert.match(JSON.stringify(multi), /first.*public.*last.*ok.ts: 1.*ok.ts/);
  await writeFile(join(root, 'slow.txt'), 'a'.repeat(10000) + '!');
  assert.equal((await batch({ type: 'regex', pattern: '(a+)+$', path: 'slow.txt' })).isError, true);
  for (const file of ['credentials.json', '.env', '.git/config', '../outside.txt', '/absolute', 'C:\\outside',
    'escape/outside.txt', 'hard', 'src', '.']) {
    assert.equal((await call('fast_quick_outline', { paths: ['src/ok.ts', file] })).isError, true);
    for (const args of [{ outlines: [file] }, { slices: [{ path: file, ranges: [[1, 2]] }] }, { lineRanges: [file + ':1-2'] }]) {
      assert.equal((await call('fast_read_slices', args)).isError, true);
    }
  }
  assert.equal((await call('fast_quick_outline', { cwd: parent, paths: ['src/ok.ts'] })).isError, true);
  assert.equal(calls.length, 0);
  assert.ok(!(await call('fast_quick_outline', { paths: ['./src/ok.ts'] })).isError);
  assert.ok(!(await call('fast_read_slices', { lineRanges: ['src/ok.ts:1-2'] })).isError);
  assert.deepEqual(calls[0], { name: 'quick_outline', cwd: await realpath(root), paths: ['src/ok.ts'], maxChars: 8500 });
  assert.deepEqual(calls[1].lineRanges, ['src/ok.ts:1-2']);
  assert.ok(store.listAuditLogs().length >= 50);
  bridge.shouldExpose = async () => { await bridge.close(); return true; };
  assert.equal((await call('fast_quick_outline', { paths: ['src/ok.ts'] })).isError, true);
  assert.equal(calls.length, 2);
});

test('loopback API persists partial settings and dynamically gates audited remote MCP tools', async t => {
  const { config, configPath, store, root } = await fixture(t);
  await writeFile(join(root, 'notes.txt'), 'find_this');
  config.port = config.remote.port = 0;
  config.remote.enabled = true;
  config.remote.publicBaseUrl = 'https://hub.example.test';
  const verified = { tokenId: 't', clientId: 'c', scope: 'other mcp:tools', resource: 'https://hub.example.test/mcp/remote',
    expiresAt: Date.now() + 60_000 };
  const hub = createHubServer({ config, store, requireUiToken: false, oauthServer: {
    verifyAccessToken: auth => auth === 'Bearer test' ? verified : null,
    buildWwwAuthenticateHeader: () => 'Bearer', handleHttpRequest: async () => { throw new Error('private test detail'); },
    countActiveTokens: () => 0, revokeAllTokens: () => 0, close() {},
  } });
  await hub.start();
  t.after(() => hub.stop());
  assert.equal(hub.remoteServer!.keepAliveTimeout, 65_000);
  assert.equal(hub.remoteServer!.headersTimeout, 70_000);
  assert.equal(hub.remoteServer!.requestTimeout, 90_000);
  const ui = await fetch(hub.url + '/ui');
  assert.equal(ui.headers.get('x-frame-options'), 'DENY');
  assert.equal(ui.headers.get('content-security-policy'), "frame-ancestors 'none'");
  assert.equal(ui.headers.get('referrer-policy'), 'no-referrer');
  const fallback = await fetch(hub.remoteUrl + '/failure');
  assert.equal(fallback.status, 500);
  assert.deepEqual(await fallback.json(), { error: 'Internal server error' });
  const cleanup = () => fetch(hub.remoteMcpUrl!, { method: 'DELETE', headers: { Authorization: 'Bearer test' } });
  verified.scope = 'mcp:tools-extra';
  assert.equal((await cleanup()).status, 401);
  verified.scope = 'other mcp:tools';
  verified.resource += '/other';
  assert.equal((await cleanup()).status, 401);
  verified.resource = 'https://hub.example.test/mcp/remote';
  assert.equal((await cleanup()).status, 204);
  const url = hub.url + '/api/remote-fast';
  const headers = { 'X-Requested-With': 'ai-collab-hub-ui', 'Content-Type': 'application/json' };
  const post = (body: object) => fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
  for (const method of ['GET', 'POST']) {
    const status = await new Promise(resolve => request(url, { method, headers: { ...headers, Host: 'example.org' } },
      res => { res.resume(); resolve(res.statusCode); }).end());
    assert.equal(status, 403);
  }
  assert.equal((await fetch(url, { method: 'POST' })).status, 403);
  assert.equal((await post({ conflictProbeUrl: 'http://example.org:8080' })).status, 400);
  assert.equal((await (await fetch(url + '?refresh=1')).json()).remoteFast.reason, 'disabled');
  async function rpc(method: string, params: object = {}) {
    const response = await fetch(hub.remoteMcpUrl!, { method: 'POST',
      headers: { ...headers, Authorization: 'Bearer test', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    return (await response.json()).result;
  }
  const list = async () => (await rpc('tools/list')).tools as { name: string; annotations: object }[];
  assert.ok(!(await list()).some(tool => tool.name.startsWith('fast_')));
  const conflictProbeUrl = 'http://127.0.0.1:9999';
  assert.equal((await post({ conflictProbeUrl })).status, 200);
  assert.equal((await (await post({ mode: 'on' })).json()).remoteFast.effectiveExposed, true);
  const tools = await list();
  const fast = tools.filter(tool => tool.name.startsWith('fast_'));
  assert.deepEqual(fast.map(tool => tool.name).sort(), ['fast_batch_search', 'fast_quick_outline', 'fast_read_slices']);
  assert.ok(!tools.some(tool => /apply_edits|run_checks/.test(tool.name)));
  for (const tool of fast) assert.deepEqual(tool.annotations, {
    readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
  });
  const args = { name: 'fast_batch_search', arguments: { projectId: 'p', queries: [{ type: 'text', pattern: 'find_this' }] } };
  assert.match(JSON.stringify(await rpc('tools/call', args)), /find_this/);
  const logs = store.listAuditLogs();
  assert.ok(logs.some(l => l.action === 'fast_batch_search' && l.projectId === 'p' && l.actor === 'gemini_app'));
  assert.ok(logs.some(l => l.action === 'remote_fast_config_updated' && l.actor === 'desktop-ui'));
  const persisted = JSON.parse(await readFile(configPath, 'utf8'));
  assert.equal(persisted.remote.fastReadOnlyMode, 'on');
  assert.equal(persisted.remote.fastConflictProbeUrl, conflictProbeUrl);
  assert.equal(persisted.remote.ownerPassphrase, 'preserve-secret');
  assert.equal(persisted.custom, 42);
  assert.equal((await (await fetch(hub.url + '/api/health')).json()).remoteFast.mode, 'on');
  assert.equal((await post({ mode: 'off', conflictProbeUrl: null })).status, 200);
  assert.ok(!(await list()).some(tool => tool.name.startsWith('fast_')));
  assert.equal((await rpc('tools/call', args)).isError, true);
  assert.equal(JSON.parse(await readFile(configPath, 'utf8')).remote.fastConflictProbeUrl, undefined);
});
