import { execFile, spawn } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HOST = '127.0.0.1';
const WINDOWS = process.platform === 'win32';
const UI_HEADER = 'ai-collab-hub-ui';
// Bootstrap must work before node_modules or the TypeScript build exists.
const ACTIONS = ['install', 'setup:local', 'typecheck', 'build', 'test', 'probe:dsh'];
const MODES = ['codex_only', 'dsh_only', 'dual', 'remote_hybrid'];
const EXTERNAL = 'Hub is running externally (not started by this launcher); stop it from its own terminal or hub-ctl.';

function constantTimeEquals(a, b) {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function commandExistsOnPath(root, command) {
  if (!command) return false;
  if (isAbsolute(command) || command.includes('/') || command.includes('\\')) {
    return existsSync(resolve(root, command));
  }
  if (existsSync(resolve(root, command))) return true;
  for (const dir of (process.env.PATH || '').split(delimiter)) {
    const trimmed = dir.trim();
    if (trimmed && existsSync(join(trimmed, command))) return true;
  }
  return false;
}

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 16 * 1024) throw httpError(413, 'Launcher request body is too large');
    chunks.push(chunk);
  }
  if (!size) return {};
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch { /* Invalid JSON and non-object inputs have the same response. */ }
  throw httpError(400, 'Expected a JSON object');
}

function parsePort(value, min) {
  const port = Number(value);
  if (!/^\d+$/.test(String(value)) || !Number.isInteger(port) || port < min || port > 65535) {
    throw new Error('Invalid port: ' + value);
  }
  return port;
}

function loadConfigSafe(path) {
  if (!existsSync(path)) return { config: {}, error: null };
  try {
    const config = JSON.parse(readFileSync(path, 'utf8'));
    if (config && typeof config === 'object' && !Array.isArray(config)) return { config, error: null };
  } catch { /* Avoid exposing potentially sensitive config text in JSON parse errors. */ }
  return { config: {}, error: 'Unable to parse Hub configuration JSON at ' + path };
}

function dshSnapshot(root, config) {
  const configured = (process.env.DSH_BIN || config.binPath || '').trim();
  let command = WINDOWS ? 'dsh.cmd' : 'dsh';
  if (configured) {
    command = existsSync(resolve(root, configured)) ? configured : null;
    if (command && /\.m?js$/i.test(command)) command = process.execPath;
  } else if (WINDOWS && process.env.LOCALAPPDATA) {
    const desktop = resolve(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe');
    if (existsSync(desktop)) command = desktop;
  }
  return {
    enabled: process.env.DSH_ENABLED ? process.env.DSH_ENABLED === 'true' : config.enabled ?? false,
    profile: process.env.DSH_PROFILE || config.profile || 'acp',
    command, found: commandExistsOnPath(root, command),
  };
}

async function killTree(child) {
  if (!child.pid) return;
  if (WINDOWS) {
    await promisify(execFile)('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true });
  } else {
    // Children are spawned in a private process group on POSIX.
    process.kill(-child.pid, 'SIGKILL');
  }
}

function normalizeWinPath(inputPath) {
  if (!WINDOWS) return inputPath;
  if (inputPath.startsWith('\\\\?\\UNC\\')) return '\\\\' + inputPath.slice(8);
  if (inputPath.startsWith('\\\\?\\')) return inputPath.slice(4);
  return inputPath;
}

async function runNpm(root, action, shutdown) {
  const args = action === 'install' ? ['install'] : ['run', action];
  const startedAt = Date.now();
  const safeRoot = normalizeWinPath(root);
  const npmCli = WINDOWS ? resolve(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js') : null;
  const useNodeNpm = Boolean(npmCli && existsSync(npmCli));
  const command = useNodeNpm ? process.execPath : (WINDOWS ? 'cmd.exe' : 'npm');
  const spawnArgs = useNodeNpm ? [npmCli, ...args] : (WINDOWS ? ['/d', '/s', '/c', 'npm.cmd', ...args] : args);
  const child = spawn(command, spawnArgs, {
    cwd: safeRoot, detached: !WINDOWS, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  let remaining = 32768;
  function append(chunk) {
    if (!remaining) return;
    const bytes = Buffer.from(chunk);
    output += bytes.length <= remaining ? chunk
      : new TextDecoder().decode(bytes.subarray(0, remaining), { stream: true });
    remaining = Math.max(0, remaining - bytes.length);
  }
  child.stdout.setEncoding('utf8').on('data', append);
  child.stderr.setEncoding('utf8').on('data', append);
  child.on('error', err => append(err.message));
  const cancel = AbortSignal.any([shutdown, AbortSignal.timeout(120_000)]);
  const terminate = () => { void killTree(child).catch(() => child.kill('SIGKILL')); };
  cancel.addEventListener('abort', terminate, { once: true });
  try {
    const exitCode = await new Promise(done => child.once('close', done));
    const finishedAt = Date.now();
    return { action, exitCode, ok: exitCode === 0 && !cancel.aborted, startedAt, finishedAt,
      durationMs: finishedAt - startedAt, output };
  } finally {
    cancel.removeEventListener('abort', terminate);
  }
}

function forwardHeaders(headers) {
  const result = { ...headers };
  for (const name of ['connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate',
    'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', ...(headers.connection || '').split(',')]) {
    delete result[name.trim().toLowerCase()];
  }
  return result;
}

function proxy(req, res, target) {
  const headers = { ...forwardHeaders(req.headers), host: target.host };
  // Node needs explicit framing for a streamed DELETE with no Content-Length.
  if (req.headers['transfer-encoding']) headers['transfer-encoding'] = 'chunked';
  const upstream = request(target, { path: req.url, method: req.method, headers }, incoming => {
    res.writeHead(incoming.statusCode, forwardHeaders(incoming.headers));
    res.flushHeaders(); // An SSE upstream may send headers well before the first event.
    incoming.on('error', () => res.destroy());
    incoming.pipe(res);
  });
  upstream.on('error', () => {
    if (res.destroyed) return;
    if (res.headersSent) res.destroy();
    else json(res, 503, { error: 'Collab Hub is not running', hubStopped: true });
  });
  res.once('close', () => upstream.destroy());
  req.once('error', () => upstream.destroy());
  req.pipe(upstream);
}

// Keep tails across chunk boundaries and bound unterminated lines as well as completed lines.
function captureLines(stream, logs) {
  let tail = '';
  const push = line => {
    logs.push(line.replace(/\r$/, '').slice(-4096));
    if (logs.length > 120) logs.shift();
  };
  stream.setEncoding('utf8').on('data', chunk => {
    const lines = (tail + chunk).split('\n');
    tail = lines.pop().slice(-4096);
    lines.forEach(push);
  });
  stream.on('end', () => { if (tail) push(tail); });
}

async function exitedWithin(exited, ms) {
  let timer;
  try {
    return await Promise.race([exited.then(() => true), new Promise(done => { timer = setTimeout(done, ms, false); })]);
  } finally {
    clearTimeout(timer);
  }
}

export function createWorkbenchServer(options = {}) {
  if (options.host !== undefined && options.host !== HOST) throw new Error('Launcher requires 127.0.0.1');
  const port = parsePort(options.port ?? process.env.WORKBENCH_PORT ?? 3788, 0);
  const hubPort = parsePort(options.hubPort ?? process.env.HUB_PORT ?? 3789, 1);
  const hubHost = options.hubHost ?? HOST;
  if (![HOST, 'localhost', '::1'].includes(hubHost)) throw new Error('Hub must use a loopback host');
  if (port === hubPort) throw new Error('Launcher and Hub ports must differ');
  const hubUrl = 'http://' + (hubHost === '::1' ? '[::1]' : hubHost) + ':' + hubPort;
  const target = new URL(hubUrl);
  const root = normalizeWinPath(resolve(options.repoRoot ?? DEFAULT_ROOT));
  const entry = resolve(root, options.hubEntry ?? 'dist/src/index.js');
  const html = resolve(root, options.uiHtmlPath ?? 'src/ui/index.html');
  const configPath = resolve(root, process.env.HUB_CONFIG_PATH || 'config/hub.json');
  const shutdown = new AbortController();
  const logs = [];
  let managed = null;
  let starting = false;
  let stopping = false;
  let transition = null;
  let closePromise = null;
  let runningOp = null;
  let pendingOp = null;
  let lastOp = null;
  let lastError = null;
  let boundPort = port;

  function envSnapshot() {
    const { config, error: configError } = loadConfigSafe(configPath);
    return {
      nodeVersion: process.version, platform: process.platform, hubRoot: root,
      configPath: existsSync(configPath) ? configPath : null,
      configError,
      hasNodeModules: existsSync(resolve(root, 'node_modules')), hasDistBuild: existsSync(entry),
      codexTransport: process.env.CODEX_TRANSPORT || config.codex?.transport || 'ws',
      dsh: dshSnapshot(root, config.dsh ?? {}), allowedNpmActions: [...ACTIONS], runningOp, lastOp,
    };
  }

  async function npmAction(action) {
    if (!ACTIONS.includes(action)) throw httpError(400, 'Invalid npm action');
    if (runningOp) throw httpError(409, 'npm ' + runningOp + ' is already running');
    shutdown.signal.throwIfAborted();
    runningOp = action;
    try {
      pendingOp = options.opsRunner ? options.opsRunner.runNpmAction(action) : runNpm(root, action, shutdown.signal);
      lastOp = await pendingOp;
      return lastOp;
    } finally {
      runningOp = pendingOp = null;
    }
  }

  async function prepare(action) {
    const result = await npmAction(action);
    if (result.exitCode !== 0 || !result.ok) throw new Error('npm ' + action + ' failed; see /launcher/env lastOp');
  }

  function requireTokenEnabled() {
    return process.env.HUB_UI_REQUIRE_TOKEN === 'true';
  }

  function expectedLocalToken() {
    return process.env.HUB_LOCAL_TOKEN || loadConfigSafe(configPath).config.localToken || '';
  }

  function assertLauncherAuth(req) {
    if (!requireTokenEnabled()) return;
    const headerToken = req.headers['x-hub-token'];
    const tokenStr = Array.isArray(headerToken) ? headerToken[0] : headerToken;
    const expected = expectedLocalToken();
    if (!tokenStr || !expected || !constantTimeEquals(tokenStr, expected)) {
      throw httpError(401, 'Unauthorized: invalid X-Hub-Token');
    }
  }

  function tokenHeaders(token) {
    const value = requireTokenEnabled() ? token : (token || expectedLocalToken());
    return value ? { 'X-Hub-Token': value } : {};
  }

  // The node:http client also works on loopback ports restricted by browser-style fetch.
  function hubRequest(path, token, timeout, body) {
    const headers = tokenHeaders(token);
    if (body) Object.assign(headers, { 'Content-Type': 'application/json', 'X-Requested-With': UI_HEADER });
    return new Promise((done, fail) => {
      const req = request(target, {
        path, method: body ? 'POST' : 'GET', headers, signal: AbortSignal.timeout(timeout),
      }, res => {
        const chunks = [];
        let size = 0;
        res.on('error', fail);
        res.on('data', chunk => {
          size += chunk.length;
          if (size > 1024 * 1024) req.destroy(new Error('Hub response is too large'));
          else chunks.push(chunk);
        });
        res.on('end', () => {
          let data;
          try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* Report HTTP status below. */ }
          done({ code: res.statusCode, data });
        });
      });
      req.on('error', fail);
      req.end(body && JSON.stringify(body));
    });
  }

  async function probe(token, timeout = 1500) {
    try {
      const { code, data } = await hubRequest('/api/health', token, timeout);
      if (code >= 200 && code < 300 && data && typeof data === 'object' && !Array.isArray(data)) return { health: data };
      return { health: null, error: 'Invalid Hub health response (HTTP ' + code + ')' };
    } catch (err) {
      if (err.code === 'ECONNREFUSED') return { health: null, offline: true };
      return { health: null, error: 'Hub health probe failed: ' + err.message };
    }
  }

  async function status(token) {
    const { configError } = (() => {
      const loaded = loadConfigSafe(configPath);
      return { configError: loaded.error };
    })();
    const { health, error } = await probe(token);
    return { launcher: true, port: boundPort, hubHost, hubPort, hubUrl, hubRunning: !!health,
      managedPid: managed?.child.pid ?? null, managedByLauncher: !!managed, starting, stopping,
      lastError: lastError || configError || error || null, configError, recentLogs: [...logs], health };
  }

  async function setMode(mode, token) {
    if (mode === undefined) return;
    const { code, data } = await hubRequest('/api/collab-mode', token, 5000, { mode });
    if (code < 200 || code >= 300) throw httpError(code, data?.error || 'Hub rejected collaboration mode: ' + mode);
  }

  function spawnManaged() {
    const child = (options.spawnHub ?? spawn)(process.execPath, [entry], {
      cwd: root, env: { ...process.env, HUB_HOST: hubHost, HUB_PORT: String(hubPort) },
      windowsHide: true, detached: !WINDOWS, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    const record = { child, expectedExit: false };
    managed = record;
    captureLines(child.stdout, logs);
    captureLines(child.stderr, logs);
    record.exited = new Promise(done => {
      function finish(reason) {
        if (managed === record) {
          managed = null;
          if (!record.expectedExit) lastError = reason;
        }
        done();
      }
      child.once('exit', (code, signal) => finish('Hub exited (' + (signal ?? code) + ')'));
      child.on('error', err => {
        if (!child.pid) finish('Hub spawn failed: ' + err.message);
        else lastError = err.message;
      });
    });
    return record;
  }

  async function terminate(record) {
    const { child, exited } = record;
    record.expectedExit = true;
    if (child.connected) {
      child.send({ type: 'hub:shutdown' }, err => {
        if (err && !WINDOWS && managed === record) child.kill('SIGTERM');
      });
    } else if (!WINDOWS) child.kill('SIGTERM');
    if (await exitedWithin(exited, 10_000)) return;
    try { await killTree(child); } catch (err) { if (managed === record) throw err; }
    if (!(await exitedWithin(exited, 4000))) throw new Error('Hub process failed to exit');
  }

  async function startHub(body, token) {
    const before = await probe(token);
    if (before.health) {
      await setMode(body.collabMode, token);
      return { alreadyRunning: true };
    }
    if (!before.offline || managed) throw httpError(409, before.error || 'Managed Hub is already starting');
    if (!existsSync(resolve(root, 'node_modules'))) throw new Error('node_modules missing; run npm install first');
    if (body.autoBuild !== false && !existsSync(entry)) await prepare('build');
    if (!existsSync(entry)) throw new Error('Hub entry missing; run npm run build first');
    if (body.autoSetup !== false && root === DEFAULT_ROOT && !process.env.HUB_CONFIG_PATH && !existsSync(configPath)) {
      await prepare('setup:local');
    }
    shutdown.signal.throwIfAborted();
    const record = spawnManaged();
    const deadline = Date.now() + 15000;
    try {
      for (;;) {
        shutdown.signal.throwIfAborted();
        if (record !== managed) throw new Error(lastError || 'Hub exited during startup');
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error('Hub did not become healthy within 15 seconds');
        const current = await probe(token, Math.min(1500, remaining));
        if (current.health && managed === record) break;
        await exitedWithin(record.exited, Math.min(100, remaining));
      }
    } catch (err) {
      if (managed === record) await terminate(record);
      throw err;
    }
    await setMode(body.collabMode, token);
    return { alreadyRunning: false };
  }

  async function stopHub(token) {
    if (requireTokenEnabled()) token ||= expectedLocalToken();
    const record = managed;
    if (!record) {
      const before = await probe(token);
      if (!before.offline) throw httpError(409, EXTERNAL);
      return { stopped: false };
    }
    await terminate(record);
    const deadline = Date.now() + 4000;
    while (!(await probe(token)).offline) {
      if (Date.now() >= deadline) throw new Error('Managed Hub exited but the Hub endpoint is still reachable');
      await delay(100);
    }
    return { stopped: true };
  }

  async function control(action, body, token) {
    if (transition || runningOp) throw httpError(409, 'A Hub or npm operation is already running');
    if (body.collabMode !== undefined && !MODES.includes(body.collabMode)) throw httpError(400, 'Invalid collabMode');
    for (const key of ['autoBuild', 'autoSetup', 'rebuild']) {
      if (body[key] !== undefined && typeof body[key] !== 'boolean') throw httpError(400, 'Expected boolean ' + key);
    }
    lastError = null;
    const work = async () => {
      let result = {};
      if (action !== 'start') {
        stopping = true;
        result = await stopHub(token);
        stopping = false;
      }
      if (action !== 'stop') {
        starting = true;
        if (action === 'restart' && body.rebuild) await prepare('build');
        result = await startHub(body, token);
        if (action === 'restart') result = {};
        starting = false;
      }
      return { ok: true, ...result, status: await status(token) };
    };
    try {
      transition = work();
      return await transition;
    } catch (err) {
      lastError = err.message;
      throw err;
    } finally {
      starting = stopping = false;
      transition = null;
    }
  }

  const server = createServer(async (req, res) => {
    try {
      if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(req.headers.host ?? '')) throw httpError(403, 'Forbidden Host header');
      if (shutdown.signal.aborted) throw httpError(503, 'Launcher shutting down');
      const path = req.url.split('?')[0];
      if (req.method === 'GET' && ['/', '/ui'].includes(path)) {
        const page = await readFile(html);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(page);
      }
      if (path.startsWith('/api/') && new URL(req.url, hubUrl).pathname.startsWith('/api/') &&
          ['GET', 'POST', 'DELETE'].includes(req.method)) return proxy(req, res, target);
      const token = Array.isArray(req.headers['x-hub-token']) ? req.headers['x-hub-token'][0] : req.headers['x-hub-token'];
      if (path.startsWith('/launcher/')) {
        assertLauncherAuth(req);
      }
      if (req.method === 'GET' && path === '/launcher/status') return json(res, 200, await status(token));
      if (req.method === 'GET' && path === '/launcher/env') return json(res, 200, envSnapshot());
      if (req.method === 'POST' && path.startsWith('/launcher/')) {
        if (req.headers['x-requested-with'] !== UI_HEADER) throw httpError(403, 'Forbidden: missing X-Requested-With: ' + UI_HEADER);
        const body = await readBody(req);
        shutdown.signal.throwIfAborted();
        if (path === '/launcher/ops/npm') {
          if (transition) throw httpError(409, 'Hub lifecycle operation in progress');
          return json(res, 200, { ok: true, result: await npmAction(body.action) });
        }
        const match = /^\/launcher\/hub\/(start|stop|restart)$/.exec(path);
        if (match) return json(res, 200, await control(match[1], body, token));
      }
      throw httpError(404, 'Not found');
    } catch (err) {
      if (!res.destroyed && !res.headersSent) json(res, err.status ?? (err.code === 'OP_RUNNING' ? 409 : 500), { error: err.message });
    }
  });

  return {
    get port() { return boundPort; },
    get url() { return 'http://' + HOST + ':' + boundPort; },
    async start() {
      shutdown.signal.throwIfAborted();
      if (server.listening) return;
      await new Promise((done, fail) => {
        server.once('error', fail);
        server.listen(port, HOST, () => { server.off('error', fail); done(); });
      });
      boundPort = server.address().port;
      if (boundPort === hubPort) {
        await this.stop();
        throw new Error('Launcher and Hub ports must differ');
      }
      if (options.openBrowser) openUi(this.url + '/ui');
    },
    stop() {
      if (closePromise) return closePromise;
      shutdown.abort();
      closePromise = (async () => {
        const closed = new Promise(done => server.close(done));
        server.closeAllConnections();
        await Promise.allSettled([transition, pendingOp]);
        if (managed) await stopHub();
        await closed;
      })();
      return closePromise;
    },
  };
}

function openUi(url) {
  const command = WINDOWS ? 'rundll32.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const child = spawn(command, WINDOWS ? ['url.dll,FileProtocolHandler', url] : [url], {
    detached: true, stdio: 'ignore', windowsHide: true,
  });
  child.on('error', err => console.error('Unable to open browser:', err.message));
  child.unref();
}

function isDirectEntrypoint() {
  return !!process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
}

if (isDirectEntrypoint()) {
  try {
    const { values } = parseArgs({ options: {
      port: { type: 'string' }, 'hub-port': { type: 'string' }, open: { type: 'boolean' },
    } });
    const launcher = createWorkbenchServer({ port: values.port, hubPort: values['hub-port'], openBrowser: values.open });
    await launcher.start();
    console.log('Workbench listening at ' + launcher.url + '/ui');
    const stop = () => launcher.stop().catch(err => { console.error(err.message); process.exitCode = 1; });
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
