import { createPstackRegistry } from './skills/pstack-registry.js';
import { createServer, type Server } from 'node:http';
import { findPackageJSON } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadHubConfig } from './config.js';
import { CodexAdapter } from './codex/codex-adapter.js';
import { createCodexRpcClient } from './codex/rpc-client.js';
import { DshAdapter } from './dsh/dsh-adapter.js';
import { createLocalMcpHandler } from './mcp/local-mcp-server.js';
import { createRemoteFastBridge } from './mcp/remote-fast-bridge.js';
import { createRemoteMcpHandler } from './mcp/remote-mcp-server.js';
import { createOAuthServer } from './oauth/oauth-server.js';
import { createSqliteOAuthStore } from './oauth/oauth-store.js';
import { TaskManager } from './orchestrator/task-manager.js';
import type { DivisionPolicyOptions } from './policy/division-policy.js';
import { createFileSandbox } from './sandbox/file-sandbox.js';
import { createSqliteTaskStore } from './store/sqlite-store.js';
import type {
  HubConfig,
  ICodexRpcClient,
  IFileSandbox,
  IOAuthServer,
  IOAuthStore,
  IOpsRunner,
  ITaskStore,
} from './types.js';
import type { IWorkerAdapter } from './worker/worker-adapter.js';
import { createUiApiHandler } from './ui/api-routes.js';
import { createOpsRunner } from './ui/ops-runner.js';

export interface CreateHubServerOptions {
  divisionPolicyOptions?: DivisionPolicyOptions;
  config?: HubConfig;
  configPath?: string;
  opsRunner?: IOpsRunner;
  store?: ITaskStore;
  sandbox?: IFileSandbox;
  rpcClient?: ICodexRpcClient;
  dshAdapter?: IWorkerAdapter;
  oauthStore?: IOAuthStore;
  oauthServer?: IOAuthServer;
  requireUiToken?: boolean;
}

export interface HubServerHandle {
  server: Server;
  remoteServer: Server | null;
  oauthServer: IOAuthServer | null;
  config: HubConfig;
  url: string;
  monitorUrl: string;
  mcpLocalUrl: string;
  remoteUrl: string | null;
  remoteMcpUrl: string | null;
  taskManager: TaskManager;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export function createHubServer(options: CreateHubServerOptions = {}): HubServerHandle {
  const config = options.config ?? loadHubConfig({ configPath: options.configPath });
  const configPath = options.configPath ?? config.configPath;
  const store = options.store ?? createSqliteTaskStore(config.dbPath);
  const sandbox = options.sandbox ?? createFileSandbox(config.projects);
  const rpcClient =
    options.rpcClient ??
    createCodexRpcClient({
      binPath: config.codex.binPath,
      requestTimeoutMs: config.codex.requestTimeoutMs,
      configOverrides: config.codex.configOverrides,
      toolOutputTokenLimit: config.codex.toolOutputTokenLimit,
      transport: config.codex.transport,
      wsPort: config.codex.wsPort,
    });
  const adapter = new CodexAdapter(rpcClient, config.codex);
  const dshConfig = config.dsh ?? {
    enabled: false,
    profile: 'acp',
    defaultSandbox: 'workspace-write' as const,
  };
  const dshAdapter: IWorkerAdapter | undefined =
    options.dshAdapter ?? (dshConfig.enabled ? new DshAdapter(dshConfig) : undefined);
  const pstackRegistry = createPstackRegistry(config.pstack);
  const taskManager = new TaskManager(
    store,
    sandbox,
    adapter,
    config,
    dshAdapter ? { dsh: dshAdapter } : {},
    {
      policyPath: configPath ? join(dirname(configPath), 'division-policy.json') : undefined,
      ...options.divisionPolicyOptions,
    },
    pstackRegistry
  );

  const requireUiToken = options.requireUiToken ?? process.env.HUB_UI_REQUIRE_TOKEN === 'true';

  let boundPort = config.port;
  const formatHost = config.host.includes(':') ? `[${config.host}]` : config.host;
  const baseUrl = () => `http://${formatHost}:${boundPort}`;

  const oauthServer: IOAuthServer | null = options.oauthServer
    ? options.oauthServer
    : config.remote.enabled
      ? createOAuthServer({
          store: options.oauthStore ?? createSqliteOAuthStore(config.dbPath),
          config: config.remote,
        })
      : null;

  const handleLocalMcp = createLocalMcpHandler({
    pstackRegistry,
    localToken: config.localToken,
    taskManager,
    sandbox,
    store,
    configPath,
    getMonitorUrl: () => `${baseUrl()}/ui`,
  });

  const remoteFastBridge = createRemoteFastBridge({ config: config.remote, sandbox, store });
  const handleUiOrApi = createUiApiHandler({
    pstackRegistry,
    remoteFastBridge,
    boundHost: config.host,
    remotePort: config.remote.port,
    localToken: config.localToken,
    requireUiToken,
    store,
    configPath,
    opsRunner: options.opsRunner ?? createOpsRunner({
      hubRoot: dirname(findPackageJSON('./', import.meta.url)!),
      config: { ...config, configPath },
      dshEnabled: taskManager.hasWorker('dsh'),
    }),
    taskManager,
    sandbox,
    oauthServer: oauthServer ?? undefined,
    remoteInfo: {
      enabled: config.remote.enabled,
      publicBaseUrl: config.remote.publicBaseUrl ?? null,
    },
  });

  const server = createServer(async (req, res) => {
    try {
      const hostHeader = req.headers.host || `${formatHost}:${boundPort}`;
      const reqUrl = new URL(req.url || '/', `http://${hostHeader}`);

      if (reqUrl.pathname === '/mcp/local') {
        await handleLocalMcp(req, res);
        return;
      }

      const handled = await handleUiOrApi(req, res, reqUrl);
      if (handled) return;

      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Not found' }));
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            error: err instanceof Error ? err.message : 'Internal server error',
          })
        );
      }
    }
  });

  let boundRemotePort = config.remote.port;
  const remoteFormatHost = config.remote.host.includes(':')
    ? `[${config.remote.host}]`
    : config.remote.host;
  const remoteBaseUrl = () => `http://${remoteFormatHost}:${boundRemotePort}`;

  let remoteServer: Server | null = null;
  if (config.remote.enabled && oauthServer) {
    const handleRemoteMcp = createRemoteMcpHandler({
      pstackRegistry,
      remoteFastBridge,
      oauthServer,
      resourceUrl: config.remote.publicBaseUrl
        ? new URL(config.remote.publicBaseUrl).href.replace(/\/+$/, '') + '/mcp/remote'
        : undefined,
      taskManager,
      sandbox,
      store,
      allowRemoteDocsWrite: config.remote.allowRemoteDocsWrite,
      allowRemoteDsh: config.remote.allowRemoteDsh ?? false,
      getMonitorUrl: () => `${baseUrl()}/ui`,
    });

    remoteServer = createServer(async (req, res) => {
      try {
        const fallbackBase = config.remote.publicBaseUrl ?? remoteBaseUrl();
        const hostHeader = req.headers.host;
        const reqUrl = new URL(req.url || '/', hostHeader ? `http://${hostHeader}` : fallbackBase);
        res.once('finish', () => {
          console.log(`[remote-gw] ${req.method} ${reqUrl.pathname} -> ${res.statusCode}`);
        });

        if (reqUrl.pathname === '/mcp/remote') {
          await handleRemoteMcp(req, res);
          return;
        }

        const handled = await oauthServer.handleHttpRequest(req, res, reqUrl);
        if (handled) return;

        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Not found' }));
      } catch (err) {
        console.error('[remote-gw] request failed', err);
        if (!res.headersSent && !res.destroyed) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'Internal server error' }));
        } else if (!res.writableEnded) res.destroy();
      }
    });
    remoteServer.keepAliveTimeout = 65_000;
    remoteServer.headersTimeout = 70_000;
    remoteServer.requestTimeout = 90_000;
    remoteServer.on('connection', socket => socket.setKeepAlive(true, 15_000));
  }

  let started = false;
  let stopped = false;

  const handle: HubServerHandle = {
    server,
    remoteServer,
    oauthServer,
    get config() {
      return { ...config, trustedSsh: taskManager.getTrustedSshConfig() };
    },
    get url() {
      return baseUrl();
    },
    get monitorUrl() {
      return `${baseUrl()}/ui`;
    },
    get mcpLocalUrl() {
      return `${baseUrl()}/mcp/local`;
    },
    get remoteUrl() {
      return remoteServer ? remoteBaseUrl() : null;
    },
    get remoteMcpUrl() {
      return remoteServer ? `${remoteBaseUrl()}/mcp/remote` : null;
    },
    taskManager,
    async start() {
      if (started) return;
      started = true;
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once('error', rejectListen);
        server.listen(config.port, config.host, () => {
          server.off('error', rejectListen);
          const addr = server.address();
          if (addr && typeof addr !== 'string') {
            boundPort = addr.port;
          }
          resolveListen();
        });
      });

      if (remoteServer) {
        await new Promise<void>((resolveListen, rejectListen) => {
          remoteServer.once('error', rejectListen);
          remoteServer.listen(config.remote.port, config.remote.host, () => {
            remoteServer.off('error', rejectListen);
            const addr = remoteServer.address();
            if (addr && typeof addr !== 'string') {
              boundRemotePort = addr.port;
            }
            resolveListen();
          });
        });
      }
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        server.closeAllConnections?.();
      });
      if (remoteServer) {
        await new Promise<void>((resolveClose) => {
          remoteServer.close(() => resolveClose());
          remoteServer.closeAllConnections?.();
        });
      }
      const results = await Promise.allSettled([remoteFastBridge.close(), taskManager.shutdown()]);
      for (const result of results) {
        if (result.status === 'rejected') console.error('[hub] shutdown failed', result.reason);
      }
      oauthServer?.close();
    },
  };

  return handle;
}

function isDirectEntrypoint(): boolean {
  if (!process.argv[1]) return false;
  return resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);
}

async function runCli(): Promise<void> {
  const config = loadHubConfig();
  const rulesPath = 'ai-collab-hub/rules/AGENTS.md';
  const hub = createHubServer({ config, divisionPolicyOptions: {
    pluginAgentsPaths: config.configPath ? [
      join(homedir(), '.gemini/config/plugins', rulesPath),
    ] : [],
  } });
  await hub.start();

  console.log('[ai-collab-hub] Hub started');
  console.log(`  Monitor UI : ${hub.monitorUrl}`);
  console.log(`  Local MCP  : ${hub.mcpLocalUrl}`);
  if (hub.config.remote.enabled && hub.remoteUrl) {
    console.log(`  Remote GW  : ${hub.remoteUrl}`);
    console.log(`  Remote MCP : ${hub.remoteMcpUrl}`);
    console.log(`  Remote Pub : ${hub.config.remote.publicBaseUrl ?? '(unset)'}`);
  } else {
    console.log('  Remote GW  : disabled');
  }
  console.log(`  Transport  : ${hub.config.codex.transport}`);
  console.log(`  DSH Worker : ${hub.taskManager.hasWorker('dsh') ? `enabled (profile=${hub.config.dsh?.profile ?? 'acp'})` : 'disabled'}`);
  console.log(`  Projects   : ${hub.config.projects.length}`);
  if (hub.config.localTokenGenerated) {
    console.log('  Local Token: generated ephemeral token for this run (set HUB_LOCAL_TOKEN or config/hub.json for stable MCP auth)');
  } else {
    console.log('  Local Token: loaded from config/env');
  }

  let exiting = false;
  const shutdown = async (signal: string) => {
    if (exiting) return;
    exiting = true;
    console.log(`\n[ai-collab-hub] Received ${signal}, shutting down...`);
    await hub.stop();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('message', message => {
    if (message && typeof message === 'object' && 'type' in message && message.type === 'hub:shutdown') {
      void shutdown('IPC');
    }
  });
}

if (isDirectEntrypoint()) {
  runCli().catch((err) => {
    console.error('[ai-collab-hub] Fatal startup error:', err);
    process.exitCode = 1;
  });
}
