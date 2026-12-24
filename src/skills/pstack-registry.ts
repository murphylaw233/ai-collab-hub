import { closeSync, existsSync, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { PstackConfig, TaskMode, WorkerKind } from '../types.js';

export function defaultPstackRoot(): string {
  const bundled = join(dirname(findPackageJSON('./', import.meta.url)!), 'skills', 'pstack');
  return existsSync(bundled) ? realpathSync.native(bundled) : join(homedir(), '.codex', 'skills', 'pstack');
}

const aliases = new Map(Object.entries({
  help: 'poteto-help', 帮助: 'poteto-help', 设置: 'setup-pstack', setup: 'setup-pstack',
  review: 'interrogate', debug: 'bug-fix', perf: 'perf-issue', 重构: 'refactoring', 'code-review': 'interrogate',
}));

// Keep order and ASCII word boundaries in sync with route.py.
const matches: [string, RegExp][] = [
  ['session-pickup', /继续上次|接手|交接|resume (?:the )?(?:session|task)/],
  ['interrogate', /代码审查|审查.*(?:改动|代码)|审查一下|评审|review (?:the )?(?:diff|pr|code)/],
  ['perf-issue', /性能|掉刻|卡顿|慢查询|\b(?:latency|tps|mspt|bottleneck|slowdown)\b/],
  ['bug-fix', /修复|报错|崩溃|闪退|不生效|异常|\b(?:bug|debug|crash|fix)\b/],
  ['refactoring', /重构|\brefactor/],
  ['statechart', /状态图|\btla\+|\blean 4\b/],
  ['arena', /比较.*方案|对比.*设计|方案对比/],
  ['tdd', /测试驱动|\btdd\b/],
  ['technical-writing', /写.*文档|撰写|更新.*readme/],
  ['how', /怎么实现的|如何运作|解释一下|\bhow does\b/],
  ['feature', /新增|加入|实现|添加|功能|\b(?:add|implement|feature)\b/],
];

export function isExplicitPstackCue(prompt: string): boolean {
  return /(?:^|[^\w-])(?:\$pstack(?![\w-])|\/pstack:|poteto-mode(?![\w-]))/i.test(prompt);
}

const books = 'workflows/poteto-mode/playbooks';
const guide = (name: string) => 'workflows/' + name + '/guide.md';
const book = (name: string) => books + '/' + name + '.md';
const allowed = /^(?:SKILL\.md|catalog\.md|roles\.json|runtime\.md|(?:roles|workflows)\/(?:[\w.-]+\/)*[\w.-]+\.(?:md|json|ya?ml|txt))$/;

export class PstackRegistry {
  private readonly rootPath: string;
  private readonly maxBytes: number;
  private readonly workflows = new Set<string>();
  private readonly playbooks = new Set<string>();
  private available = false;

  constructor(config: Partial<PstackConfig> = {}) {
    this.rootPath = resolve(config.rootPath ?? defaultPstackRoot());
    this.maxBytes = config.maxInjectedBytes ?? 24_000;
    if (config.enabled === false) return;
    try {
      this.rootPath = realpathSync.native(this.rootPath);
      this.validate('SKILL.md');
      for (const name of readdirSync(this.validate('workflows', true)).sort()) {
        if (this.indexable(guide(name))) this.workflows.add(name);
      }
      if (this.indexable(books, true)) {
        for (const file of readdirSync(join(this.rootPath, books)).sort()) {
          if (file.endsWith('.md') && this.indexable(books + '/' + file)) this.playbooks.add(file.slice(0, -3));
        }
      }
      this.available = this.workflows.has('poteto-mode');
    } catch {
      this.workflows.clear();
      this.playbooks.clear();
    }
  }

  private indexable(path: string, directory = false): boolean {
    try { this.validate(path, directory); return true; } catch { return false; }
  }

  private validate(path: string, directory = false): string {
    // Directory arguments are internal constants. Reject Windows drives, ADS, aliases and junctions.
    if ((!directory && !allowed.test(path)) || path.includes('..')) throw new Error('Invalid pstack path');
    let target = this.rootPath;
    for (const part of path.split('/')) {
      if (part.endsWith('.') || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part)) throw new Error('Invalid path segment');
      target = join(target, part);
      if (lstatSync(target).isSymbolicLink()) throw new Error('Unexpected link');
    }
    const stat = lstatSync(target);
    if (realpathSync.native(target) !== target || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)) {
      throw new Error('Invalid pstack document');
    }
    return target;
  }

  isAvailable() { return this.available; }

  getSummary() {
    return {
      available: this.available, rootPath: this.rootPath, runtimes: ['codex', 'dsh'],
      workflowCount: this.workflows.size, playbookCount: this.playbooks.size,
      workflows: [...this.workflows], playbooks: [...this.playbooks],
    };
  }

  route({ query, workflow }: { query?: string; workflow?: string } = {}): string[] {
    if (!this.available) return [];
    const q = (workflow || query || '').trim().toLowerCase().replace(/^(?:\$?pstack|\/pstack)(?:[:\s]+|$)/, '').trim();
    const first = (q.split(/\s+/)[0] || 'help').replace(/^[/\$：:,，]+|[/\$：:,，]+$/g, '');
    let key = aliases.get(first) ?? first;
    if (!this.workflows.has(key) && !this.playbooks.has(key)) {
      key = matches.find(([, pattern]) => pattern.test(q))?.[0] ?? '';
    }
    if (this.workflows.has(key)) return [guide(key)];
    return this.playbooks.has(key) ? [guide('poteto-mode'), book(key)] : [guide('poteto-mode')];
  }

  readFile(relativePath: string, maxChars = 12_000) {
    if (!this.available) throw new Error('pstack unavailable');
    const limit = Math.min(65536, Math.max(1, Math.trunc(maxChars)));
    try {
      const path = this.validate(relativePath);
      const fd = openSync(path, 'r');
      try {
        const stat = fstatSync(fd, { bigint: true });
        const current = lstatSync(this.validate(relativePath), { bigint: true });
        if (!stat.isFile() || stat.nlink !== 1n || stat.dev !== current.dev || stat.ino !== current.ino) {
          throw new Error('Document changed');
        }
        const buffer = Buffer.alloc(limit * 4 + 4);
        const bytes = readSync(fd, buffer, 0, buffer.length, 0);
        const text = buffer.toString('utf8', 0, bytes);
        const content = text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '');
        return { path: relativePath, content, truncated: text.length > content.length };
      } finally {
        closeSync(fd);
      }
    } catch {
      throw new Error('Invalid or inaccessible pstack document');
    }
  }

  buildWorkerSkillDirective({ worker, mode, prompt, pstack }: {
    worker: WorkerKind; mode: TaskMode; prompt: string; pstack?: string;
  }): string | undefined {
    if (!this.available || (!pstack && !isExplicitPstackCue(prompt))) return;
    const paths = ['SKILL.md', ...this.route({ query: prompt, workflow: pstack === 'auto' ? undefined : pstack })];
    const header = '[pstack] Load leaf principles only as needed within sandbox from ' + this.rootPath;
    const rules = [
      'Hub mode ' + mode + (mode === 'execute' ? ' — scoped workspace only, respect L2 approvals.' : ' — strictly read-only, no edits or commits.'),
      'Hub division policy and ' + (worker === 'dsh' ? 'DSH strict single-JSON final assistant message' : 'Codex outputSchema') +
        ' take precedence over guide templates. No nested agents, account switching or cross-provider fallback.',
    ].join('\n');
    const labels = paths.map(path => '\n\n--- ' + path + ' ---\n');
    let remaining = this.maxBytes - Buffer.byteLength(header + labels.join('') + '\n\n' + rules);
    if (remaining < 0) throw new Error('pstack path exceeds injection budget');
    const sections = paths.map((path, i) => {
      const budget = Math.floor(remaining / (paths.length - i));
      const bytes = Buffer.from(this.readFile(path, this.maxBytes).content);
      const body = new TextDecoder().decode(bytes.subarray(0, budget), { stream: true });
      remaining -= Buffer.byteLength(body);
      return labels[i] + body;
    });
    return header + sections.join('') + '\n\n' + rules;
  }
}

export function createPstackRegistry(config?: Partial<PstackConfig>) {
  return new PstackRegistry(config);
}
