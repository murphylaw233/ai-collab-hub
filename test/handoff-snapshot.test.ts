import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { loadHubConfig } from '../src/config.js';
import { createHubServer } from '../src/index.js';
import { SqliteTaskStore } from '../src/store/sqlite-store.js';

test('handoff guides are available in both skill trees', () => {
  for (const path of ['plugin/ai-collab-hub/skills/collab-handoff/SKILL.md',
    'skills/pstack/workflows/collab-handoff/guide.md']) {
    assert.match(readFileSync(path, 'utf8'), /project_handoff_snapshot/);
  }
});

test('local and remote handoff snapshots are compact, scoped, audited and read-only', async t => {
  const temp = mkdtempSync(join(tmpdir(), 'hub-handoff-'));
  const rootPath = join(temp, 'repo');
  mkdirSync(join(rootPath, 'docs'), { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: rootPath, windowsHide: true, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  writeFileSync(join(rootPath, 'tracked.txt'), 'initial');
  git('add', 'tracked.txt');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'initial');
  writeFileSync(join(rootPath, 'tracked.txt'), 'DIFF_SECRET');
  for (const path of ['.env', '.env.local', 'credentials.json']) writeFileSync(join(rootPath, path), 'SECRET');
  writeFileSync(join(rootPath, 'binary'), Buffer.from([0]));
  linkSync(join(rootPath, '.env'), join(rootPath, 'linked'));
  mkdirSync(join(temp, 'outside'));
  symlinkSync(join(temp, 'outside'), join(rootPath, 'escape'), 'junction');
  const config = loadHubConfig({ cwd: rootPath, env: {} });
  config.port = 0;
  config.projects = [{ id: 'demo', name: 'Demo', rootPath, permissionMode: 'codex_work', docsSubdir: 'docs' }];
  Object.assign(config.remote, { enabled: true, port: 0, allowRemoteDsh: true, publicBaseUrl: 'https://hub.example.test' });
  const store = new SqliteTaskStore(':memory:');
  const hub = createHubServer({
    config, store, requireUiToken: false,
    oauthServer: {
      handleHttpRequest: async () => false,
      verifyAccessToken: header => header === 'Bearer remote-test'
        ? { tokenId: 'test', clientId: 'test', scope: 'mcp:tools', resource: null, expiresAt: Date.now() + 60000 } : null,
      buildWwwAuthenticateHeader: () => 'Bearer', revokeAllTokens: () => 0, countActiveTokens: () => 1, close() {},
    },
  });
  await hub.start();
  t.after(async () => {
    await hub.stop();
    rmSync(temp, { recursive: true, force: true });
  });
  for (const projectId of ['demo', 'other']) {
    store.createTask({ id: projectId, projectId, prompt: 'PROMPT_SECRET', promptHash: projectId,
      origin: 'antigravity', mode: 'execute' });
    store.createApproval({ id: projectId, taskId: projectId, rpcRequestId: projectId,
      kind: 'command', summary: 'check', rawParams: {} });
  }
  store.createApproval({ id: 'old', taskId: 'demo', rpcRequestId: 'old',
    kind: 'command', summary: 'DECIDED_SECRET', rawParams: {} });
  store.resolveApproval({ id: 'old', decision: 'accept', decidedBy: 'test' });
  store.updateTask('demo', {
    finalMessage: 'FINAL_SECRET', latestDiff: 'LATEST_SECRET', lastError: 'e'.repeat(220),
    structuredReport: { verdict: 'completed', summary: 's'.repeat(300), changed_files: Array(20).fill('file'),
      risks_or_disagreements: Array(8).fill('r'.repeat(190)), verification_output: '', next_suggested_action: null },
  });
  const name = 'project_handoff_snapshot';
  const note = join(rootPath, 'docs', 'HANDOFF.md');
  for (const [url, token, origin] of [[hub.mcpLocalUrl, config.localToken, 'antigravity'],
    [hub.remoteMcpUrl!, 'remote-test', 'gemini_app']]) {
    const client = new Client({ name: 'handoff-test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: 'Bearer ' + token } },
    }));
    try {
      const { tools } = await client.listTools();
      assert.deepEqual(tools.find(tool => tool.name === name)?.annotations, {
        readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
      });
      const call = async (args = {}, error = false) => {
        const result = CallToolResultSchema.parse(await client.callTool({ name, arguments: { projectId: 'demo', ...args } }));
        assert.equal(!!result.isError, error, JSON.stringify(result));
        if (error) return;
        const part = result.content[0];
        assert(part.type === 'text');
        assert.doesNotMatch(part.text, /SECRET|latestDiff|finalMessage|prompt|credentials\.json|\.env/);
        return JSON.parse(part.text);
      };
      const snapshot = await call();
      assert.deepEqual(snapshot.handoffDoc, { path: 'docs/HANDOFF.md', exists: false, content: null, truncated: false });
      assert.equal(snapshot.git.branch, 'main');
      assert.equal(snapshot.git.head, git('rev-parse', '--short', 'HEAD'));
      assert.equal(snapshot.git.dirtyCount, snapshot.git.statusPreview.length);
      assert(snapshot.git.statusPreview.includes(' M tracked.txt'));
      assert(!('diff' in snapshot.git));
      assert.deepEqual(snapshot.pendingApprovals.map((a: { id: string }) => a.id), ['demo']);
      assert.equal(snapshot.recentTasks.length, 1);
      const [task] = snapshot.recentTasks;
      assert.equal(task.summary.length, 240);
      assert.equal(task.changedFiles.length, 15);
      assert.equal(task.risks.length, 5);
      assert.equal(task.risks[0].length, 160);
      assert.equal(task.lastError.length, 200);
      writeFileSync(note, 'x'.repeat(3000));
      const small = await call({ includeGit: false, recentTaskLimit: 0, handoffMaxBytes: 256 });
      rmSync(note);
      assert.deepEqual(small.handoffDoc, { path: 'docs/HANDOFF.md', exists: true, content: 'x'.repeat(256), truncated: true });
      assert.equal(small.git, null);
      assert.deepEqual(small.recentTasks, []);
      assert.equal(small.pendingApprovals.length, 1);
      const paths = ['.env', 'credentials.json', '../outside', join(rootPath, 'tracked.txt'), 'binary', 'linked', 'escape/missing'];
      for (const handoffPath of paths) await call({ handoffPath }, true);
      await call({ recentTaskLimit: 11 }, true);
      await call({ unexpected: true }, true);
      const logs = store.listAuditLogs().filter(log => log.origin === origin && log.action === name);
      assert.equal(logs.length, paths.length + 4);
      assert(logs.every(log => log.actor === origin && log.projectId === 'demo'));
    } finally {
      await client.close();
    }
  }
});
