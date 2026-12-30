import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, get, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
// @ts-expect-error The bootstrap module deliberately ships as standalone JavaScript.
import { createWorkbenchServer } from '../scripts/workbench-server.mjs';

const host = '127.0.0.1';
const mutation = { 'X-Requested-With': 'ai-collab-hub-ui', 'Content-Type': 'application/json' };
const uiHtmlPath = resolve('src/ui/index.html');

async function fixture(t: TestContext, overrides = {}) {
  const reservation = createServer();
  reservation.listen(0, host);
  await once(reservation, 'listening');
  const hubPort = (reservation.address() as AddressInfo).port;
  await new Promise<void>(done => reservation.close(() => done()));
  const root = mkdtempSync(join(tmpdir(), 'workbench server '));
  const hubEntry = join(root, 'hub.mjs');
  const savedConfig = process.env.HUB_CONFIG_PATH;
  const savedToken = process.env.HUB_LOCAL_TOKEN;
  process.env.HUB_CONFIG_PATH = join(root, 'config', 'hub.json');
  delete process.env.HUB_LOCAL_TOKEN;
  t.after(() => {
    if (savedConfig === undefined) delete process.env.HUB_CONFIG_PATH;
    else process.env.HUB_CONFIG_PATH = savedConfig;
    if (savedToken !== undefined) process.env.HUB_LOCAL_TOKEN = savedToken;
  });
  const launcher = createWorkbenchServer({ port: 0, hubPort, repoRoot: root, hubEntry, uiHtmlPath, ...overrides });
  t.after(async () => {
    try { await launcher.stop(); } finally { rmSync(root, { recursive: true, force: true }); }
  });
  await launcher.start();
  const url = launcher.url;
  const post = (path: string, body = {}) =>
    fetch(url + path, { method: 'POST', headers: mutation, body: JSON.stringify(body) });
  const status = async () => (await fetch(url + '/launcher/status')).json();
  return { launcher, url, post, status, hubPort, hubEntry, root };
}

async function until(predicate: () => boolean | Promise<boolean>, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    assert.ok(Date.now() < deadline, 'timed out waiting for fixture state');
    await delay(20);
  }
}

test('plain launcher serves the frontend offline, enforces Host and reports the stopped upstream', async t => {
  const f = await fixture(t);
  for (const path of ['/', '/ui']) {
    const res = await fetch(f.url + path);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.match(res.headers.get('content-type')!, /text\/html; charset=utf-8/);
    assert.equal(await res.text(), readFileSync(uiHtmlPath, 'utf8'));
  }
  const status = await f.status();
  assert.equal(status.launcher, true);
  assert.equal(status.port, Number(new URL(f.url).port));
  assert.equal(status.hubRunning, false);
  assert.equal(status.managedPid, null);
  const health = await fetch(f.url + '/api/health');
  assert.equal(health.status, 503);
  assert.deepEqual(await health.json(), { error: 'Collab Hub is not running', hubStopped: true });
  for (const path of ['/ui', '/api/health', '/launcher/status']) {
    const code = await new Promise(resolveCode => {
      get(f.url + path, { headers: { Host: 'outside.example' } }, r => {
        r.resume(); resolveCode(r.statusCode);
      });
    });
    assert.equal(code, 403);
  }
  const missing = await f.post('/launcher/hub/start');
  assert.match((await missing.json()).error, /node_modules missing; run npm install first/);
});

test('standalone Node CLI boots from a checkout containing only the launcher and HTML', async t => {
  const f = await fixture(t);
  mkdirSync(join(f.root, 'scripts'));
  mkdirSync(join(f.root, 'src', 'ui'), { recursive: true });
  copyFileSync(resolve('scripts/workbench-server.mjs'), join(f.root, 'scripts', 'workbench-server.mjs'));
  writeFileSync(join(f.root, 'src', 'ui', 'index.html'), 'bootstrap UI');
  const child = spawn(process.execPath, ['scripts/workbench-server.mjs', '--port', '0', '--hub-port', String(f.hubPort)], {
    cwd: f.root, env: { ...process.env, WORKBENCH_PORT: 'invalid', HUB_PORT: 'invalid', NODE_OPTIONS: '', NODE_PATH: '' },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  const exited = once(child, 'exit');
  try {
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    await until(() => output.includes('/ui'));
    const url = output.match(/http:\/\/127\.0\.0\.1:\d+/)![0];
    assert.equal(await (await fetch(url + '/ui')).text(), 'bootstrap UI');
    const env = await (await fetch(url + '/launcher/env')).json();
    assert.equal(env.hasNodeModules, false);
    assert.equal(env.hasDistBuild, false);
    assert.equal((await (await fetch(url + '/launcher/status')).json()).hubPort, f.hubPort);
  } finally {
    child.kill();
    await exited;
  }
});

test('offline npm controls validate, serialize and capture bounded output from real npm', async t => {
  const f = await fixture(t);
  const env = async () => (await fetch(f.url + '/launcher/env')).json();
  assert.deepEqual((await env()).allowedNpmActions, ['install', 'setup:local', 'typecheck', 'build', 'test', 'probe:dsh']);
  assert.equal((await env()).hasDistBuild, false);
  assert.equal((await fetch(f.url + '/launcher/ops/npm', { method: 'POST' })).status, 403);
  assert.equal((await f.post('/launcher/ops/npm', { action: 'start' })).status, 400);
  writeFileSync(join(f.root, 'package.json'), JSON.stringify({ scripts: { test: 'node output.cjs' } }));
  writeFileSync(join(f.root, 'output.cjs'), "setTimeout(() => console.log('x'.repeat(40000)), 300)");
  const operation = f.post('/launcher/ops/npm', { action: 'test' });
  await until(async () => (await env()).runningOp === 'test');
  assert.equal((await f.post('/launcher/ops/npm', { action: 'build' })).status, 409);
  const res = await operation;
  assert.equal(res.status, 200);
  const { result } = await res.json();
  assert.equal(result.exitCode, 0, result.output);
  assert.equal(Buffer.byteLength(result.output), 32768);
  assert.deepEqual((await env()).lastOp, result);
  assert.equal((await env()).runningOp, null);
});

const mockHub = `
import { createServer } from 'node:http';
import { appendFileSync } from 'node:fs';
let mode;
const server = createServer(async (req, res) => {
  if (req.url === '/api/tasks/t1/stream') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'x-test': 'stream' });
    res.write('data: connected\\n\\n');
    res.on('close', () => appendFileSync('stream-closed', 'yes'));
    return;
  }
  if (req.url === '/api/collab-mode') {
    if (req.headers['x-requested-with'] !== 'ai-collab-hub-ui') { res.writeHead(403).end(); return; }
    let data = '';
    for await (const part of req) data += part;
    mode = JSON.parse(data).mode;
  }
  if (req.url === '/api/items?id=42') {
    let body = '';
    for await (const part of req) body += part;
    res.writeHead(202, { 'x-test': 'echo' }).end(JSON.stringify([req.method, body]));
    return;
  }
  if (req.headers['x-hub-token'] !== 'fixture-token') { res.writeHead(401).end(); return; }
  res.end(JSON.stringify({ pid: process.pid, mode }));
});
process.on('message', msg => {
  if (msg.type !== 'hub:shutdown') return;
  server.close(() => { appendFileSync('cleanup', process.pid + '\\n'); process.exit(0); });
  server.closeAllConnections();
});
setTimeout(() => server.listen(Number(process.env.HUB_PORT), process.env.HUB_HOST, () => console.log('ready')), 180);
`;

test('managed Hub proxies traffic and SSE, applies mode, and completes IPC cleanup on restart, stop and teardown', async t => {
  const f = await fixture(t);
  mkdirSync(join(f.root, 'node_modules'));
  mkdirSync(join(f.root, 'config'));
  writeFileSync(join(f.root, 'config', 'hub.json'), JSON.stringify({ localToken: 'fixture-token' }));
  writeFileSync(f.hubEntry, mockHub);
  const start = () => f.post('/launcher/hub/start', { collabMode: 'dual' });
  const pending = start();
  await until(async () => (await f.status()).starting);
  assert.equal((await f.post('/launcher/hub/stop')).status, 409);
  const started = await pending;
  assert.equal(started.status, 200);
  const { status, alreadyRunning } = await started.json();
  assert.equal(alreadyRunning, false);
  assert.equal(status.managedByLauncher, true);
  assert.equal(status.health.mode, 'dual');
  assert.ok(status.recentLogs.some((line: string) => line.includes('ready')));
  assert.equal((await (await f.post('/launcher/hub/start', { collabMode: 'codex_only' })).json()).alreadyRunning, true);
  const health = await fetch(f.url + '/api/health', { headers: { 'X-Hub-Token': 'fixture-token' } });
  assert.deepEqual(await health.json(), { pid: status.managedPid, mode: 'codex_only' });
  for (const method of ['POST', 'DELETE']) {
    const echo = await fetch(f.url + '/api/items?id=42', { method, body: 'example', headers: mutation });
    assert.equal(echo.status, 202);
    assert.equal(echo.headers.get('x-test'), 'echo');
    assert.deepEqual(await echo.json(), [method, 'example']);
  }
  const chunked = await new Promise<string>((done, fail) => {
    const req = request(f.url + '/api/items?id=42', {
      method: 'DELETE', headers: { ...mutation, 'Transfer-Encoding': 'chunked' },
    }, incoming => {
      let data = '';
      incoming.setEncoding('utf8').on('data', part => { data += part; });
      incoming.on('end', () => done(data));
      incoming.on('error', fail);
    });
    req.on('error', fail);
    req.write('first');
    req.end('second');
  });
  assert.deepEqual(JSON.parse(chunked), ['DELETE', 'firstsecond']);
  const controller = new AbortController();
  const stream = await fetch(f.url + '/api/tasks/t1/stream', { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]) });
  assert.equal(stream.headers.get('content-type'), 'text/event-stream');
  assert.equal(new TextDecoder().decode((await stream.body!.getReader().read()).value), 'data: connected\n\n');
  controller.abort();
  await until(() => existsSync(join(f.root, 'stream-closed')));

  const cleanup = () => readFileSync(join(f.root, 'cleanup'), 'utf8').trim().split('\n').map(Number);
  const restarted = await f.post('/launcher/hub/restart', { collabMode: 'dsh_only' });
  assert.equal(restarted.status, 200);
  const second = (await restarted.json()).status;
  assert.notEqual(second.managedPid, status.managedPid);
  assert.equal(second.health.mode, 'dsh_only');
  assert.deepEqual(cleanup(), [status.managedPid]);
  const stopped = await f.post('/launcher/hub/stop');
  assert.equal(stopped.status, 200);
  assert.equal((await stopped.json()).stopped, true);
  assert.deepEqual(cleanup(), [status.managedPid, second.managedPid]);
  assert.equal((await fetch(f.url + '/api/health')).status, 503);
  const third = (await (await start()).json()).status;
  await f.launcher.stop();
  assert.deepEqual(cleanup(), [status.managedPid, second.managedPid, third.managedPid]);
});

test('external Hub is reused and protected from stop, restart and teardown', async t => {
  const f = await fixture(t);
  const external = createServer((_req, res) => res.end('{"ok":true}'));
  external.listen(f.hubPort, host);
  await once(external, 'listening');
  t.after(() => { external.closeAllConnections(); return new Promise<void>(done => external.close(() => done())); });
  assert.equal((await (await f.post('/launcher/hub/start')).json()).alreadyRunning, true);
  for (const path of ['/launcher/hub/stop', '/launcher/hub/restart']) {
    const res = await f.post(path);
    assert.equal(res.status, 409);
    assert.match((await res.json()).error, /running externally/);
  }
  await f.launcher.stop();
  assert.equal((await fetch('http://' + host + ':' + f.hubPort + '/api/health')).status, 200);
});

test('Hub CLI receives private IPC shutdown and exits successfully', async t => {
  const f = await fixture(t);
  const configPath = join(f.root, 'config.json');
  writeFileSync(configPath, JSON.stringify({ dbPath: join(f.root, 'test.sqlite') }));
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    env: { ...process.env, HUB_CONFIG_PATH: configPath, HUB_PORT: String(f.hubPort), HUB_REMOTE_ENABLED: 'false' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true,
  });
  const exited = once(child, 'exit');
  let output = '';
  assert.ok(child.stdout && child.stderr);
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.resume();
  try {
    // Cold tsx startup can exceed five seconds under parallel test load on Windows.
    await until(() => output.includes('Hub started'), 20_000);
    child.send({ type: 'hub:shutdown' });
    await until(() => child.exitCode !== null);
    assert.deepEqual(await exited, [0, null]);
  } finally {
    // Release SQLite before the fixture's directory cleanup runs.
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
  assert.match(output, /Received IPC, shutting down/);
});

test('failed automatic build is reported and releases the lock; rebuild runs before restart', async t => {
  const calls: string[] = [];
  const f = await fixture(t, { opsRunner: {
    async runNpmAction(action: string) {
      calls.push(action);
      return { action, ok: calls.length > 1, exitCode: calls.length > 1 ? 0 : 7 };
    },
  } });
  mkdirSync(join(f.root, 'node_modules'));
  mkdirSync(join(f.root, 'config'));
  writeFileSync(join(f.root, 'config', 'hub.json'), JSON.stringify({ localToken: 'fixture-token' }));
  const failed = await f.post('/launcher/hub/start');
  assert.equal(failed.status, 500);
  assert.match((await failed.json()).error, /build failed/);
  assert.deepEqual(calls, ['build']);
  const status = await f.status();
  assert.equal(status.starting, false);
  assert.equal(status.managedPid, null);
  assert.match(status.lastError, /build failed/);
  assert.equal((await f.post('/launcher/hub/start', { autoBuild: false })).status, 500);
  assert.deepEqual(calls, ['build']);
  writeFileSync(f.hubEntry, mockHub);
  assert.equal((await f.post('/launcher/hub/restart', { rebuild: true })).status, 200);
  assert.deepEqual(calls, ['build', 'build']);
});

test('launcher enforces X-Hub-Token on all /launcher/* routes when HUB_UI_REQUIRE_TOKEN=true', async t => {
  const prevRequire = process.env.HUB_UI_REQUIRE_TOKEN;
  process.env.HUB_UI_REQUIRE_TOKEN = 'true';
  t.after(() => {
    if (prevRequire === undefined) delete process.env.HUB_UI_REQUIRE_TOKEN;
    else process.env.HUB_UI_REQUIRE_TOKEN = prevRequire;
  });

  const f = await fixture(t);
  mkdirSync(join(f.root, 'config'), { recursive: true });
  writeFileSync(join(f.root, 'config', 'hub.json'), JSON.stringify({ localToken: 'launcher-secret-token' }));

  // Unauthenticated or wrong token -> 401
  assert.equal((await fetch(f.url + '/launcher/status')).status, 401);
  assert.equal((await fetch(f.url + '/launcher/env')).status, 401);
  assert.equal(
    (await fetch(f.url + '/launcher/status', { headers: { 'X-Hub-Token': 'wrong-token' } })).status,
    401
  );
  assert.equal(
    (
      await fetch(f.url + '/launcher/ops/npm', {
        method: 'POST',
        headers: mutation,
        body: JSON.stringify({ action: 'build' }),
      })
    ).status,
    401
  );
  assert.equal(
    (
      await fetch(f.url + '/launcher/hub/start', {
        method: 'POST',
        headers: mutation,
        body: JSON.stringify({}),
      })
    ).status,
    401
  );

  // Valid token -> succeeds (status & env return 200)
  const validHeaders = { ...mutation, 'X-Hub-Token': 'launcher-secret-token' };
  mkdirSync(join(f.root, 'node_modules'));
  writeFileSync(f.hubEntry, mockHub.replaceAll('fixture-token', 'launcher-secret-token'));
  const control = (action: string) => fetch(f.url + '/launcher/hub/' + action, {
    method: 'POST', headers: validHeaders, body: '{}',
  });
  assert.equal((await control('start')).status, 200);
  const stopped = await control('stop');
  assert.equal(stopped.status, 200);
  assert.equal((await stopped.json()).stopped, true);
  assert.equal((await control('start')).status, 200);
  assert.equal(
    (await fetch(f.url + '/launcher/status', { headers: { 'X-Hub-Token': 'launcher-secret-token' } })).status,
    200
  );
  assert.equal(
    (await fetch(f.url + '/launcher/env', { headers: { 'X-Hub-Token': 'launcher-secret-token' } })).status,
    200
  );
  assert.equal(
    (
      await fetch(f.url + '/launcher/ops/npm', {
        method: 'POST',
        headers: validHeaders,
        body: JSON.stringify({ action: 'invalid' }),
      })
    ).status,
    400
  );
  await f.launcher.stop();
  assert.equal(readFileSync(join(f.root, 'cleanup'), 'utf8').trim().split('\n').length, 2);
});
