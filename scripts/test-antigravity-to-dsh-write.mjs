import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { loadHubConfig } from '../dist/src/config.js';
import { createHubServer } from '../dist/src/index.js';
import { resolveDshLaunch } from '../dist/src/dsh/acp-client.js';

const run = promisify(execFile);
const projectId = 'dsh-write-demo';
const expected = {
  'hello.txt': ['line1: initial', 'line2: updated-by-dsh'],
  'dsh-created.md': ['# DSH Write Test', 'verified-by-dsh-execute'],
};

async function callTool(client, name, args) {
  const result = await client.callTool({ name, arguments: args });
  const text = result.content[0]?.text;
  assert.ok(!result.isError, `${name} failed: ${text}`);
  return JSON.parse(text);
}

async function waitForWrites(hub, taskId, workspace, localToken) {
  const targets = Object.keys(expected).map(name => join(workspace, name));
  let approvalsHandled = 0;
  for (;;) {
    let wait;
    try {
      wait = await run(process.execPath, [
        join(import.meta.dirname, 'hub-wait-done.mjs'), taskId, `--url=${hub.url}`, '--timeout=90',
      ], { env: { ...process.env, HUB_LOCAL_TOKEN: localToken }, windowsHide: true });
    } catch (err) {
      if (err.code !== 2) {
        throw new Error(`Waiter failed for ${taskId}: ${err.stdout || err.message}`, { cause: err });
      }
      wait = err;
    }
    const summary = JSON.parse(wait.stdout);
    assert.equal(summary.taskId, taskId);
    assert.equal(summary.worker, 'dsh');
    if (wait.code !== 2) {
      assert.equal(summary.status, 'COMPLETED');
      return approvalsHandled;
    }
    assert.equal(summary.status, 'WAITING_APPROVAL');
    assert.ok(summary.pendingApprovals.length > 0, 'Waiter returned no pending approvals');
    assert.ok(approvalsHandled + summary.pendingApprovals.length <= 5, 'Exceeded five approvals');
    for (const { id, kind, summary: description } of summary.pendingApprovals) {
      console.log('Pending approval', { id, kind, summary: description });
      assert.equal(kind, 'file_change', 'Expected a DSH file-tool approval');
      const { rawParams } = hub.taskManager.getTaskDetail(taskId).approvals.find(a => a.id === id);
      const input = rawParams.toolCallResolved?.rawInput ?? rawParams.toolCall?.rawInput;
      const path = input?.file_path ?? input?.path ?? input?.target_file;
      assert.ok(path && targets.includes(resolve(workspace, path)), 'Expected a fixture file target');
      const response = await fetch(`${hub.url}/api/approvals/${encodeURIComponent(id)}/decide`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'ai-collab-hub-ui',
          'X-Hub-Token': localToken,
        },
        body: JSON.stringify({ decision: 'accept' }),
      });
      assert.ok(response.ok, `Approval ${id}: HTTP ${response.status} ${await response.text()}`);
      approvalsHandled++;
    }
  }
}

async function verify(workspace, launch) {
  writeFileSync(join(workspace, 'hello.txt'), 'line1: initial\n');
  const config = loadHubConfig({ cwd: workspace, env: {} });
  const hub = createHubServer({
    requireUiToken: true,
    config: {
      ...config, host: '127.0.0.1', port: 0, dbPath: ':memory:',
      projects: [{ id: projectId, name: 'DSH Write Demo', rootPath: workspace,
        permissionMode: 'codex_work', docsSubdir: 'docs' }],
      dsh: { enabled: true, profile: 'acp', defaultSandbox: 'workspace-write' },
    },
  });
  const client = new Client({ name: 'antigravity-write-e2e', version: '0.1.0' });
  try {
    await hub.start();
    await client.connect(new StreamableHTTPClientTransport(new URL(hub.mcpLocalUrl), {
      requestInit: { headers: { Authorization: `Bearer ${config.localToken}` } },
    }));
    console.log('Connected to', hub.mcpLocalUrl, 'using', launch.command);
    const { taskId } = await callTool(client, 'dsh_submit', {
      projectId, mode: 'execute',
      prompt: [
        'Use only your file tools inside the project directory. Do not run shell commands.',
        'Keep the existing line1: initial in hello.txt and append a second line: line2: updated-by-dsh.',
        'Create dsh-created.md with the heading "# DSH Write Test" and a line "verified-by-dsh-execute".',
        'Read both files back, then return the required JSON report with verdict "completed"',
        'and the two relative filenames in changed_files if both edits succeeded.',
      ].join('\n'),
    });
    const approvalsHandled = await waitForWrites(hub, taskId, workspace, config.localToken);
    const result = await callTool(client, 'dsh_result', { taskId });
    assert.equal(result.taskId, taskId);
    assert.equal(result.worker, 'dsh');
    assert.equal(result.status, 'COMPLETED');
    assert.equal(result.structuredReport?.verdict, 'completed', JSON.stringify(result.structuredReport));
    assert.match(result.resumeCommand, /^dsh tui --resume .+/);
    assert.ok(result.contextUsage?.lastTurnTokens > 0, 'Expected positive lastTurnTokens');
    const changed_files = result.structuredReport.changed_files;
    assert.deepEqual(changed_files.toSorted(), Object.keys(expected).sort());
    const diskContents = {};
    for (const [name, lines] of Object.entries(expected)) {
      const content = readFileSync(join(workspace, name), 'utf8');
      for (const line of lines) assert.ok(content.includes(line), `${name} missing "${line}": ${content}`);
      diskContents[name] = content;
    }
    console.log(JSON.stringify({
      taskId, resumeCommand: result.resumeCommand, approvalsHandled, changed_files,
      contextUsage: result.contextUsage, diskContents,
    }, null, 2));
  } finally {
    try {
      await client.close();
    } finally {
      await hub.stop();
    }
  }
}

const launch = resolveDshLaunch();
assert.ok(launch.command, 'Expected resolveDshLaunch() to resolve a DSH command');
if (process.env.DSH_BIN?.trim()) {
  assert.ok(launch.command === process.env.DSH_BIN.trim() || launch.command === process.execPath);
}
const workspace = mkdtempSync(join(tmpdir(), 'dsh-write-e2e-'));
try {
  await verify(workspace, launch);
} finally {
  assert.equal(dirname(resolve(workspace)), resolve(tmpdir()));
  rmSync(workspace, { recursive: true, force: true, maxRetries: 5 });
}
