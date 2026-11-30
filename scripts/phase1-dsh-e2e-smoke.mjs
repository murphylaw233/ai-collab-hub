import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { createHubServer } from '../dist/src/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, '..');

function parseTool(result) {
  const parsed = CallToolResultSchema.parse(result);
  if (parsed.isError) {
    throw new Error(`MCP tool error: ${parsed.content[0]?.text ?? 'unknown'}`);
  }
  return JSON.parse(parsed.content[0].text);
}

async function main() {
  const localToken = 'dsh-e2e-smoke-token-1234567890';
  const hub = createHubServer({
    config: {
      host: '127.0.0.1',
      port: 0,
      localToken,
      localTokenGenerated: false,
      dbPath: ':memory:',
      projects: [
        {
          id: 'ai-collab-hub',
          name: 'AI Collab Hub',
          rootPath: PROJECT_ROOT,
          permissionMode: 'codex_work',
          docsSubdir: 'docs',
        },
      ],
      codex: {
        transport: 'stdio',
        wsPort: 0,
        defaultApprovalPolicy: 'on-request',
        defaultSandbox: 'workspace-write',
        ephemeralThreads: false,
      },
      dsh: {
        enabled: true,
        profile: 'acp',
        defaultSandbox: 'workspace-write',
      },
      guardrails: {
        idempotencyCooldownMs: 60_000,
        maxTaskDurationMs: 120_000,
        maxFollowupTurns: 4,
        maxConsecutiveErrors: 3,
        maxCommandOutputBytes: 65_536,
        deltaFlushIntervalMs: 100,
      },
      remote: {
        enabled: false,
        host: '127.0.0.1',
        port: 3790,
        allowedRedirectUriPrefixes: [],
        accessTokenTtlSec: 3600,
        refreshTokenTtlSec: 86400,
        maxStateLength: 16384,
        allowRemoteDocsWrite: false,
      },
    },
  });

  await hub.start();
  console.log('[e2e] Hub started at', hub.url);

  const client = new Client({ name: 'antigravity-dsh-e2e', version: '0.1.0' });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(hub.mcpLocalUrl), {
        requestInit: { headers: { Authorization: `Bearer ${localToken}` } },
      })
    );

    const tools = (await client.listTools()).tools.map((t) => t.name);
    console.log('[e2e] Exposed tools:', tools.join(', '));

    const submit = parseTool(
      await client.callTool({
        name: 'dsh_submit',
        arguments: {
          projectId: 'ai-collab-hub',
          mode: 'readonly_research',
          prompt:
            'Inspect package.json only. Report the package name, version, and whether probe:dsh script exists. Do not modify any files.',
        },
      })
    );
    console.log('[e2e] dsh_submit ->', JSON.stringify(submit));

    let waited;
    let afterSeq = 0;
    for (let attempt = 0; attempt < 10; attempt++) {
      waited = parseTool(
        await client.callTool({
          name: 'dsh_wait',
          arguments: { taskId: submit.taskId, timeoutMs: 12_000, afterSeq },
        })
      );
      afterSeq = waited.lastSeq ?? afterSeq;
      console.log(
        `[e2e] poll #${attempt + 1}: status=${waited.status} phase=${waited.progress?.phase} events=${waited.recentEvents?.length ?? 0}`
      );
      if (['COMPLETED', 'FAILED', 'CANCELLED', 'WAITING_APPROVAL'].includes(waited.status)) {
        break;
      }
    }

    const result = parseTool(
      await client.callTool({
        name: 'dsh_result',
        arguments: { taskId: submit.taskId },
      })
    );
    console.log('[e2e] dsh_result ->', JSON.stringify({
      taskId: result.taskId,
      worker: result.worker,
      status: result.status,
      resumeCommand: result.resumeCommand,
      structuredReport: result.structuredReport,
      contextUsage: result.contextUsage,
      lastError: result.lastError,
    }, null, 2));

    if (result.status !== 'COMPLETED' || result.structuredReport?.verdict !== 'completed') {
      throw new Error(`Unexpected DSH e2e outcome: status=${result.status}`);
    }
    console.log('[e2e] SUCCESS!');
  } finally {
    await client.close().catch(() => undefined);
    await hub.stop();
  }
}

main().catch((err) => {
  console.error('[e2e] FAILED:', err);
  process.exit(1);
});
