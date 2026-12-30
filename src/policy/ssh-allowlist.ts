import { createHash } from 'node:crypto';
import { open, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { TrustedScriptPathSchema } from '../config.js';
import type { ApprovalRecord, IFileSandbox, TaskRecord, TrustedSshConfig } from '../types.js';

type Input = {
  config: TrustedSshConfig;
  task: Pick<TaskRecord, 'projectId' | 'mode' | 'origin'>;
  approval: Pick<ApprovalRecord, 'kind' | 'command' | 'cwd'> & Partial<Pick<ApprovalRecord, 'rawParams'>>;
  sandbox: IFileSandbox;
};

type Result =
  | { matched: true; ruleId: string; ruleLabel: string; kind: 'direct_ssh' | 'wrapper_script'; target: string }
  | { matched: false; reason: string };

const reject = (reason: string): Result => ({ matched: false, reason });

async function scriptFile(sandbox: IFileSandbox, projectId: string, path: string) {
  const file = await sandbox.resolveSafePath(projectId, TrustedScriptPathSchema.parse(path));
  const info = await stat(file);
  if (!info.isFile() || info.nlink !== 1) throw new Error('Expected a single-link wrapper file');
  return file;
}

export async function computeProjectScriptSha256(sandbox: IFileSandbox, projectId: string, relPath: string) {
  const handle = await open(await scriptFile(sandbox, projectId, relPath), 'r');
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1) throw new Error('Invalid wrapper file');
    const hash = createHash('sha256');
    for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
    return hash.digest('hex');
  } finally {
    await handle.close();
  }
}

// Recognize only the worker's PowerShell envelope. Never run PowerShell to parse a command.
const shell = /^(?:powershell(?:\.exe)?|[a-z]:[\\/]Windows[\\/]System32[\\/]WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe)$/i;
const encoding = /^\$OutputEncoding[ \t]*=[ \t]*\[Text\.UTF8Encoding\]::new\(\$false\);[ \t]*try[ \t]*\{[ \t]*\[Console\]::OutputEncoding[ \t]*=[ \t]*\$OutputEncoding[ \t]*\}[ \t]*catch[ \t]*\{[ \t]*\}[ \t]*;?[ \t]*\n?/i;
const forbidden = /[;&|<>\x60\x00-\x08\x0a-\x1f\u0085\u2028\u2029\u2018-\u201f]|\$\(|\b(?:invoke-expression|iex|set-content|out-file|remove-item|curl|irm|invoke-webrequest)\b/i;
const redaction = /^\s*ForEach-Object\s*\{\s*(?:\$_|"\$_")\s*(?:-replace\s+(?:'[^']*'|"[^"$]*")\s*,\s*(?:'[^']*'|"[^"$]*")\s*)+\}$/i;

// Decode Codex app-server's POSIX shlex-joined argv string (e.g. "C:\\...\\powershell.exe" -Command '...').
function splitPosixWords(input: string): string[] | null {
  const words: string[] = [];
  let current = '';
  let inWord = false;
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (ch === ' ' || ch === '\t') {
      if (inWord) { words.push(current); current = ''; inWord = false; }
      i++;
      continue;
    }
    if (ch === '\n' || ch === '\r') return null;
    inWord = true;
    if (ch === "'") {
      i++;
      const end = input.indexOf("'", i);
      if (end === -1) return null;
      current += input.slice(i, end);
      i = end + 1;
    } else if (ch === '"') {
      i++;
      while (i < input.length && input[i] !== '"') {
        if (input[i] === '\\' && i + 1 < input.length && '"\\$`\n'.includes(input[i + 1])) {
          current += input[i + 1];
          i += 2;
        } else {
          current += input[i++];
        }
      }
      if (i >= input.length) return null;
      i++;
    } else if (ch === '\\' && i + 1 < input.length) {
      current += input[i + 1];
      i += 2;
    } else {
      current += ch;
      i++;
    }
  }
  if (inWord) words.push(current);
  return words;
}

function unwrap(command: string): string | null {
  let text = command.replaceAll('\r\n', '\n').trim();
  if (/[\r\0\u0085\u2028\u2029]/.test(text)) return null;
  const posix = splitPosixWords(text);
  if (posix && posix.length === 3 && shell.test(posix[0]) && /^-command$/i.test(posix[1])) {
    text = posix[2].trim();
  } else {
    const invocation = /^(?:"([^"]+)"|([^ \t\n]+))[ \t]+-Command[ \t]+(['"])([\s\S]*)\3$/i.exec(text);
    if (invocation) {
      if (!shell.test(invocation[1] ?? invocation[2])) return null;
      text = invocation[4].trim();
    }
  }
  text = text.replace(encoding, '').trimStart();
  // Stop at the FIRST possible terminator, even if it has an unexpected suffix.
  const header = /^@'(?:'"'|"'|"'"')?[ \t]*\n/.exec(text);
  if (header) {
    const rest = text.slice(header[0].length);
    const end = /^[\u2018-\u201b']@/m.exec(rest);
    if (!end || end[0] !== "'@") return null;
    const tail = rest.slice(end.index + 2);
    if (!/^[ \t]*\|[ \t]*/.test(tail)) return null;
    text = tail.replace(/^[ \t]*\|[ \t]*/, '');
  }
  text = text.replace(/[ \t]*;[ \t]*exit[ \t]+\$LASTEXITCODE$/i, '');
  const pipe = text.indexOf('|');
  if (pipe !== -1) {
    const filter = text.slice(pipe + 1);
    if (forbidden.test(filter) || !redaction.test(filter)) return null;
    text = text.slice(0, pipe).trimEnd();
  }
  text = text.replace(/[ \t]+2>&1$/, '');
  return forbidden.test(text) ? null : text;
}

// Whole literal arguments only. Reject concatenated quotes, interpolation, splats,
// comments, expressions, stop-parsing markers and unconsumed shell syntax.
function parseArgs(text: string): string[] | null {
  const token = /(?:'([^']*)'|"([^"]*)"|([^ \t'"]+))(?:[ \t]+|$)/y;
  const args: string[] = [];
  while (token.lastIndex < text.length) {
    const part = token.exec(text);
    if (!part) return null;
    const arg = part[1] ?? part[2] ?? part[3];
    if (!/^[\p{L}\p{N}_./\\:=@+ -]+$/u.test(arg) || arg.startsWith('@') || arg.endsWith('\\')) return null;
    args.push(arg);
  }
  return args;
}

function commandArgs(approval: Input['approval']): string[] | null {
  const raw = approval.rawParams;
  const argv = raw?.command;
  let text = approval.command!;
  // Codex may join argv for display. Preserve its original argument boundaries.
  if (Array.isArray(argv)) {
    if (!argv.every(a => typeof a === 'string') || argv.join(' ') !== text) return null;
    if (argv.length === 3 && shell.test(argv[0]) && /^-command$/i.test(argv[1])) {
      text = argv[2];
    } else {
      return argv.every(a => parseArgs(a)?.length === 1 && !/[\s'"]/.test(a) && !forbidden.test(a)) ? argv : null;
    }
  }
  if (raw && 'toolCallResolved' in raw) {
    const call = (raw.toolCallResolved ?? raw.toolCall) as { rawInput?: { command?: unknown } } | undefined;
    if (call?.rawInput?.command !== text) return null;
  }
  const inner = unwrap(text);
  return inner ? parseArgs(inner) : null;
}

const safeOption = /^(?:BatchMode=yes|(?:ConnectTimeout|ServerAliveInterval|ServerAliveCountMax)=\d+|PreferredAuthentications=publickey|StrictHostKeyChecking=yes)$/i;

function sshTarget(args: string[]) {
  let port: string | undefined;
  let user: string | undefined;
  let i = 1;
  while (args[i]?.startsWith('-')) {
    const flag = args[i++];
    if (/^-[TNq46]$/.test(flag)) continue;
    const value = args[i++];
    if (!value) return null;
    if (flag === '-p' && !port && /^[1-9]\d{0,4}$/.test(value) && Number(value) <= 65535) port = value;
    else if (flag === '-l' && !user && /^[a-z0-9_][a-z0-9_.-]*$/i.test(value)) user = value;
    else if (flag === '-F' && (value === 'NUL' || value === '/dev/null')) continue;
    else if (flag === '-o' && safeOption.test(value)) continue;
    else return null;
  }
  const dest = /^(?:([a-z0-9_][a-z0-9_.-]*)@)?([a-z0-9_][a-z0-9_.-]*)$/i.exec(args[i++] ?? '');
  if (!dest || (user && dest[1]) || args[i]?.trimStart().startsWith('-')) return null;
  const host = dest[2].toLowerCase();
  const login = (user ?? dest[1])?.toLowerCase();
  const target = (login ? login + '@' : '') + host + (port ? ':' + port : '');
  return { target, host, port, login };
}

function wrapperPath(args: string[]) {
  let i = 1;
  while (args[i]?.startsWith('-')) {
    const flag = args[i++];
    if (/^-[BuEsI]$/.test(flag)) continue;
    if (flag !== '-X' || args[i++] !== 'utf8') return null;
  }
  const path = TrustedScriptPathSchema.safeParse(args[i++]);
  if (!path.success || args.slice(i).some(a => /^-[cm]/i.test(a.trimStart()))) return null;
  return path.data;
}

export async function evaluateTrustedSshApproval({ config, task, approval, sandbox }: Input): Promise<Result> {
  if (config.enabled !== true || task.mode !== 'execute' || approval.kind !== 'command' || !approval.command?.trim()) {
    return reject('Ineligible approval');
  }
  const rules = config.rules.filter(r => r.enabled === true && r.projectIds.includes(task.projectId)
    && (task.origin !== 'gemini_app' || r.allowRemoteOrigin === true));
  if (!rules.length) return reject('No eligible rule');
  try {
    const args = commandArgs(approval);
    if (!args?.length) return reject('Unsupported command syntax');
    const root = await realpath(sandbox.getProject(task.projectId).rootPath);
    const cwd = approval.cwd == null ? root : await realpath(approval.cwd);
    const subdir = relative(root, cwd);
    if (isAbsolute(subdir) || subdir === '..' || subdir.startsWith('..' + sep) || !(await stat(cwd)).isDirectory()) {
      return reject('Invalid working directory');
    }
    if (/^ssh(?:\.exe)?$/i.test(args[0])) {
      const dest = sshTarget(args);
      if (!dest) return reject('Unsupported SSH arguments');
      const rule = rules.find(r => r.allowedHosts.some(entry => {
        const [name, port] = entry.trim().toLowerCase().split(':');
        const host = dest.login && name.includes('@') ? dest.login + '@' + dest.host : dest.host;
        return name === host && (!port || port === dest.port);
      }));
      if (rule) return { matched: true, ruleId: rule.id, ruleLabel: rule.label, kind: 'direct_ssh', target: dest.target };
    } else if (/^(?:python(?:\.exe)?|py)$/i.test(args[0])) {
      const script = wrapperPath(args);
      if (!script) return reject('Unsupported Python arguments');
      const target = relative(root, resolve(cwd, script)).split(sep).join('/');
      const rule = rules.find(r => r.allowedWrapperScripts?.includes(target));
      if (rule) {
        const pin = rule.allowedWrapperSha256?.[target];
        if (pin !== undefined) {
          if (await computeProjectScriptSha256(sandbox, task.projectId, target) !== pin) return reject('Wrapper SHA-256 mismatch');
        } else {
          await scriptFile(sandbox, task.projectId, target);
        }
        return { matched: true, ruleId: rule.id, ruleLabel: rule.label, kind: 'wrapper_script', target };
      }
    }
    return reject('No matching SSH destination or wrapper');
  } catch {
    return reject('Unable to verify command or project path');
  }
}
