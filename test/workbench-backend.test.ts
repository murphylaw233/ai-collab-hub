import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { loadHubConfig } from '../src/config.js';
import { DshAdapter } from '../src/dsh/dsh-adapter.js';
import { createHubServer } from '../src/index.js';
import { createSqliteTaskStore } from '../src/store/sqlite-store.js';
import { createOpsRunner } from '../src/ui/ops-runner.js';
import type { ICodexRpcClient, IOpsRunner, NpmOpResult, TaskStatus } from '../src/types.js';

class RpcStub implements ICodexRpcClient {
  running = false;
  notifications = new Set<(method: string, params: unknown) => void>();
  async start() {
    this.running = true;
    return { userAgent: null, platformFamily: null, platformOs: null, raw: {} };
  }
  async stop() { this.running = false; }
  isRunning() { return this.running; }
  getTransportInfo() { return { transport: 'stdio' as const, wsUrl: null, wsTokenEnvVar: null, wsToken: null }; }
  async request<T>(method: string): Promise<T> {
    const responses: Record<string, unknown> = {
      'thread/start': { thread: { id: 'thread' } },
      'turn/start': { turn: { id: 'turn' } },
      'session/new': { sessionId: 'session', configOptions: [] },
      'session/prompt': { stopReason: 'end_turn' },
    };
    return (responses[method] ?? {}) as T;
  }
  notify() {}
  respondToServerRequest() {}
  rejectServerRequest() {}
  onNotification(fn: (method: string, params: unknown) => void) {
    this.notifications.add(fn);
    return () => { this.notifications.delete(fn); };
  }
  onServerRequest() { return () => {}; }
  onExit() { return () => {}; }
}

async function fixture(t: TestContext, options: { dsh?: boolean; remote?: boolean; opsRunner?: IOpsRunner; token?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hub-workbench-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const configPath = join(root, 'hub.json');
  const project = { id: 'demo', name: 'Demo', rootPath: root, permissionMode: 'codex_work', docsSubdir: 'docs' };
  writeFileSync(configPath, JSON.stringify({ projects: [project], localToken: 'local-test-token' }));
  const config = loadHubConfig({ configPath, env: {} });
  config.port = 0;
  config.dbPath = ':memory:';
  config.remote.enabled = options.remote ?? false;
  config.remote.port = 0;
  config.remote.publicBaseUrl = 'https://hub.example.test';
  config.remote.ownerPassphrase = 'test-passphrase';
  config.dsh!.enabled = options.dsh ?? true;
  const store = createSqliteTaskStore(':memory:');
  const rpcClient = new RpcStub();
  const hub = createHubServer({ config, configPath, store, rpcClient, opsRunner: options.opsRunner,
    requireUiToken: options.token ?? false,
    dshAdapter: config.dsh!.enabled ? new DshAdapter(config.dsh!, () => new RpcStub()) : undefined });
  await hub.start();
  t.after(() => hub.stop());
  async function api(path: string, method = 'GET', body?: unknown, expected = 200, xrw = true) {
    const res = await fetch(hub.url + '/api/' + path, { method,
      headers: { 'Content-Type': 'application/json', 'X-Hub-Token': config.localToken,
        ...(xrw ? { 'X-Requested-With': 'ai-collab-hub-ui' } : {}) },
      body: JSON.stringify(body) });
    const data = await res.json();
    assert.equal(res.status, expected, JSON.stringify(data));
    return data;
  }
  return { api, hub, store, root, project, rpcClient, configPath };
}

test('all four live modes control task admission and expose audited state in health', async t => {
  const { api, hub, store } = await fixture(t, { remote: true });
  const initial = await api('collab-mode');
  assert.equal(initial.collabMode.mode, 'remote_hybrid');
  assert.equal(initial.modes.length, 4);
  assert.equal(initial.collabMode.remoteEnabled, true);
  const task = { origin: 'antigravity', projectId: 'demo', mode: 'precheck', prompt: 'inspect' } as const;
  for (const mode of ['codex_only', 'dsh_only', 'dual', 'remote_hybrid']) {
    const { collabMode } = await api('collab-mode', 'POST', { mode });
    assert.equal(collabMode.defaultWorker, mode === 'dsh_only' ? 'dsh' : 'codex');
    assert.equal(collabMode.dshAllowed, mode !== 'codex_only');
    assert.equal(collabMode.codexAllowed, mode !== 'dsh_only');
    assert.equal(collabMode.updatedBy, 'desktop-ui');
    assert.deepEqual((await api('health')).collabMode, collabMode);
    if (mode === 'codex_only' || mode === 'dsh_only') {
      assert.throws(() => hub.taskManager.submitTask({ ...task, worker: mode === 'codex_only' ? 'dsh' : 'codex' }), /mode/i);
    }
  }
  assert.equal(store.listAuditLogs().filter(log => log.action === 'collab_mode_changed').length, 4);
  await api('collab-mode', 'POST', { mode: 'other' }, 400);
  for (const [method, path] of [['POST','collab-mode'], ['POST','workers/codex/start'], ['POST','tasks'],
    ['POST','projects'], ['DELETE','projects/demo'], ['POST','ops/npm'], ['GET','env']]) {
    assert.equal((await fetch(hub.remoteUrl + '/api/' + path, { method,
      headers: { 'X-Requested-With': 'ai-collab-hub-ui' } })).status, 404);
  }
});

test('disabled DSH returns conflicts and remote hybrid can use just Codex', async t => {
  const { api } = await fixture(t, { dsh: false });
  const initial = await api('collab-mode');
  assert.equal(initial.collabMode.mode, 'codex_only');
  for (const mode of ['dual', 'dsh_only']) {
    assert.equal(initial.modes.find((m: { id: string }) => m.id === mode).available, false);
    await api('collab-mode', 'POST', { mode }, 409);
  }
  assert.equal((await api('collab-mode', 'POST', { mode: 'remote_hybrid' })).collabMode.dshAllowed, false);
  await api('workers/dsh/start', 'POST', {}, 409);
});

test('both workers can restart and Codex still delivers turn events after restart', async t => {
  const { api, store, rpcClient, hub } = await fixture(t);
  for (const worker of ['codex', 'dsh']) {
    for (const action of ['start', 'restart', 'stop']) {
      const body = await api('workers/' + worker + '/' + action, 'POST');
      assert.equal(body.result.running, action !== 'stop');
      assert.equal(body.health.workers[worker].running, action !== 'stop');
    }
  }
  await api('workers/other/start', 'POST', {}, 400);
  await api('workers/dsh/delete', 'POST', {}, 400);
  const { task } = await api('tasks', 'POST', { projectId: 'demo', prompt: 'Read', mode: 'precheck' }, 201);
  await api('workers/codex/stop', 'POST', {}, 409);
  await api('workers/codex/restart', 'POST', {}, 409);
  for (const fn of rpcClient.notifications) fn('turn/completed', { threadId: 'thread', turn: { id: 'turn', status: 'completed' } });
  assert.equal(hub.taskManager.getTaskDetail(task.id)?.task.status, 'COMPLETED');
  assert.ok(store.listAuditLogs().some(log => log.action === 'worker_started' && log.actor === 'desktop-ui'));
});

test('local task submissions validate input, require headers, default to selected worker and deduplicate', async t => {
  const { api, hub } = await fixture(t, { token: true });
  const body = { projectId: 'demo', prompt: 'read project', mode: 'precheck', model: 'test', idempotencyKey: 'ui-1' };
  assert.equal((await fetch(hub.url + '/api/tasks', { method: 'POST' })).status, 401);
  await api('tasks', 'POST', body, 403, false);
  for (const invalid of [{ prompt: ' ' }, { mode: 'write' }, { worker: 'other' }, { model: 1 }, { idempotencyKey: false }]) {
    await api('tasks', 'POST', { ...body, ...invalid }, 400);
  }
  await api('collab-mode', 'POST', { mode: 'dsh_only' });
  const first = await api('tasks', 'POST', body, 201);
  assert.equal(first.task.origin, 'antigravity');
  assert.equal(first.task.worker, 'dsh');
  assert.equal(first.deduplicated, false);
  assert.ok('resumeCommand' in first);
  assert.equal((await api('tasks', 'POST', body, 201)).deduplicated, true);
});

test('local project changes persist, require mutation headers, and protect every active state', async t => {
  const { api, store, project, configPath } = await fixture(t);
  const entry = { ...project, id: 'new' };
  const persisted = () => JSON.parse(readFileSync(configPath, 'utf8')).projects;
  await api('projects', 'POST', entry, 403, false);
  await api('projects', 'POST', { ...entry, rootPath: '.' }, 400);
  const registered = await api('projects', 'POST', entry);
  assert.equal(registered.created, true);
  assert.equal(registered.persisted, true);
  assert.equal(persisted().length, 2);
  await api('projects/new', 'DELETE', undefined, 403, false);
  store.createTask({ id: 'active', projectId: 'new', origin: 'system', mode: 'precheck', prompt: 'hi', promptHash: 'h' });
  for (const status of ['QUEUED', 'RUNNING', 'WAITING_APPROVAL'] as TaskStatus[]) {
    store.updateTask('active', { status });
    await api('projects/new', 'DELETE', undefined, 409);
    await api('workers/codex/stop', 'POST', {}, 409);
    assert.equal(persisted().length, 2);
  }
  store.updateTask('active', { status: 'COMPLETED' });
  assert.deepEqual(await api('projects/new', 'DELETE'), { ok: true, removed: true, projectId: 'new' });
  assert.deepEqual((await api('projects')).projects.map((p: { id: string }) => p.id), ['demo']);
  assert.equal(persisted().length, 1);
  assert.deepEqual(store.listAuditLogs().map(log => log.action), ['project_removed', 'project_registered']);
});

test('npm endpoint validates actions before dispatch and reports runner conflicts', async t => {
  const result: NpmOpResult = { action: 'build', ok: true, exitCode: 0, startedAt: 1, finishedAt: 2, durationMs: 1, output: 'ok' };
  const snapshot = { nodeVersion: process.version, platform: process.platform, hubRoot: 'repo', configPath: null,
    hasNodeModules: true, hasDistBuild: true, codexTransport: 'stdio', dsh: { enabled: false, profile: 'acp', command: null, found: false },
    allowedNpmActions: ['build'] as const, runningOp: null, lastOp: result };
  let calls = 0;
  const { api } = await fixture(t, { opsRunner: {
    getEnvSnapshot: () => ({ ...snapshot, allowedNpmActions: ['build'] }),
    async runNpmAction() {
      if (++calls === 1) throw Object.assign(new Error('busy'), { code: 'OP_RUNNING' });
      return result;
    },
  } });
  assert.deepEqual(await api('env'), snapshot);
  await api('ops/npm', 'POST', { action: 'start' }, 400);
  await api('ops/npm', 'POST', { action: 'build' }, 409);
  assert.deepEqual(await api('ops/npm', 'POST', { action: 'build' }), { ok: true, result });
  assert.equal(calls, 2);
});

test('real npm runner uses the Hub directory, locks concurrent operations and bounds UTF-8 output', async t => {
  const root = mkdtempSync(join(tmpdir(), 'hub npm fixture '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = loadHubConfig({ cwd: root, env: {} });
  config.dsh!.binPath = join(root, 'missing-dsh');
  const runner = createOpsRunner({ hubRoot: root, config, dshEnabled: true });
  const empty = runner.getEnvSnapshot();
  assert.equal(empty.runningOp, null);
  assert.equal(empty.lastOp, null);
  assert.equal(empty.hasNodeModules, false);
  assert.equal(empty.hasDistBuild, false);
  assert.deepEqual(empty.dsh, { enabled: true, profile: 'acp', command: null, found: false });
  assert.deepEqual(empty.allowedNpmActions, ['install', 'setup:local', 'typecheck', 'build', 'test', 'probe:dsh']);
  mkdirSync(join(root, 'node_modules'));
  mkdirSync(join(root, 'dist', 'src'), { recursive: true });
  writeFileSync(join(root, 'dist', 'src', 'index.js'), '');
  config.dsh!.binPath = process.execPath;
  assert.equal(runner.getEnvSnapshot().dsh.found, true);
  assert.equal(runner.getEnvSnapshot().hasNodeModules, true);
  assert.equal(runner.getEnvSnapshot().hasDistBuild, true);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node output.cjs', build: 'node fail.cjs' } }));
  writeFileSync(join(root, 'output.cjs'), "process.stderr.write('from-stderr\\n', () => process.stdout.write('€'.repeat(14000)))");
  writeFileSync(join(root, 'fail.cjs'), "process.exitCode = 7");
  await assert.rejects(runner.runNpmAction('invalid' as 'test'), /Invalid/);
  const pending = runner.runNpmAction('test');
  assert.equal(runner.getEnvSnapshot().runningOp, 'test');
  await assert.rejects(runner.runNpmAction('build'), { code: 'OP_RUNNING' });
  const result = await pending;
  assert.equal(result.ok, true, result.output);
  assert.equal(result.exitCode, 0);
  assert.equal(result.durationMs, result.finishedAt - result.startedAt);
  assert.match(result.output, /from-stderr/);
  assert.match(result.output, /€/);
  assert.ok(!result.output.includes('\uFFFD'));
  assert.ok(Buffer.byteLength(result.output) <= 32768);
  assert.deepEqual(runner.getEnvSnapshot().lastOp, result);
  assert.equal(runner.getEnvSnapshot().runningOp, null);
  const failed = await runner.runNpmAction('build');
  assert.equal(failed.ok, false);
  assert.equal(failed.exitCode, 7);
});

test('cold launcher prepares missing files, starts once, reuses a healthy Hub and honors both switches', {
  skip: process.platform !== 'win32',
}, t => {
  const root = mkdtempSync(join(tmpdir(), 'workbench launch '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'scripts'));
  copyFileSync(resolve('scripts/launch-workbench.ps1'), join(root, 'scripts', 'launch-workbench.ps1'));
  const harness = `
    $ErrorActionPreference = 'Stop'
    $env:HUB_UI_REQUIRE_TOKEN = 'false'
    $global:fixtureHubHealthy = $false
    function npm.cmd {
      Add-Content -LiteralPath calls.txt -Value ($args -join ' ')
      switch ($args[-1]) {
        'install' { [void](New-Item -ItemType Directory node_modules) }
        'build' {
          [void](New-Item -ItemType Directory 'dist/src' -Force)
          [void](New-Item -ItemType File 'dist/src/index.js' -Force)
        }
        'setup:local' {
          [void](New-Item -ItemType Directory config)
          Set-Content -LiteralPath 'config/hub.json' -Value '{}'
        }
      }
      $global:LASTEXITCODE = 0
    }
    function Invoke-RestMethod {
      param($Uri, $Headers, $MaximumRedirection, $TimeoutSec)
      if ($Uri -ne 'http://127.0.0.1:3789/api/health') { throw 'Wrong health URL' }
      return @{ ok = $global:fixtureHubHealthy }
    }
    function Start-Process {
      param($FilePath, $ArgumentList, $WorkingDirectory, $WindowStyle,
        $RedirectStandardOutput, $RedirectStandardError, [switch]$PassThru)
      if ($FilePath -eq 'http://127.0.0.1:3789/ui') {
        Add-Content -LiteralPath calls.txt -Value 'open'
        return
      }
      if ($WindowStyle -ne 'Hidden' -or $ArgumentList -ne 'dist\\src\\index.js' -or
          $WorkingDirectory -ne (Get-Location).Path -or
          $RedirectStandardOutput -ne (Join-Path $WorkingDirectory 'logs\\hub.out.log') -or
          $RedirectStandardError -ne (Join-Path $WorkingDirectory 'logs\\hub.err.log')) { throw 'Bad process arguments' }
      Add-Content -LiteralPath calls.txt -Value 'start'
      $global:fixtureHubHealthy = $true
      return @{ HasExited = $false }
    }
    & ./scripts/launch-workbench.ps1 -NoOpen
    & ./scripts/launch-workbench.ps1 -Rebuild
  `;
  execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', harness], { cwd: root });
  assert.deepEqual(readFileSync(join(root, 'calls.txt'), 'utf8').trim().split(/\r?\n/),
    ['install', 'run build', 'run setup:local', 'start', 'run build', 'open']);
});

test('launcher entry points exist and native PowerShell parses the script', () => {
  const script = 'scripts/launch-workbench.ps1';
  assert.ok(existsSync(script));
  assert.match(readFileSync('start-workbench.bat', 'utf8'), /launch-workbench\.ps1" %\*/i);
  assert.match(JSON.parse(readFileSync('package.json', 'utf8')).scripts.workbench, /launch-workbench\.ps1/);
  if (process.platform === 'win32') {
    execFileSync('powershell.exe', ['-NoProfile', '-Command',
      "$e=$null; [void][Management.Automation.Language.Parser]::ParseFile((Resolve-Path 'scripts/launch-workbench.ps1'),[ref]$null,[ref]$e); if ($e) {throw $e}"]);
  }
});
