import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { resolveDshLaunch } from '../dsh/acp-client.js';
import type { AllowedNpmAction, HubConfig, IOpsRunner, NpmOpResult } from '../types.js';

export const ALLOWED_NPM_ACTIONS = ['install', 'setup:local', 'typecheck', 'build', 'test', 'probe:dsh'] as const;
const MAX_OUTPUT_BYTES = 32 * 1024;

function commandExistsOnPath(command: string | null): boolean {
  if (!command) return false;
  if (existsSync(command)) return true;
  if (isAbsolute(command) || command.includes('/') || command.includes('\\')) return false;
  const pathEnv = process.env.PATH ?? '';
  for (const dir of pathEnv.split(delimiter)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    if (existsSync(join(trimmed, command))) return true;
  }
  return false;
}

export function normalizeWinPath(inputPath: string): string {
  if (process.platform !== 'win32') return inputPath;
  if (inputPath.startsWith('\\\\?\\UNC\\')) return '\\\\' + inputPath.slice(8);
  if (inputPath.startsWith('\\\\?\\')) return inputPath.slice(4);
  return inputPath;
}

function resolveNpmCommand(args: string[]): { command: string; spawnArgs: string[] } {
  if (process.platform === 'win32') {
    const npmCli = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (existsSync(npmCli)) {
      return { command: process.execPath, spawnArgs: [npmCli, ...args] };
    }
    return { command: 'cmd.exe', spawnArgs: ['/d', '/s', '/c', 'npm.cmd', ...args] };
  }
  return { command: 'npm', spawnArgs: args };
}

export function createOpsRunner({ hubRoot, config, dshEnabled }: {
  hubRoot: string;
  config: HubConfig;
  dshEnabled: boolean;
}): IOpsRunner {
  const normalizedRoot = normalizeWinPath(hubRoot);
  let runningOp: AllowedNpmAction | null = null;
  let lastOp: NpmOpResult | null = null;

  return {
    getEnvSnapshot() {
      let command: string | null = null;
      try {
        command = resolveDshLaunch(config.dsh?.binPath).command;
      } catch {
        // A missing configured binary is reported as unavailable.
      }
      return {
        nodeVersion: process.version, platform: process.platform, hubRoot: normalizedRoot,
        configPath: config.configPath ? normalizeWinPath(config.configPath) : null,
        hasNodeModules: existsSync(join(normalizedRoot, 'node_modules')),
        hasDistBuild: existsSync(join(normalizedRoot, 'dist', 'src', 'index.js')),
        codexTransport: config.codex.transport,
        dsh: { enabled: dshEnabled, profile: config.dsh?.profile ?? 'acp', command,
          found: commandExistsOnPath(command) },
        allowedNpmActions: [...ALLOWED_NPM_ACTIONS], runningOp, lastOp: lastOp && { ...lastOp },
      };
    },

    async runNpmAction(action) {
      if (!ALLOWED_NPM_ACTIONS.includes(action)) throw new Error('Invalid npm action');
      if (runningOp !== null) {
        throw Object.assign(new Error(`npm ${runningOp} is already running`), { code: 'OP_RUNNING' });
      }
      runningOp = action;
      const startedAt = Date.now();
      let output = '';
      let remaining = MAX_OUTPUT_BYTES;
      function append(chunk: string) {
        if (!remaining) return;
        const bytes = Buffer.from(chunk, 'utf8');
        // The streaming decoder omits a partial character at the byte limit.
        output += bytes.length <= remaining ? chunk
          : new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes.subarray(0, remaining), { stream: true });
        remaining = Math.max(0, remaining - bytes.length);
      }

      try {
        const args = action === 'install' ? ['install'] : ['run', action];
        const windows = process.platform === 'win32';
        const { command, spawnArgs } = resolveNpmCommand(args);
        const child = spawn(command, spawnArgs, {
          cwd: normalizedRoot, windowsHide: true, detached: !windows, stdio: ['ignore', 'pipe', 'pipe'],
        });
        child.stdout.setEncoding('utf8').on('data', append);
        child.stderr.setEncoding('utf8').on('data', append);
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          if (!child.pid) return;
          // npm runs scripts in descendants that can keep writing and holding the output pipes open.
          if (windows) {
            execFile('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true },
              error => { if (error) child.kill(); });
          } else {
            try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
          }
        }, 120_000);
        let exitCode: number | null;
        try {
          exitCode = await new Promise<number | null>(resolve => {
            child.once('error', error => append(error.message));
            child.once('close', resolve);
          });
        } finally {
          clearTimeout(timer);
        }
        const finishedAt = Date.now();
        lastOp = { action, ok: !timedOut && exitCode === 0, exitCode, startedAt, finishedAt,
          durationMs: finishedAt - startedAt, output };
        return { ...lastOp };
      } finally {
        runningOp = null;
      }
    },
  };
}
