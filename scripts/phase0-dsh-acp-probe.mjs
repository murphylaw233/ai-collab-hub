import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, '..');
const LIVE_TURN = process.argv.includes('--live-turn');
const PERMISSION_TEST = process.argv.includes('--permission-test');
const TIMEOUT_MS = 60_000;

function resolveDshLaunch() {
  if (process.env.DSH_BIN && existsSync(process.env.DSH_BIN)) {
    const bin = process.env.DSH_BIN;
    const ext = extname(bin).toLowerCase();
    if (ext === '.cmd' || ext === '.bat') {
      return {
        command: bin,
        argsPrefix: [],
        env: {},
        usesCmd: true,
        kind: 'env:DSH_BIN(.cmd)',
      };
    }
    return { command: bin, argsPrefix: [], env: {}, usesCmd: false, kind: 'env:DSH_BIN' };
  }

  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) {
    const appDir = join(localAppData, 'Programs', 'DeepSeek Harness');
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
        kind: 'desktop-electron-node',
      };
    }
  }

  return {
    command: process.platform === 'win32' ? 'dsh.cmd' : 'dsh',
    argsPrefix: [],
    env: {},
    usesCmd: process.platform === 'win32',
    kind: 'path:dsh',
  };
}

class AcpProbeClient {
  constructor(launch, extraEnv = {}) {
    this.launch = launch;
    this.extraEnv = extraEnv;
    this.nextId = 1;
    this.pending = new Map();
    this.notifications = [];
    this.serverRequests = [];
    this.stderrLines = [];
    this.closed = false;
  }

  start() {
    const args = [...this.launch.argsPrefix, '--profile', 'acp'];
    const baseEnv = {
      ...process.env,
      PYTHONUTF8: '1',
      PYTHONIOENCODING: 'utf-8',
      ...this.launch.env,
      ...this.extraEnv,
    };
    const spawnOpts = {
      cwd: PROJECT_ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    };
    if (this.launch.usesCmd) {
      const env = { ...baseEnv };
      const commandLine = [this.launch.command, ...args]
        .map((arg, index) => {
          const name = `DSH_PROBE_ARG_${index}`;
          env[name] = arg;
          return `"%${name}%"`;
        })
        .join(' ');
      this.child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/v:off', '/c', `"${commandLine}"`], {
        ...spawnOpts,
        env,
        windowsVerbatimArguments: true,
      });
    } else {
      this.child = spawn(this.launch.command, args, {
        ...spawnOpts,
        env: baseEnv,
      });
    }

    this.rlOut = readline.createInterface({ input: this.child.stdout });
    this.rlOut.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        this.stderrLines.push(`[stdout-non-json] ${trimmed}`);
        return;
      }
      this.#handleMessage(msg);
    });

    this.rlErr = readline.createInterface({ input: this.child.stderr });
    this.rlErr.on('line', (line) => {
      if (line.trim()) this.stderrLines.push(line.trim());
    });

    this.exitPromise = new Promise((resolveExit) => {
      this.child.on('exit', (code, signal) => {
        this.closed = true;
        for (const [, p] of this.pending) {
          p.reject(new Error(`dsh acp exited unexpectedly (code=${code}, signal=${signal})`));
        }
        this.pending.clear();
        resolveExit({ code, signal });
      });
      this.child.on('error', (err) => {
        this.closed = true;
        for (const [, p] of this.pending) p.reject(err);
        this.pending.clear();
      });
    });
  }

  #handleMessage(msg) {
    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== null && msg.id !== undefined;
    const hasMethod = typeof msg.method === 'string';

    if (hasId && hasMethod) {
      this.serverRequests.push(msg);
      // Respond gracefully to permission requests in probe mode by rejecting/cancelling
      if (msg.method === 'session/request_permission') {
        const options = Array.isArray(msg.params?.options) ? msg.params.options : [];
        const rejectOpt = options.find((o) => o?.kind === 'reject_once' || o?.kind === 'reject_always');
        if (rejectOpt?.optionId) {
          this.#sendRaw({
            jsonrpc: '2.0',
            id: msg.id,
            result: { outcome: { outcome: 'selected', optionId: rejectOpt.optionId } },
          });
        } else {
          this.#sendRaw({
            jsonrpc: '2.0',
            id: msg.id,
            result: { outcome: { outcome: 'cancelled' } },
          });
        }
        return;
      }
      this.#sendRaw({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: `Unsupported server request in probe: ${msg.method}` },
      });
      return;
    }

    if (hasId && !hasMethod) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(new Error(`RPC error (${msg.error.code}): ${msg.error.message} ${JSON.stringify(msg.error.data ?? '')}`));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    if (hasMethod) {
      this.notifications.push(msg);
    }
  }

  #sendRaw(payload) {
    if (this.closed || !this.child?.stdin?.writable) {
      throw new Error('Cannot write to closed dsh acp stdin');
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  request(method, params, timeoutMs = TIMEOUT_MS) {
    const id = this.nextId++;
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectReq(new Error(`RPC timeout after ${timeoutMs}ms for ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolveReq, reject: rejectReq, timer });
      const msg = { jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) };
      this.#sendRaw(msg);
    });
  }

  async stop() {
    if (this.closed) return;
    try {
      this.child.stdin.end();
    } catch {
      // ignore
    }
    await Promise.race([
      this.exitPromise,
      new Promise((r) => setTimeout(r, 2500)),
    ]);
    if (!this.closed) {
      this.child.kill();
      await Promise.race([this.exitPromise, new Promise((r) => setTimeout(r, 1500))]);
    }
  }
}

async function main() {
  const launch = resolveDshLaunch();
  console.log('[probe] launch:', JSON.stringify(launch));

  const client = new AcpProbeClient(launch, {
    DSH_PERMISSION_MODE: PERMISSION_TEST ? 'workspace-write' : 'read-only',
  });
  client.start();

  try {
    const initRes = await client.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'ai-collab-hub-dsh-probe', version: '0.1.0' },
    });
    console.log('[probe] initialize result:', JSON.stringify(initRes, null, 2));

    const sessionRes = await client.request('session/new', {
      cwd: PROJECT_ROOT,
      mcpServers: [],
    });
    console.log('[probe] session/new result:', JSON.stringify(sessionRes, null, 2));

    if (LIVE_TURN && sessionRes?.sessionId) {
      // Pick deepseek-account model if no DEEPSEEK_API_KEY is set
      const modelOpt = (sessionRes.configOptions ?? []).find((c) => c.id === 'model');
      const accountGroup = (modelOpt?.options ?? []).find((g) => g.group === 'deepseek-account');
      const preferredModel = accountGroup?.options?.[0]?.value;
      if (!process.env.DEEPSEEK_API_KEY && preferredModel) {
        const setModelRes = await client.request('session/set_config_option', {
          sessionId: sessionRes.sessionId,
          configId: 'model',
          value: preferredModel,
        });
        console.log('[probe] set_config_option(model) ->', preferredModel, 'ok:', Boolean(setModelRes));
      }

      const promptText = PERMISSION_TEST
        ? 'Run the shell command `echo hello-dsh-permission` to test command execution.'
        : 'Do not modify any files. Read package.json and reply ONLY with valid JSON matching {"verdict":"completed","summary":"...","risks_or_disagreements":[],"changed_files":[],"verification_output":"...","next_suggested_action":null}.';

      const promptRes = await client.request('session/prompt', {
        sessionId: sessionRes.sessionId,
        prompt: [{ type: 'text', text: promptText }],
      }, 90_000);
      console.log('[probe] session/prompt result:', JSON.stringify(promptRes, null, 2));
      console.log('[probe] notification count:', client.notifications.length);
      const updateTypes = {};
      for (const n of client.notifications) {
        const key = `${n.method}:${n.params?.update?.sessionUpdate ?? 'none'}`;
        updateTypes[key] = (updateTypes[key] ?? 0) + 1;
      }
      console.log('[probe] notification breakdown:', JSON.stringify(updateTypes, null, 2));
      console.log('[probe] sample notifications by type:');
      const seenTypes = new Set();
      for (const n of client.notifications) {
        const key = `${n.method}:${n.params?.update?.sessionUpdate ?? 'none'}`;
        if (!seenTypes.has(key)) {
          seenTypes.add(key);
          console.log('  FIRST', key, '=>', JSON.stringify(n).slice(0, 600));
        }
      }
      console.log('  LAST 2 =>', client.notifications.slice(-2).map((n) => JSON.stringify(n).slice(0, 400)));
      if (client.serverRequests.length > 0) {
        console.log('[probe] serverRequests:', JSON.stringify(client.serverRequests, null, 2));
      }
    }
  } finally {
    await client.stop();
    if (client.stderrLines.length > 0) {
      console.log('[probe] stderr (last 15 lines):');
      for (const line of client.stderrLines.slice(-15)) {
        console.log('  ', line);
      }
    }
  }
}

main().catch((err) => {
  console.error('[probe] FAILED:', err);
  process.exit(1);
});
