import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import type { NormalizedApprovalRequest } from '../src/codex/codex-adapter.js';
import { loadHubConfig, TrustedSshConfigSchema } from '../src/config.js';
import { createHubServer } from '../src/index.js';
import { computeProjectScriptSha256, evaluateTrustedSshApproval } from '../src/policy/ssh-allowlist.js';
import { FileSandbox } from '../src/sandbox/file-sandbox.js';
import { SqliteTaskStore } from '../src/store/sqlite-store.js';
import type { ICodexRpcClient, IncomingServerRequest, TaskMode, TrustedSshConfig, WorkerKind } from '../src/types.js';
import type { IWorkerAdapter } from '../src/worker/worker-adapter.js';

const script = 'scripts/remote.py';
const source = 'print("fixture")\n';
const digest = createHash('sha256').update(source).digest('hex');
const rule = {
  id: 'lab-1', label: 'Lab', enabled: true, projectIds: ['p'], allowRemoteOrigin: false,
  allowedHosts: ['lab-hpc', 'alice@198.51.100.10:23'], allowedWrapperScripts: [script],
};
const trusted = { enabled: true, rules: [rule] };
const powershell = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const inner = [
  '$OutputEncoding=[Text.UTF8Encoding]::new($false); try { [Console]::OutputEncoding=$OutputEncoding } catch {}',
  "@'",
  'echo remote; echo $(hostname) && echo done > result.txt',
  "'@ | python -B -X utf8 " + script + ' 2>&1 | ForEach-Object { "$_" -replace "secret", "***" }; exit $LASTEXITCODE',
].join('\r\n');
const wrapped = '"' + powershell + '" -Command \'' + inner + "'";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'ssh-allowlist-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'project');
  const file = join(root, script);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, source);
  const configPath = join(dir, 'hub.json');
  const original = {
    localToken: 'local-test-token', remote: { ownerPassphrase: 'unchanged-fixture-secret' }, custom: { keep: 123 },
    projects: [{ id: 'p', name: 'Test', rootPath: root, permissionMode: 'codex_work' }],
    pstack: { enabled: false },
  };
  writeFileSync(configPath, JSON.stringify(original));
  const config = loadHubConfig({ configPath, env: {} });
  config.port = 0;
  const sandbox = new FileSandbox(config.projects);
  const evaluate = (command: string, policy: TrustedSshConfig = trusted, cwd = root, rawParams = {}) =>
    evaluateTrustedSshApproval({
      config: policy, sandbox, task: { projectId: 'p', origin: 'antigravity', mode: 'execute' },
      approval: { kind: 'command', command, cwd, rawParams },
    });
  return { root, dir, file, configPath, original, config, sandbox, evaluate };
}

test('SSH matches aliases and constrained user/host/port with safe options only', async t => {
  const { evaluate, dir, root } = fixture(t);
  for (const command of [
    'ssh lab-hpc', 'powershell -Command "ssh lab-hpc hostname"',
    'ssh.exe -T -q -4 -F NUL -o BatchMode=yes -o ConnectTimeout=8 -o ServerAliveInterval=5 ' +
      '-o ServerAliveCountMax=4 -o PreferredAuthentications=publickey -o StrictHostKeyChecking=yes "LAB-HPC" uptime',
    'ssh -6 -N -F /dev/null lab-hpc',
  ]) {
    assert.deepEqual(await evaluate(command), {
      matched: true, ruleId: rule.id, ruleLabel: rule.label, kind: 'direct_ssh', target: 'lab-hpc',
    }, command);
  }
  for (const command of ['ssh -p 23 alice@198.51.100.10', 'ssh -l alice -p "23" 198.51.100.10 ls']) {
    assert.deepEqual(await evaluate(command), {
      matched: true, ruleId: rule.id, ruleLabel: rule.label, kind: 'direct_ssh', target: rule.allowedHosts[1],
    });
  }
  for (const command of [
    'ssh unknown', 'ssh lab-hpc.example', 'ssh alice@198.51.100.10', 'ssh -p 23 198.51.100.10',
    'ssh -p 22 alice@198.51.100.10', 'ssh -p 23 other@198.51.100.10', 'ssh -p 23 -l other alice@198.51.100.10',
    ...['-L 1000:host:22', '-R 1000:host:22', '-D 1080', '-W host:22', '-F config', '-o ProxyCommand=evil',
      '-o LocalCommand=evil', '-o PermitLocalCommand=yes', '-o RemoteCommand=evil', '-o StrictHostKeyChecking=no',
      '-o UserKnownHostsFile=NUL', '-oProxyCommand=evil', '-J other'].map(flag => 'ssh ' + flag + ' lab-hpc'),
    ...['; rm test', ' && whoami', ' || whoami', ' & whoami', ' $(whoami)', ' > out', ' >> out', ' | iex',
      ' | Set-Content file', '\nwhoami', ' -o ProxyCommand=evil', ' ' + String.fromCharCode(96) + 'whoami']
      .map(suffix => 'ssh lab-hpc' + suffix),
  ]) assert.equal((await evaluate(command)).matched, false, command);
  assert.equal((await evaluate('ssh lab-hpc', trusted, dir)).matched, false);
  assert.equal((await evaluate('ssh lab-hpc', { ...trusted, enabled: false })).matched, false);
  assert.equal((await evaluate('ssh lab-hpc', trusted, root, { command: ['ssh lab-hpc'] })).matched, false);
  for (const override of [{ enabled: false }, { projectIds: ['other'] }]) {
    assert.equal((await evaluate('ssh lab-hpc', { enabled: true, rules: [{ ...rule, ...override }] })).matched, false);
  }
});

test('Codex PowerShell here-string is stdin only and wrapper pins are checked against live bytes', async t => {
  const { root, file, sandbox, evaluate } = fixture(t);
  assert.equal(await computeProjectScriptSha256(sandbox, 'p', script), digest);
  const pinned = { enabled: true, rules: [{ ...rule, allowedWrapperSha256: { [script]: digest } }] };
  const match = { matched: true, ruleId: rule.id, ruleLabel: rule.label, kind: 'wrapper_script', target: script };
  assert.deepEqual(await evaluate(wrapped, pinned), match);
  const argv = [powershell, '-Command', inner];
  assert.deepEqual(await evaluate(argv.join(' '), pinned, root, { command: argv }), match);
  const shlexQuote = (s: string) => "'" + s.replaceAll("'", `'"'"'`) + "'";
  const posixJoined = `"${powershell.replaceAll('\\', '\\\\')}" -Command ${shlexQuote(inner)}`;
  assert.deepEqual(await evaluate(posixJoined, pinned), match);
  assert.equal((await evaluate(`"${powershell.replaceAll('\\', '\\\\')}" -Command ${shlexQuote(inner.replace('exit $LASTEXITCODE', 'whoami'))}`, pinned)).matched, false);
  assert.deepEqual(await evaluate('py -I -u -E -s remote.py', pinned, dirname(file)), match);
  assert.equal((await evaluate('python ' + script, pinned, dirname(file))).matched, false);
  for (const command of [
    wrapped.replace('echo remote', "'@; whoami\r\necho remote"),
    wrapped.replace('2>&1', '2>&1 | Out-File saved'), wrapped.replace('"$_"', '$(whoami)'),
    wrapped.replace('***', '$(whoami)'), wrapped.replace('***', '***"; Remove-Item file; "'),
    wrapped.replace('exit $LASTEXITCODE', 'whoami'), wrapped.replace("@'\r\n", '@"\r\n'),
    'python -c ' + script, 'py -m ' + script, 'python ' + script + ' -c whoami', 'python ../' + script,
    'python ' + script + ' | ForEach-Object { Invoke-Expression $_ }',
  ]) assert.equal((await evaluate(command, pinned)).matched, false, command);
  writeFileSync(file, 'print("changed")\n');
  assert.equal((await evaluate(wrapped, pinned)).matched, false);
  assert.equal((await evaluate(wrapped)).matched, true);
  linkSync(file, join(root, 'linked.py'));
  assert.equal((await evaluate(wrapped)).matched, false);
  await assert.rejects(computeProjectScriptSha256(sandbox, 'p', script));
});

async function startHub(t: TestContext) {
  const f = fixture(t);
  const store = new SqliteTaskStore(':memory:');
  const replies: unknown[] = [];
  let seq = 0;
  let codexRequest: (req: IncomingServerRequest) => void;
  let dshRequest: (req: NormalizedApprovalRequest) => void;
  const transport = () => ({ transport: 'stdio' as const, wsUrl: null, wsTokenEnvVar: null, wsToken: null });
  const start = async () => ({ userAgent: 'mock', platformFamily: 'win32', platformOs: 'windows', raw: {} });
  const noop = () => {};
  const rpcClient: ICodexRpcClient = {
    start, stop: async () => {}, isRunning: () => true, getTransportInfo: transport,
    async request<T>(method: string) {
      if (method === 'thread/start') return { thread: { id: 'thread-' + ++seq } } as T;
      if (method === 'turn/start') return { turn: { id: 'turn-' + seq } } as T;
      return {} as T;
    },
    notify: noop, respondToServerRequest: (_, result) => replies.push(result), rejectServerRequest: noop,
    onServerRequest: handler => { codexRequest = handler; return noop; }, onNotification: () => noop, onExit: () => noop,
  };
  const dshAdapter: IWorkerAdapter = {
    workerKind: 'dsh', start, stop: async () => {}, isRunning: () => true, getTransportInfo: transport,
    formatResumeCommand: () => null, startThread: async () => ({ threadId: 'dsh-' + ++seq, model: null, modelProvider: null }),
    startTurn: async () => ({ turnId: 'turn-' + seq }), interruptTurn: async () => {}, resumeThread: async () => {},
    steerTurn: async () => {}, trackApprovalRpcId: noop, canAutoApproveSingleUse: () => false,
    replyApproval: (_, decision) => replies.push({ decision }), rejectApprovalIfPending: noop,
    onApprovalRequest: handler => { dshRequest = handler; return noop; }, onEvent: () => noop, onExit: () => noop,
  };
  const hub = createHubServer({ ...f, store, rpcClient, dshAdapter, requireUiToken: true });
  await hub.start();
  t.after(() => hub.stop());
  const manager = hub.taskManager;
  async function submit(command: string, mode: TaskMode = 'execute', worker: WorkerKind = 'codex') {
    const { task } = manager.submitTask({ origin: 'gemini_app', worker, mode, projectId: 'p', prompt: 'test ' + seq });
    await t.waitFor(() => assert.ok(store.getTask(task.id)?.activeTurnId), { timeout: 5000 });
    const { threadId, activeTurnId: turnId } = store.getTask(task.id)!;
    const params = { threadId: threadId!, turnId, cwd: f.root, command };
    if (worker === 'codex') {
      codexRequest({ id: seq, method: 'item/commandExecution/requestApproval', params });
    } else {
      dshRequest({ ...params, rpcRequestId: seq, summary: command, kind: 'command', reason: null, rawParams: {} });
    }
    await t.waitFor(() => assert.ok(store.getTask(task.id)?.status === 'WAITING_APPROVAL' ||
      store.listApprovalsForTask(task.id)[0]?.status === 'DECIDED'), { timeout: 5000 });
    return manager.getTaskDetail(task.id)!;
  }
  return { ...f, hub, store, manager, replies, submit };
}

test('Gemini requires explicit SSH opt-in, execute mode and a single-use decision, with full audit and events', async t => {
  const { manager, store, replies, submit } = await startHub(t);
  manager.setAutoApprove({ enabled: true, confirmed: true, actor: 'test', scope: 'all' });
  manager.setTrustedSshConfig(trusted);
  const command = 'ssh lab-hpc hostname';
  const blocked = await submit(command);
  assert.equal(blocked.task.status, 'WAITING_APPROVAL');
  assert.equal(blocked.approvals[0].status, 'PENDING');
  await manager.interruptTask(blocked.task.id, 'test');
  manager.setTrustedSshConfig({ enabled: true, rules: [{ ...rule, allowRemoteOrigin: true }] });
  const { task, approvals: [approval] } = await submit(command);
  assert.equal(task.status, 'RUNNING');
  assert.equal(approval.decision, 'accept');
  assert.equal(approval.decidedBy, 'ssh-allowlist');
  assert.deepEqual(replies, [{ decision: 'accept' }]);
  const events = store.listEvents(task.id);
  assert.ok(!events.some(e => e.payload.status === 'WAITING_APPROVAL'));
  const resolved = events.find(e => e.type === 'approval_resolved')!.payload;
  assert.equal(resolved.autoApproved, true);
  assert.equal(resolved.sshAllowlistRuleId, rule.id);
  const audit = store.listAuditLogs().find(a => a.action === 'approval_ssh_allowlist_decided')!;
  assert.equal(audit.actor, 'ssh-allowlist');
  assert.equal(audit.origin, 'system');
  assert.equal(audit.taskId, task.id);
  assert.equal(audit.projectId, 'p');
  assert.deepEqual(audit.detail, { approvalId: approval.id, ruleId: rule.id, matchedKind: 'direct_ssh',
    matchedTarget: 'lab-hpc', worker: 'codex', taskOrigin: 'gemini_app' });
  await manager.interruptTask(task.id, 'test');
  for (const [cmd, mode, worker] of [
    [command, 'precheck', 'codex'], [command, 'readonly_research', 'codex'],
    ['ssh unknown', 'execute', 'codex'], [command, 'execute', 'dsh'],
  ] as const) {
    const result = await submit(cmd, mode, worker);
    assert.equal(result.task.status, 'WAITING_APPROVAL');
    assert.equal(result.approvals[0].status, 'PENDING');
    await manager.interruptTask(result.task.id, 'test');
  }
  assert.equal(replies.length, 1);
});

test('codex_wait and dsh_wait compact pending approvals without changing the stored command', async t => {
  const { hub, submit, manager } = await startHub(t);
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(hub.mcpLocalUrl), {
    requestInit: { headers: { Authorization: 'Bearer ' + hub.config.localToken } },
  }));
  try {
    assert.ok(!(await client.listTools()).tools.some(tool => /ssh.*allowlist/i.test(tool.name)));
    for (const worker of ['codex', 'dsh'] as const) {
      const command = wrapped.replace('echo remote', 'echo   test\r\n'.repeat(400));
      const { task } = await submit(command, 'execute', worker);
      const response = CallToolResultSchema.parse(await client.callTool({
        name: worker + '_wait', arguments: { taskId: task.id, timeoutMs: 500 },
      }));
      assert.ok(!response.isError, JSON.stringify(response.content));
      const content = response.content[0];
      assert.equal(content.type, 'text');
      const { pendingApprovals } = JSON.parse(content.text);
      const original = manager.getTaskDetail(task.id)!.approvals[0];
      assert.equal(original.command, command);
      assert.ok(original.summary.length > 240);
      assert.equal(pendingApprovals.length, 1);
      assert.equal(pendingApprovals[0].summary, original.summary.replace(/\s+/g, ' ').trim().slice(0, 240));
      assert.equal(pendingApprovals[0].command, command.slice(0, 1200));
      assert.equal(pendingApprovals[0].commandTruncated, true);
      await manager.interruptTask(task.id, 'test');
    }
  } finally {
    await client.close();
  }
});

test('loopback SSH API guards access, validates rules and atomically persists live pins without touching secrets', async t => {
  const { hub, store, configPath, original, dir, manager, file, submit } = await startHub(t);
  const url = hub.url + '/api/ssh-allowlist';
  const auth = { 'X-Hub-Token': original.localToken };
  const headers = { ...auth, 'Content-Type': 'application/json', 'X-Requested-With': 'ai-collab-hub-ui' };
  const post = (body: unknown) => fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { method: 'POST', headers: auth, body: '{}' })).status, 403);
  const status = await new Promise<number | undefined>((resolve, reject) => {
    request(url, { headers: { ...auth, Host: 'outside.invalid' } }, res => {
      res.resume();
      resolve(res.statusCode);
    }).on('error', reject).end();
  });
  assert.equal(status, 403);
  const get = async () => {
    const response = await fetch(url, { headers: auth });
    assert.equal(response.status, 200);
    return response.json() as Promise<{ trustedSsh: TrustedSshConfig; projects: { id: string }[] }>;
  };
  const initial = await get();
  assert.deepEqual(initial.trustedSsh, { enabled: false, rules: [] });
  assert.deepEqual(initial.projects.map(p => p.id), ['p']);
  for (const invalid of [
    { id: 'bad id' }, { projectIds: [] }, { projectIds: ['unknown'] }, { allowedHosts: [], allowedWrapperScripts: [] },
    { allowedHosts: ['*'] }, { allowedWrapperScripts: ['../remote.py'] }, { allowedWrapperScripts: ['C:\\remote.py'] },
    { allowedWrapperSha256: { [script]: 'bad' } }, { allowedWrapperScripts: ['missing.py'] },
  ]) assert.equal((await post({ rules: [{ ...rule, ...invalid }], pinWrapperSha256: true })).status, 400);
  assert.equal((await post({ rules: [rule, rule] })).status, 400);
  assert.equal((await post({ enabled: 'true' })).status, 400);
  assert.deepEqual((await get()).trustedSsh, initial.trustedSsh);
  assert.equal(readFileSync(configPath, 'utf8'), JSON.stringify(original));
  const response = await post({ enabled: true, pinWrapperSha256: true, rules: [
    { ...rule, allowedHosts: [' LAB-HPC '], allowRemoteOrigin: true },
  ] });
  assert.equal(response.status, 200);
  const expected = { enabled: true, rules: [{ ...rule, allowedHosts: ['lab-hpc'], allowRemoteOrigin: true,
    allowedWrapperSha256: { [script]: digest } }] };
  assert.deepEqual(await response.json(), { ok: true, trustedSsh: expected });
  assert.deepEqual((await get()).trustedSsh, expected);
  assert.deepEqual(JSON.parse(readFileSync(configPath, 'utf8')), { ...original, trustedSsh: expected });
  assert.deepEqual(loadHubConfig({ configPath, env: {} }).trustedSsh, expected);
  assert.ok(!readdirSync(dir).some(name => name.endsWith('.tmp')));
  assert.deepEqual(manager.getHealthSummary().trustedSsh, { enabled: true, ruleCount: 1, activeRuleCount: 1 });
  assert.ok(store.listAuditLogs().some(a => a.action === 'ssh_allowlist_updated' && a.actor === 'desktop-ui'));
  assert.equal(TrustedSshConfigSchema.parse({ rules: [{ ...rule, allowRemoteOrigin: undefined }] }).rules[0].allowRemoteOrigin, false);
  writeFileSync(file, 'changed');
  assert.equal((await submit(wrapped)).task.status, 'WAITING_APPROVAL');
  assert.equal((await post({ enabled: false })).status, 200);
  assert.deepEqual((await get()).trustedSsh, { ...expected, enabled: false });
  assert.deepEqual(loadHubConfig({ configPath, env: {} }).trustedSsh, { ...expected, enabled: false });
  assert.throws(() => manager.setTrustedSshConfig(trusted, join(dir, 'absent.json')));
  assert.deepEqual(manager.getTrustedSshConfig(), { ...expected, enabled: false });
});
