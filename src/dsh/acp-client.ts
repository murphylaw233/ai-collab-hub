import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { extname, join } from 'node:path';
import readline from 'node:readline';
import type {
  CodexTransportInfo,
  ICodexRpcClient,
  IncomingServerRequest,
  InitializeResultSummary,
} from '../types.js';

const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const SHUTDOWN_WAIT_MS = 2_500;
const MAX_STDERR_LINES = 80;

type RequestId = string | number;
type ExitInfo = { code: number | null; signal: string | null };

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
}

interface AcpSession {
  child: ChildProcessWithoutNullStreams;
  usesCmd: boolean;
  pending: Map<RequestId, PendingRequest>;
  rlOut: readline.Interface;
  rlErr: readline.Interface;
  ready: boolean;
  closed: boolean;
  startup?: Promise<InitializeResultSummary>;
  shutdown?: Promise<void>;
}

export interface DshLaunchSpec {
  command: string;
  argsPrefix: string[];
  env: Record<string, string>;
  usesCmd: boolean;
}

export interface DshAcpClientOptions {
  binPath?: string;
  profile?: string;
  permissionMode: 'read-only' | 'workspace-write' | 'danger-full-access';
  cwd?: string;
  requestTimeoutMs?: number;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

export function resolveDshLaunch(binPath?: string): DshLaunchSpec {
  const configured = binPath?.trim() || process.env.DSH_BIN?.trim();
  if (configured) {
    if (!existsSync(configured)) {
      throw new Error(`Configured DSH binary not found: ${configured}`);
    }
    const ext = extname(configured).toLowerCase();
    if (ext === '.js' || ext === '.mjs') {
      return {
        command: process.execPath,
        argsPrefix: [configured],
        env: {},
        usesCmd: false,
      };
    }
    if (ext === '.cmd' || ext === '.bat') {
      return {
        command: configured,
        argsPrefix: [],
        env: {},
        usesCmd: true,
      };
    }
    return {
      command: configured,
      argsPrefix: [],
      env: {},
      usesCmd: false,
    };
  }

  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    const appDir = join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness');
    const exePath = join(appDir, 'DeepSeek Harness.exe');
    const cliEntry = join(
      appDir,
      'resources',
      'app.asar',
      'dsh',
      'node_modules',
      '@deepseek-ai',
      'dsh-desktop-host',
      'lib',
      'cli.js'
    );
    if (existsSync(exePath)) {
      return {
        command: exePath,
        argsPrefix: ['--expose-internals', cliEntry],
        env: { ELECTRON_RUN_AS_NODE: '1' },
        usesCmd: false,
      };
    }
  }

  return {
    command: process.platform === 'win32' ? 'dsh.cmd' : 'dsh',
    argsPrefix: [],
    env: {},
    usesCmd: process.platform === 'win32',
  };
}

function spawnDshProcess(
  spec: DshLaunchSpec,
  args: string[],
  extraEnv: Record<string, string>,
  cwd?: string
): ChildProcessWithoutNullStreams {
  const baseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PYTHONUTF8: process.env.PYTHONUTF8 ?? '1',
    PYTHONIOENCODING: process.env.PYTHONIOENCODING ?? 'utf-8',
    ...spec.env,
    ...extraEnv,
  };
  const spawnOpts = {
    cwd,
    env: baseEnv,
    windowsHide: true,
    stdio: 'pipe' as const,
  };

  if (spec.usesCmd) {
    const env: NodeJS.ProcessEnv = { ...baseEnv };
    const fullArgs = [spec.command, ...spec.argsPrefix, ...args];
    const command = fullArgs
      .map((arg, index) => {
        const name = `DSH_ACP_ARG_${index}`;
        env[name] = arg;
        return `"%${name}%"`;
      })
      .join(' ');
    return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/v:off', '/c', `"${command}"`], {
      ...spawnOpts,
      env,
      windowsVerbatimArguments: true,
    });
  }

  return spawn(spec.command, [...spec.argsPrefix, ...args], spawnOpts);
}

async function killDshProcess(session: AcpSession): Promise<void> {
  const { child } = session;
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  if (process.platform === 'win32') {
    await new Promise<void>((resolveKill) => {
      const killer = spawn('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.once('error', () => resolveKill());
      killer.once('exit', () => resolveKill());
    });
  }
  if (child.exitCode === null && child.signalCode === null) {
    child.kill();
  }
}

/**
 * Bidirectional JSON-RPC 2.0 over stdio client for `dsh --profile acp`.
 */
export class DshAcpClient implements ICodexRpcClient {
  private session?: AcpSession;
  private nextId = 1;
  private readonly stderrLines: string[] = [];
  private readonly notifications = new Set<(method: string, params: unknown) => void>();
  private readonly serverRequests = new Set<(req: IncomingServerRequest) => void>();
  private readonly exits = new Set<(info: ExitInfo) => void>();

  constructor(private readonly options: DshAcpClientOptions) {}

  start(): Promise<InitializeResultSummary> {
    if (this.session?.shutdown) {
      return Promise.reject(new Error('DSH ACP process is stopping'));
    }
    if (this.session?.startup) {
      return this.session.startup;
    }

    const profile = (this.options.profile || 'acp').trim();
    if (!/^[a-zA-Z0-9._-]+$/.test(profile)) {
      return Promise.reject(new Error(`Invalid DSH profile "${profile}"; expected [a-zA-Z0-9._-]+`));
    }
    const spec = resolveDshLaunch(this.options.binPath);
    const child = spawnDshProcess(
      spec,
      ['--profile', profile],
      { DSH_PERMISSION_MODE: this.options.permissionMode },
      this.options.cwd
    );

    const rlOut = readline.createInterface({ input: child.stdout });
    const rlErr = readline.createInterface({ input: child.stderr });

    const session: AcpSession = {
      child,
      usesCmd: spec.usesCmd,
      pending: new Map(),
      rlOut,
      rlErr,
      ready: false,
      closed: false,
    };
    this.session = session;
    this.stderrLines.length = 0;

    rlOut.on('line', (line) => this.handleStdoutLine(session, line));
    rlErr.on('line', (line) => {
      const trimmed = line.trim();
      if (trimmed) this.pushStderr(trimmed);
    });

    child.on('exit', (code, signal) => {
      if (session.closed) return;
      session.closed = true;
      session.ready = false;
      this.rejectAllPending(
        session,
        new Error(`DSH ACP exited unexpectedly (code=${code}, signal=${signal})`)
      );
      rlOut.close();
      rlErr.close();
      if (this.session === session) {
        this.session = undefined;
      }
      for (const listener of this.exits) {
        listener({ code, signal });
      }
    });

    child.on('error', (err) => {
      if (session.closed) return;
      session.closed = true;
      session.ready = false;
      this.rejectAllPending(session, asError(err));
      rlOut.close();
      rlErr.close();
      if (this.session === session) {
        this.session = undefined;
      }
    });

    session.startup = this.initialize(session).catch(async (err) => {
      const error = asError(err);
      await this.shutdownSession(session, error);
      throw error;
    });
    return session.startup;
  }

  stop(): Promise<void> {
    const session = this.session;
    return session ? this.shutdownSession(session, new Error('DSH ACP stopped')) : Promise.resolve();
  }

  isRunning(): boolean {
    return this.session?.ready === true && !this.session.closed;
  }

  getTransportInfo(): CodexTransportInfo {
    return {
      transport: 'stdio',
      wsUrl: null,
      wsTokenEnvVar: null,
      wsToken: null,
    };
  }

  getRecentStderr(): readonly string[] {
    return this.stderrLines.slice();
  }

  request<T = unknown>(method: string, params?: unknown, timeoutMs?: number, signal?: AbortSignal): Promise<T> {
    const session = this.session;
    if (!session?.ready || session.closed) {
      return Promise.reject(new Error('DSH ACP is not initialized'));
    }
    return this.sendRequest<T>(session, method, params, timeoutMs, signal);
  }

  notify(method: string, params?: unknown): void {
    const session = this.session;
    if (!session?.ready || session.closed) {
      throw new Error('DSH ACP is not initialized');
    }
    this.sendRaw(session, {
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    });
  }

  respondToServerRequest(id: RequestId, result: unknown): void {
    const session = this.session;
    if (!session || session.closed) return;
    this.sendRaw(session, {
      jsonrpc: '2.0',
      id,
      result: result === undefined ? null : result,
    });
  }

  rejectServerRequest(id: RequestId, code: number, message: string): void {
    const session = this.session;
    if (!session || session.closed) return;
    this.sendRaw(session, {
      jsonrpc: '2.0',
      id,
      error: { code, message },
    });
  }

  onNotification(handler: (method: string, params: unknown) => void): () => void {
    this.notifications.add(handler);
    return () => this.notifications.delete(handler);
  }

  onServerRequest(handler: (req: IncomingServerRequest) => void): () => void {
    this.serverRequests.add(handler);
    return () => this.serverRequests.delete(handler);
  }

  onExit(handler: (info: ExitInfo) => void): () => void {
    this.exits.add(handler);
    return () => this.exits.delete(handler);
  }

  private async initialize(session: AcpSession): Promise<InitializeResultSummary> {
    const raw = asRecord(
      await this.sendRequest(
        session,
        'initialize',
        {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: 'ai-collab-hub', version: '0.1.0' },
        },
        this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
      )
    );
    session.ready = true;
    const agentInfo = asRecord(raw.agentInfo);
    const name = asString(agentInfo.name);
    const version = asString(agentInfo.version);
    return {
      userAgent: name ? `${name}${version ? `/${version}` : ''}` : 'deepseek-harness-acp',
      platformFamily: process.platform,
      platformOs: process.platform,
      raw,
    };
  }

  private sendRequest<T>(
    session: AcpSession,
    method: string,
    params: unknown,
    timeoutMs?: number,
    signal?: AbortSignal
  ): Promise<T> {
    const id = this.nextId++;
    const effectiveTimeout = timeoutMs ?? this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

    return new Promise<T>((resolveReq, rejectReq) => {
      const entry: PendingRequest = {
        resolve: (value) => resolveReq(value as T),
        reject: rejectReq,
      };
      if (signal) {
        const abort = () => {
          if (entry.timer) clearTimeout(entry.timer);
          session.pending.delete(id);
          rejectReq(signal.reason);
        };
        if (signal.aborted) return abort();
        signal.addEventListener('abort', abort, { once: true });
      }
      if (effectiveTimeout > 0) {
        entry.timer = setTimeout(() => {
          session.pending.delete(id);
          rejectReq(new Error(`DSH ACP timeout after ${effectiveTimeout}ms for ${method}`));
        }, effectiveTimeout);
      }
      session.pending.set(id, entry);
      try {
        this.sendRaw(session, {
          jsonrpc: '2.0',
          id,
          method,
          ...(params !== undefined ? { params } : {}),
        });
      } catch (err) {
        if (entry.timer) clearTimeout(entry.timer);
        session.pending.delete(id);
        rejectReq(asError(err));
      }
    });
  }

  private sendRaw(session: AcpSession, payload: Record<string, unknown>): void {
    if (session.closed || !session.child.stdin.writable) {
      throw new Error('Cannot write to closed DSH ACP stdin');
    }
    session.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private handleStdoutLine(session: AcpSession, line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        this.pushStderr(`[stdout-non-object] ${trimmed}`);
        return;
      }
      msg = parsed as Record<string, unknown>;
    } catch {
      // DSH plugins occasionally print non-JSON startup logs to stdout.
      this.pushStderr(`[stdout-non-json] ${trimmed}`);
      return;
    }

    const hasId =
      Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== null && msg.id !== undefined;
    const hasMethod = typeof msg.method === 'string';

    if (hasId && hasMethod) {
      const req: IncomingServerRequest = {
        id: msg.id as RequestId,
        method: msg.method as string,
        params: msg.params,
      };
      if (this.serverRequests.size === 0) {
        this.rejectServerRequest(req.id, -32601, `Unhandled server request: ${req.method}`);
        return;
      }
      for (const listener of this.serverRequests) {
        listener(req);
      }
      return;
    }

    if (hasId && !hasMethod) {
      const pending = session.pending.get(msg.id as RequestId);
      if (!pending) return;
      session.pending.delete(msg.id as RequestId);
      if (pending.timer) clearTimeout(pending.timer);
      if (msg.error && typeof msg.error === 'object') {
        const errObj = msg.error as { code?: unknown; message?: unknown; data?: unknown };
        const detail = errObj.data !== undefined ? ` (${JSON.stringify(errObj.data)})` : '';
        pending.reject(
          new Error(`DSH ACP error (${String(errObj.code ?? -32000)}): ${String(errObj.message ?? 'Unknown error')}${detail}`)
        );
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    if (hasMethod) {
      for (const listener of this.notifications) {
        listener(msg.method as string, msg.params);
      }
    }
  }

  private rejectAllPending(session: AcpSession, error: Error): void {
    for (const [, pending] of session.pending) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(error);
    }
    session.pending.clear();
  }

  private pushStderr(line: string): void {
    this.stderrLines.push(line);
    if (this.stderrLines.length > MAX_STDERR_LINES) {
      this.stderrLines.shift();
    }
  }

  private async shutdownSession(session: AcpSession, reason: Error): Promise<void> {
    if (session.shutdown) return session.shutdown;
    session.shutdown = (async () => {
      session.closed = true;
      session.ready = false;
      this.rejectAllPending(session, reason);
      try {
        session.child.stdin.end();
      } catch {
        // ignore
      }
      let waitTimer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          new Promise<void>((resolveExit) => {
            if (session.child.exitCode !== null || session.child.signalCode !== null) {
              resolveExit();
              return;
            }
            session.child.once('exit', () => resolveExit());
          }),
          new Promise<void>((r) => {
            waitTimer = setTimeout(r, SHUTDOWN_WAIT_MS);
            waitTimer.unref?.();
          }),
        ]);
      } finally {
        if (waitTimer) clearTimeout(waitTimer);
      }
      await killDshProcess(session);
      session.rlOut.close();
      session.rlErr.close();
      if (this.session === session) {
        this.session = undefined;
      }
    })();
    return session.shutdown;
  }
}

export function createDshAcpClient(options: DshAcpClientOptions): DshAcpClient {
  return new DshAcpClient(options);
}
