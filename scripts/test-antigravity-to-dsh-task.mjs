import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createHubServer } from '../dist/src/index.js';
import { resolveDshLaunch } from '../dist/src/dsh/acp-client.js';

const projectRoot = resolve(import.meta.dirname, '..');
const projectId = 'ai-collab-hub';
const localToken = randomUUID();
const run = promisify(execFile);

async function callTool(client, name, args) {
  const result = await client.callTool({ name, arguments: args });
  const text = result.content[0]?.text;
  assert.ok(!result.isError, `${name} failed: ${text}`);
  return JSON.parse(text);
}

async function waitForTurn(hub, taskId, turn) {
  // execFile rejects on nonzero exit and retains the waiter's stdout and stderr.
  const { stdout } = await run(process.execPath, [
    'scripts/hub-wait-done.mjs', taskId, `--url=${hub.url}`, '--timeout=90',
  ], { cwd: projectRoot, env: { ...process.env, HUB_LOCAL_TOKEN: localToken }, windowsHide: true });
  const summary = JSON.parse(stdout);
  console.log(`Turn ${turn}:`, stdout.trim());
  assert.equal(summary.taskId, taskId);
  assert.equal(summary.status, 'COMPLETED');
  assert.equal(summary.worker, 'dsh');
  assert.equal(summary.turnCount, turn);
  return summary;
}

async function main() {
  const launch = resolveDshLaunch();
  assert.ok(launch.command, 'Expected resolveDshLaunch() to resolve a DSH command');
  if (process.env.DSH_BIN?.trim()) {
    assert.ok(launch.command === process.env.DSH_BIN.trim() || launch.command === process.execPath);
  }
  const hub = createHubServer({
    requireUiToken: true,
    config: {
      host: '127.0.0.1',
      port: 0,
      dbPath: ':memory:',
      localToken,
      localTokenGenerated: true,
      projects: [{
        id: projectId, name: 'AI Collab Hub', rootPath: projectRoot,
        permissionMode: 'codex_work', docsSubdir: 'docs',
      }],
      dsh: { enabled: true, profile: 'acp', defaultSandbox: 'workspace-write' },
      codex: {
        transport: 'stdio', wsPort: 0, defaultApprovalPolicy: 'on-request',
        defaultSandbox: 'workspace-write', ephemeralThreads: false,
      },
      guardrails: {
        idempotencyCooldownMs: 60_000, maxTaskDurationMs: 120_000, maxFollowupTurns: 4,
        maxConsecutiveErrors: 3, maxCommandOutputBytes: 65_536, deltaFlushIntervalMs: 100,
      },
      remote: {
        enabled: false, host: '127.0.0.1', port: 0, allowedRedirectUriPrefixes: [],
        accessTokenTtlSec: 3600, refreshTokenTtlSec: 86400, maxStateLength: 16384,
        allowRemoteDocsWrite: false,
      },
    },
  });
  const client = new Client({ name: 'antigravity-e2e', version: '0.1.0' });
  try {
    await hub.start();
    await client.connect(new StreamableHTTPClientTransport(new URL(hub.mcpLocalUrl), {
      requestInit: { headers: { Authorization: `Bearer ${localToken}` } },
    }));
    console.log('Connected to', hub.mcpLocalUrl, 'with DSH executable', launch.command);
    const { tools } = await client.listTools();
    for (const name of ['dsh_submit', 'dsh_followup', 'dsh_result']) {
      assert.ok(tools.some(tool => tool.name === name), `Missing MCP tool: ${name}`);
    }

    const { taskId } = await callTool(client, 'dsh_submit', {
      projectId, mode: 'readonly_research',
      prompt: 'Read src/dsh/acp-client.ts and briefly summarize how resolveDshLaunch finds the DSH executable. Cite path:line for each step.',
    });
    const first = await waitForTurn(hub, taskId, 1);
    const followup = await callTool(client, 'dsh_followup', {
      taskId, mode: 'readonly_research',
      prompt: 'Using that file, confirm the profile flag and fallback executable in 1-2 sentences.',
    });
    assert.equal(followup.taskId, taskId);
    await waitForTurn(hub, taskId, 2);
    const result = await callTool(client, 'dsh_result', { taskId });
    assert.equal(result.taskId, taskId);
    assert.equal(result.worker, 'dsh');
    assert.equal(result.status, 'COMPLETED');
    assert.equal(result.turnCount, 2);
    assert.equal(result.structuredReport?.verdict, 'completed');
    assert.match(result.resumeCommand, /^dsh tui --resume .+/);
    assert.equal(result.resumeCommand, first.resumeCommand);
    assert.ok(result.contextUsage?.lastTurnTokens > 0, 'Expected positive lastTurnTokens');
    console.log('dsh_result verified for', taskId);
  } finally {
    try {
      await client.close();
    } finally {
      await hub.stop();
    }
  }
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
