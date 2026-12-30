import { statSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';
import { Script } from 'node:vm';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CallToolResultSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { RemoteFastUpdateSchema, updateRemoteFastInConfigFile } from '../config.js';
import { safeSearchFiles } from '../sandbox/file-sandbox.js';
import type { ClientOrigin, IFileSandbox, ITaskStore, RemoteGatewayConfig, RemoteFastStatus } from '../types.js';
import { READ_ONLY_ANNOTATIONS } from './remote-mcp-server.js';

type FileTool = 'quick_outline' | 'read_slices';
interface Options {
  sandbox: IFileSandbox;
  store: Pick<ITaskStore, 'appendAuditLog'>;
  config: Pick<RemoteGatewayConfig, 'fastReadOnlyMode' | 'fastConflictProbeUrl' | 'fastServerScript'>;
  invoker?: (name: FileTool, args: Record<string, unknown>) => Promise<CallToolResult>;
}

const filePath = z.string().min(1).max(4096);
const maxChars = z.number().int().min(1000).max(8500).default(8500);
const line = z.number().int().min(1).max(10_000_000);
const glob = z.string().min(1).max(256).refine(value =>
  !value.includes('..') && !path.win32.isAbsolute(value) && !/[:\\\x00-\x1f{}()!]/.test(value)
  && (value.match(/\*/g)?.length ?? 0) <= 12, 'Invalid relative glob');
const query = z.strictObject({
  type: z.enum(['text', 'regex', 'glob', 'fuzzy']),
  pattern: z.string().min(1).max(512),
  path: filePath.default('.'),
  glob: glob.optional(),
  caseSensitive: z.boolean().default(true),
  contextLines: z.number().int().min(0).max(10).default(0),
  maxResults: z.number().int().min(1).max(200).default(40),
  outputMode: z.enum(['content', 'files_with_matches', 'count']).default('content'),
  sortBy: z.enum(['path', 'mtime']).default('path'),
});

// Only a fixed program is executed. Limit backtracking even for short, valid expressions.
const regexScan = new Script('lines.forEach((line, i) => { if (regex.test(line)) indices.push(i) })');

function matcher(q: z.infer<typeof query>) {
  const fold = (s: string) => q.caseSensitive ? s : s.toLowerCase();
  const pattern = fold(q.pattern);
  const filter = q.glob && fold(q.glob);
  if (q.type === 'glob') glob.parse(pattern);
  let regex: RegExp | undefined;
  if (q.type === 'regex') {
    try { regex = new RegExp(q.pattern, q.caseSensitive ? '' : 'i'); }
    catch { throw new Error('Invalid regular expression'); }
  }
  return (file: string, lines: string[]) => {
    const name = fold(file);
    const matches = (g: string) => path.posix.matchesGlob(g.includes('/') ? name : path.posix.basename(name), g);
    if (filter && !matches(filter)) return [];
    if (q.type === 'glob') return matches(pattern) ? [-1] : [];
    if (q.type === 'fuzzy') {
      let pos = -1;
      for (const char of pattern) {
        pos = name.indexOf(char, pos + 1);
        if (pos < 0) return [];
      }
      return [-1];
    }
    const indices: number[] = [];
    if (regex) {
      try { regexScan.runInNewContext({ regex, lines, indices }, { timeout: 100 }); }
      catch { throw new Error('Regular expression exceeded execution budget'); }
    } else {
      lines.forEach((text, i) => { if (fold(text).includes(pattern)) indices.push(i); });
    }
    return indices;
  };
}

async function search(sandbox: IFileSandbox, projectId: string, q: z.infer<typeof query>, budget: number,
  signal: AbortSignal) {
  const match = matcher(q);
  const hits: { path: string; mtime: number; rows: string[] }[] = [];
  for await (const file of safeSearchFiles(sandbox, projectId, q.path, signal)) {
    signal.throwIfAborted();
    const indices = match(file.path, file.lines);
    if (!indices.length) continue;
    const rows = [];
    if (q.outputMode === 'count') rows.push(file.path + ': ' + indices.length);
    else if (q.outputMode === 'files_with_matches' || indices[0] === -1) rows.push(file.path);
    else {
      let used = 0;
      for (const i of indices.slice(0, q.maxResults)) {
        const from = Math.max(0, i - q.contextLines);
        const snippet = file.lines.slice(from, i + q.contextLines + 1)
          .map((text, n) => (from + n + 1) + (from + n === i ? ': ' : '- ') + text.slice(0, 512)).join('\n');
        const row = (file.path + ':' + snippet).slice(0, budget);
        rows.push(row);
        used += row.length;
        if (used >= budget) break;
      }
    }
    hits.push({ path: file.path, mtime: file.mtime, rows });
    hits.sort((a, b) => (q.sortBy === 'mtime' && b.mtime - a.mtime) || a.path.localeCompare(b.path));
    if (hits.length > q.maxResults) hits.pop();
  }
  return hits.flatMap(hit => hit.rows).slice(0, q.maxResults).join('\n').slice(0, budget) || '(no matches)';
}

// Pin localhost to literal loopback. A TCP connection suffices, with no DNS or redirects.
function probe(url: string) {
  const parsed = new URL(url);
  return new Promise<boolean>(resolve => {
    const socket = connect({ host: '127.0.0.1', port: Number(parsed.port || 80) });
    const finish = (ok: boolean) => { socket.destroy(); resolve(ok); };
    socket.setTimeout(600, () => finish(false));
    socket.once('error', () => finish(false));
    socket.once('connect', () => finish(true));
  });
}

export class RemoteFastBridge {
  private readonly script: string;
  private cached?: { url: string; until: number; result: Promise<boolean> };
  private client?: Client;
  private ready?: Promise<Client>;
  private closed = false;

  constructor(private readonly options: Options) {
    const config = options.config;
    RemoteFastUpdateSchema.parse({ mode: config.fastReadOnlyMode, conflictProbeUrl: config.fastConflictProbeUrl });
    this.script = path.resolve(config.fastServerScript ?? path.join(homedir(), '.gemini', 'config', 'plugins', 'agy-fast', 'dist', 'mcp-server.mjs'));
  }

  async getStatus({ forceProbe = false } = {}): Promise<RemoteFastStatus> {
    const { fastReadOnlyMode: mode = 'off', fastConflictProbeUrl } = this.options.config;
    const url = fastConflictProbeUrl || null;
    let scriptAvailable = false;
    try { scriptAvailable = statSync(this.script).isFile(); } catch { /* missing or inaccessible */ }
    const status: RemoteFastStatus = { mode, scriptAvailable, conflictProbeUrl: url,
      conflictDetected: false, effectiveExposed: false, reason: 'disabled' };
    if (mode === 'off') return status;
    if (!scriptAvailable) return { ...status, reason: 'script_missing' };
    if (mode === 'on') return { ...status, effectiveExposed: true, reason: 'forced_on' };
    if (!url) return { ...status, effectiveExposed: true, reason: 'auto_no_probe_url' };
    if (forceProbe || this.cached?.url !== url || this.cached.until <= Date.now()) {
      this.cached = { url, until: Date.now() + 5000, result: probe(url) };
    }
    const current = this.cached;
    const conflictDetected = await current.result;
    if (this.cached !== current) return this.getStatus();
    return { ...status, conflictDetected, effectiveExposed: !conflictDetected,
      reason: conflictDetected ? 'conflict_detected' : 'auto_no_conflict' };
  }

  async shouldExpose() { return !this.closed && (await this.getStatus()).effectiveExposed; }

  async updateConfig(input: z.input<typeof RemoteFastUpdateSchema>, persistPath?: string, actor = 'desktop-ui') {
    const update = RemoteFastUpdateSchema.parse(input);
    const { mode, conflictProbeUrl, recheck } = update;
    if (mode !== undefined || conflictProbeUrl !== undefined) {
      const { config, store } = this.options;
      store.appendAuditLog({ action: 'remote_fast_config_updated', actor, origin: 'system',
        detail: { mode: mode ?? config.fastReadOnlyMode ?? 'off', persisted: Boolean(persistPath) } });
      if (persistPath) updateRemoteFastInConfigFile(persistPath, update);
      if (mode !== undefined) config.fastReadOnlyMode = mode;
      if (conflictProbeUrl !== undefined) config.fastConflictProbeUrl = conflictProbeUrl || undefined;
      this.cached = undefined;
    }
    return this.getStatus({ forceProbe: recheck });
  }

  private async invoke(name: FileTool, args: Record<string, unknown>): Promise<CallToolResult> {
    if (!await this.shouldExpose() || this.closed) throw new Error('Remote fast unavailable');
    if (this.options.invoker) return this.options.invoker(name, args);
    if (!this.ready) {
      const client = this.client = new Client({ name: 'hub-remote-fast', version: '1' });
      const reset = () => {
        if (this.client === client) { this.ready = undefined; this.client = undefined; }
      };
      client.onclose = reset;
      const transport = new StdioClientTransport({ command: process.execPath, args: [
        this.script, '--tools', 'quick_outline,read_slices', '--schema-compat', 'minimal',
      ] });
      this.ready = client.connect(transport, { timeout: 10_000 }).then(() => client).catch(async error => {
        reset();
        await client.close();
        throw error;
      });
    }
    const client = await this.ready;
    if (this.closed) {
      await client.close();
      throw new Error('Remote fast unavailable');
    }
    return CallToolResultSchema.parse(await client.callTool({ name, arguments: args }, undefined, { timeout: 30_000 }));
  }

  async close() {
    this.closed = true;
    await this.client?.close();
  }

  registerTools(server: McpServer, origin: ClientOrigin) {
    const { sandbox, store } = this.options;
    function auditedInput<Shape extends z.ZodRawShape>(action: string, fields: Shape) {
      return z.strictObject({ ...fields, projectId: z.string().min(1) }).refine(input => {
        const id = input && typeof input === 'object' && 'projectId' in input ? input.projectId : null;
        try {
          store.appendAuditLog({ origin, actor: origin, action, projectId: typeof id === 'string' && id || null, detail: {} });
          return true;
        } catch { return false; }
      }, { when: () => true, message: 'Remote fast call could not be audited' });
    }

    async function files(projectId: string) {
      const cwd = await realpath(sandbox.getProject(projectId).rootPath);
      async function validate(input: string) {
        const absolute = await sandbox.resolveSafePath(projectId, input);
        const relative = path.relative(cwd, absolute).split(path.sep).join('/');
        // agy-fast trims paths and expands a leading tilde. Reject ambiguous spellings.
        if (!relative || relative !== relative.trim() || /^(?:~|\.\.)(?:\/|$)/.test(relative)
          || path.win32.isAbsolute(relative) || /[:\\]/.test(relative)) throw new Error('Invalid file path');
        const info = await stat(absolute);
        if (!info.isFile() || info.nlink !== 1) throw new Error('Expected a regular, unlinked file');
        return relative;
      }
      return { cwd, validate };
    }

    server.registerTool('fast_batch_search', {
      description: 'Search sandboxed text files by literal, regex, glob or fuzzy path. Use fs_git_diff for Git.',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: auditedInput('fast_batch_search', {
        queries: z.array(query).min(1).max(20), maxChars: z.number().int().min(500).max(8500).default(8500),
      }),
    }, async ({ projectId, queries, maxChars }) => {
      const controller = new AbortController();
      const { signal } = controller;
      const timer = setTimeout(() => controller.abort(new Error('Search timeout')), 15_000);
      const budget = Math.floor(maxChars / queries.length) - 10;
      const results: string[] = [];
      let next = 0;
      async function worker() {
        while (next < queries.length) {
          signal.throwIfAborted();
          const i = next++;
          results[i] = '#' + (i + 1) + '\n' + await search(sandbox, projectId, queries[i], budget, signal);
        }
      }
      try {
        if (!await this.shouldExpose() || this.closed) throw new Error('Remote fast unavailable');
        signal.throwIfAborted();
        await Promise.race([
          Promise.all(Array.from({ length: Math.min(4, queries.length) }, worker)),
          new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
        ]);
      } finally {
        clearTimeout(timer);
        controller.abort();
      }
      return { content: [{ type: 'text' as const, text: results.join('\n').slice(0, maxChars) }] };
    });

    server.registerTool('fast_quick_outline', {
      description: 'Outline symbols in project-relative files.',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: auditedInput('fast_quick_outline', { paths: z.array(filePath).min(1).max(40), maxChars }),
    }, async ({ projectId, paths, maxChars }) => {
      const { cwd, validate } = await files(projectId);
      return this.invoke('quick_outline', { cwd, paths: await Promise.all(paths.map(validate)), maxChars });
    });

    server.registerTool('fast_read_slices', {
      description: 'Read outlines and inclusive line ranges, e.g. src/main.ts:1-20,30-40.',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: auditedInput('fast_read_slices', {
        outlines: z.array(filePath).max(40).optional(),
        slices: z.array(z.strictObject({ path: filePath,
          ranges: z.array(z.tuple([line, line]).refine(([a, b]) => a <= b)).min(1).max(100) })).max(30).optional(),
        lineRanges: z.array(z.string().max(4096).regex(/^[^:]+:\d+-\d+(?:,\d+-\d+)*$/)).max(30).optional(),
        maxChars,
      }),
    }, async ({ projectId, outlines = [], slices = [], lineRanges = [], maxChars }) => {
      if (!outlines.length && !slices.length && !lineRanges.length) throw new Error('Missing files');
      const { cwd, validate } = await files(projectId);
      return this.invoke('read_slices', { cwd, maxChars,
        outlines: await Promise.all(outlines.map(validate)),
        slices: await Promise.all(slices.map(async s => ({ path: await validate(s.path), ranges: s.ranges }))),
        lineRanges: await Promise.all(lineRanges.map(async spec => {
          const [file, ranges] = spec.split(':');
          return await validate(file) + ':' + ranges;
        })),
      });
    });
  }
}

export function createRemoteFastBridge(options: Options) { return new RemoteFastBridge(options); }
