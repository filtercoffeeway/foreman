// Pure policy rules used by the PreToolUse hook (guard.ts). Kept free of I/O so they can be unit-tested.
//
// Why a hook: agents run with --dangerously-skip-permissions, and in this Claude Code version Bash deny rules in
// settings are not enforced (verified), while hooks are. This is defence in depth, NOT a sandbox: Bash can still do
// many things these patterns do not recognise (scripts that open sockets, clever quoting, etc.).
import { existsSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, resolve, sep } from 'node:path';

export interface GuardPolicy {
  deliverable: 'branch' | 'pr';
  allow_web: boolean;
  worktree: string;
  allowWriteRoots: string[];
  allowEnvFiles: boolean;
  extraDeny: string[]; // regex sources tested against every shell segment
  readRoots?: string[]; // if set, Read/Grep/Glob may only look inside these dirs (used by the read-only task planner)
}

const HOME = homedir();

// ---------- helpers ----------

function realish(p: string): string {
  let cur = resolve(p);
  const tail: string[] = [];
  while (!existsSync(cur) && dirname(cur) !== cur) { tail.unshift(cur.slice(dirname(cur).length + 1)); cur = dirname(cur); }
  let base = cur;
  try { base = realpathSync(cur); } catch { /* keep */ }
  return tail.length ? resolve(base, ...tail) : base;
}

const expand = (p: string, cwd: string): string => realish(resolve(cwd, p.replace(/^~(?=\/|$)/, HOME).replace(/^\$HOME(?=\/|$)/, HOME)));

const SENSITIVE_BASENAME = /^(\.env(\.(local|prod|production|staging|development))?|\.netrc|\.npmrc|\.pypirc|id_rsa.*|id_ed25519.*|.+\.pem|.+\.key|credentials\.json)$/;
const SENSITIVE_DIRS = [`${HOME}/.ssh`, `${HOME}/.aws`, `${HOME}/.gnupg`, `${HOME}/.config/gh`, `${HOME}/.foreman/secret`, `${HOME}/.claude/.credentials.json`];

export function isSensitivePath(abs: string, allowEnvFiles = false): boolean {
  if (SENSITIVE_DIRS.some((d) => abs === d || abs.startsWith(d + sep))) return true;
  const base = abs.split(sep).pop() ?? '';
  if (allowEnvFiles && /^\.env/.test(base)) return false;
  return SENSITIVE_BASENAME.test(base);
}

const PROTECTED_WRITE = [
  `${HOME}/.ssh`, `${HOME}/.zshrc`, `${HOME}/.zprofile`, `${HOME}/.zshenv`, `${HOME}/.bashrc`, `${HOME}/.bash_profile`, `${HOME}/.profile`,
  `${HOME}/.gitconfig`, `${HOME}/Library/LaunchAgents`, `${HOME}/Library/LaunchDaemons`, `${HOME}/.claude`, `${HOME}/.foreman`, `${HOME}/.aws`, '/etc', '/Library', '/System', '/usr', '/bin', '/sbin',
];
const PROTECTED_RE = new RegExp(
  `(?:^|[\\s'"=<>:])(?:~|\\$HOME|${HOME.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})/(?:\\.ssh|\\.zshrc|\\.zprofile|\\.zshenv|\\.bashrc|\\.bash_profile|\\.profile|\\.gitconfig|Library/Launch(?:Agents|Daemons)|\\.claude|\\.foreman|\\.aws)(?=$|[\\s'"/;|&)])|(?:^|[\\s'"=<>:])/(?:etc|Library|System|usr|bin|sbin)/`,
);

const DANGEROUS_RM_TARGETS = new Set(['/', '/*', '~', '~/', '~/*', '$HOME', '$HOME/', '$HOME/*', '..', '../', '../*']);
function dangerousRmTarget(tok: string): boolean {
  if (DANGEROUS_RM_TARGETS.has(tok)) return true;
  const t = tok.replace(/^~(?=\/|$)/, HOME).replace(/^\$HOME(?=\/|$)/, HOME).replace(/\/\*?$/, '');
  if (t === HOME || t === '' ) return true;
  if (t.startsWith(HOME + '/') && t.slice(HOME.length + 1).split('/').length === 1) return true; // direct child of home (Documents, Desktop, ...)
  return ['/etc', '/usr', '/var', '/bin', '/sbin', '/opt', '/System', '/Library', '/Applications', '/Users'].includes(t);
}

// ---------- shell parsing (approximate; errs towards over-splitting) ----------

export function segments(cmd: string): string[] {
  const out: string[] = [];
  const walk = (c: string, depth: number): void => {
    if (depth > 4) return;
    for (const m of c.matchAll(/\$\(([^()]*)\)/g)) walk(m[1], depth + 1);
    for (const m of c.matchAll(/`([^`]*)`/g)) walk(m[1], depth + 1);
    for (const m of c.matchAll(/\b(?:bash|sh|zsh|dash)\s+(?:-[a-zA-Z]*c)\s+(?:'([^']*)'|"([^"]*)")/g)) walk(m[1] ?? m[2] ?? '', depth + 1);
    for (const m of c.matchAll(/\beval\s+(?:'([^']*)'|"([^"]*)")/g)) walk(m[1] ?? m[2] ?? '', depth + 1);
    for (const part of c.split(/&&|\|\||;|\||\n|&(?!&)/)) { const t = part.trim(); if (t) out.push(t); }
  };
  walk(cmd, 0);
  return out;
}

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'ssh', 'sudo', 'su', 'doas', 'eval', 'source', '.', 'xargs', 'env', 'exec']);
const LOCAL_HOSTS = /^(?:[^@\s]+@)?(?:localhost|127(?:\.\d+){3}|::1|0\.0\.0\.0)$/i;

/**
 * Text that is data rather than commands, removed before the rules run:
 * - heredoc bodies fed to anything but a shell (e.g. a python script that edits a file containing the word sudo);
 * - the remote command of `ssh <host> ...`: it runs on another machine, and these rules protect this one.
 *   ssh to localhost is kept, since it runs here.
 */
export function stripData(cmd: string): string {
  // heredocs: <<EOF, <<-EOF, <<'EOF', <<"EOF"
  const lines = cmd.split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    out.push(line);
    const m = line.match(/^(.*?)<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/);
    if (!m) continue;
    const before = normalize(m[1].split(/&&|\|\||;|\|/).pop() ?? '').trim();
    const word = (before.split(/\s+/)[0] ?? '').replace(/^.*\//, '');
    const toShell = SHELLS.has(word);
    let j = i + 1;
    while (j < lines.length && lines[j].replace(/^\t+/, '') !== m[3]) j++;
    if (!toShell) { i = j; if (j < lines.length) out.push(lines[j]); } // drop the body, keep the terminator line
  }
  let s = out.join('\n');
  // ssh remote commands (quoted or bare, up to the end of the segment)
  s = s.replace(/(^|[\s;&|(])ssh((?:\s+-[A-Za-z]+(?:\s+(?!-)[^\s'"]+)?)*)\s+([^\s'"-][^\s'"]*)\s+('(?:[^']*)'|"(?:[^"\\]|\\.)*"|[^;&|\n]+)/g,
    (all, pre, opts, host, _remote) => (LOCAL_HOSTS.test(host) ? all : `${pre}ssh${opts} ${host} REMOTE_CMD`));
  return s;
}

const WRAPPERS = new Set(['env', 'command', 'nohup', 'time', 'exec', 'builtin', 'nice', 'xargs', 'stdbuf', 'caffeinate', 'then', 'do', 'else', '!', '{', '(']);

/** Drop leading VAR=value assignments and wrapper commands so rules see the real command word. */
export function normalize(seg: string): string {
  let toks = seg.replace(/^[\s({]+/, '').split(/\s+/);
  for (let guard = 0; guard < 8 && toks.length; guard++) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[0])) { toks.shift(); continue; }
    if (toks[0] === 'timeout' && toks.length > 2) { toks = toks.slice(2); continue; }
    if (WRAPPERS.has(toks[0]) && toks.length > 1) {
      toks.shift();
      while (toks[0]?.startsWith('-') && toks.length > 1) toks.shift();
      continue;
    }
    break;
  }
  return toks.join(' ');
}

const READERS = new Set(['cat', 'less', 'more', 'head', 'tail', 'bat', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'sed', 'awk', 'cut', 'sort', 'uniq', 'tr', 'xxd', 'od', 'hexdump', 'strings', 'base64', 'cp', 'scp', 'rsync', 'open', 'source', '.', 'nl', 'tac', 'jq', 'yq', 'diff', 'cmp', 'dotenv', 'direnv']);
const WRITERS = new Set(['cp', 'mv', 'tee', 'sed', 'rm', 'chmod', 'chown', 'ln', 'install', 'dd', 'touch', 'mkdir', 'truncate', 'rsync', 'scp']);
const SENSITIVE_TOKEN = /(?:^|[\s'"=:/])(\.env(?:\.(?:local|prod|production|staging|development))?|\.netrc|\.npmrc|\.pypirc|id_rsa\S*|id_ed25519\S*|\S+\.pem|\S+\.key|\.ssh\/\S*|\.aws\/\S*|\.gnupg\/\S*|\.config\/gh\/\S*|\.foreman\/secret)(?=$|[\s'";|&)])/;

function ghVerdict(tokens: string[], isPr: boolean): string | null {
  const sub = tokens[1] ?? '';
  const sub2 = tokens[2] ?? '';
  if (['auth', 'secret', 'release', 'api', 'ssh-key', 'gpg-key', 'workflow', 'codespace', 'extension', 'alias', 'config', 'variable', 'cache', 'label'].includes(sub)) return `gh ${sub} is not allowed for agents`;
  if (sub === 'repo' && !['view', 'list', 'clone'].includes(sub2)) return `gh repo ${sub2} is not allowed for agents`;
  if (sub === 'pr' && ['merge', 'close', 'review', 'reopen', 'lock'].includes(sub2)) return `gh pr ${sub2} is not allowed for agents (a human decides)`;
  if (sub === 'issue' && ['close', 'delete', 'transfer', 'lock'].includes(sub2)) return `gh issue ${sub2} is not allowed for agents`;
  if (!isPr && !['view', 'list', 'diff', 'checks', 'status', 'clone', '--version', 'help', ''].includes(sub2) && ['pr', 'issue', 'run'].includes(sub)) {
    return `gh ${sub} ${sub2} changes GitHub state; only PR-deliverable tasks may do that`;
  }
  return null;
}

function bashVerdict(p: GuardPolicy, command: string): string | null {
  const isPr = p.deliverable === 'pr';
  for (const raw of segments(stripData(command))) {
    const seg = normalize(raw);
    if (!seg) continue;
    const toks = seg.split(/\s+/);
    const cmd = toks[0].replace(/^.*\//, ''); // /usr/bin/curl -> curl

    if (cmd === 'rm') {
      const flags = toks.slice(1).filter((t) => t.startsWith('-'));
      const recursive = flags.some((f) => /^-[a-zA-Z]*[rR]/.test(f) || f === '--recursive');
      if (recursive && toks.slice(1).filter((t) => !t.startsWith('-')).some(dangerousRmTarget)) return 'recursive delete of a home/system directory is not allowed';
    }
    if (/^(dd|mkfs\S*|diskutil|fdisk|parted|newfs\S*)$/.test(cmd)) return `${cmd} (disk tools) is not allowed`;
    if (cmd === 'chmod' && toks.some((t) => /^-\S*R/.test(t)) && toks.some((t) => /^0?777$/.test(t))) return 'recursive chmod 777 is not allowed';
    if (/^(launchctl|security|osascript|crontab|systemsetup|pmset|networksetup|scutil|spctl|csrutil|tccutil)$/.test(cmd)) return `${cmd} (system control) is not allowed`;
    if (cmd === 'defaults' && toks[1] === 'write') return 'defaults write is not allowed';

    if (cmd === 'git' && toks[1] === 'push') {
      if (!isPr) return 'pushing is disabled for tasks whose deliverable is a branch';
      const args = toks.slice(2);
      if (args.some((a) => /^(-f|--force.*|--mirror|--delete|-d|--prune)$/.test(a) || a.startsWith('+') || /^:[^\s]+/.test(a))) return 'force/delete/mirror pushes are not allowed';
      if (args.some((a) => !a.startsWith('-') && /(^|[:/])(main|master)$/.test(a))) return 'pushing to main/master is not allowed; push the task branch';
    }
    if (cmd === 'gh') { const v = ghVerdict(toks, isPr); if (v) return v; }

    if (!p.allow_web) {
      if (/^(curl|wget|nc|ncat|netcat|telnet|lynx|w3m|xh|http|https)$/.test(cmd)) return `${cmd}: web access is off for this task`;
      if (/^(python3?|node|ruby|perl|php|deno|bun)$/.test(cmd) && /\s-(c|e|r)\s/.test(seg) && /(https?:\/\/|urllib|requests|httpx|aiohttp|socket|fetch\()/.test(seg)) return 'network code in an inline script: web access is off for this task';
    }

    if (/^(printenv)$/.test(cmd) || /^env$/.test(seg) || /^export\s+-p$/.test(seg) || /^set$/.test(seg) || /^declare\s+-x/.test(seg)) return 'dumping environment variables is not allowed (may expose secrets)';

    if (!p.allowEnvFiles || !/\.env/.test(seg)) {
      if (READERS.has(cmd) && SENSITIVE_TOKEN.test(seg)) {
        if (!(p.allowEnvFiles && /\.env/.test(seg) && !/(id_rsa|id_ed25519|\.pem|\.key|\.ssh|\.aws|\.gnupg|\.netrc|\.npmrc|\.pypirc|\.config\/gh|\.foreman\/secret)/.test(seg))) return 'reading secret files (.env, keys, credentials) through the shell is not allowed';
      }
    }
    // the task's own worktree lives under ~/.foreman: don't let that count as "Foreman data"
    const segNoWt = seg.split(p.worktree).join('WORKTREE').split(realish(p.worktree)).join('WORKTREE');
    if (PROTECTED_RE.test(segNoWt) && (/(^|[^<])>{1,2}/.test(segNoWt) || WRITERS.has(cmd))) return 'modifying shell profiles, ssh/system config or Foreman data is not allowed';

    for (const rx of p.extraDeny) {
      try { if (new RegExp(rx, 'i').test(seg)) return `blocked by your policy.json rule: ${rx}`; } catch { /* bad regex: ignore */ }
    }
  }
  return null;
}

// ---------- entry point ----------

function outsideReadRoots(p: GuardPolicy, abs: string): boolean {
  if (!p.readRoots) return false;
  return !p.readRoots.map(realish).some((r) => abs === r || abs.startsWith(r + sep));
}

export function evaluate(p: GuardPolicy, tool: string, input: Record<string, any>): string | null {
  const cwd = p.worktree;
  switch (tool) {
    case 'Bash':
      return bashVerdict(p, String(input.command ?? ''));
    case 'WebFetch':
    case 'WebSearch':
      return p.allow_web ? null : `${tool}: web access is off for this task`;
    case 'Read':
    case 'NotebookRead': {
      const f = input.file_path ?? input.notebook_path;
      if (!f) return null;
      const abs = expand(String(f), cwd);
      if (isSensitivePath(abs, p.allowEnvFiles)) return 'reading secret files (.env, keys, credentials) is not allowed';
      return outsideReadRoots(p, abs) ? `reads are limited to ${p.readRoots!.join(', ')}` : null;
    }
    case 'Grep':
    case 'Glob': {
      for (const k of ['path', 'glob', 'pattern']) {
        const v = input[k];
        if (typeof v !== 'string' || !v) continue;
        if (SENSITIVE_TOKEN.test(' ' + v) && !p.allowEnvFiles) return 'searching secret files (.env, keys, credentials) is not allowed';
        if (k === 'path' && isSensitivePath(expand(v, cwd), p.allowEnvFiles)) return 'searching secret locations is not allowed';
        if (k === 'path' && outsideReadRoots(p, expand(v, cwd))) return `searches are limited to ${p.readRoots!.join(', ')}`;
        if (k !== 'path' && p.readRoots && /^(\/|~|\$HOME)|(^|\/)\.\.(\/|$)/.test(v)) return 'search patterns must stay inside the repo (no absolute paths or ..)';
      }
      return null;
    }
    case 'Edit':
    case 'MultiEdit':
    case 'Write':
    case 'NotebookEdit': {
      const f = input.file_path ?? input.notebook_path;
      if (!f) return null;
      const abs = expand(String(f), cwd);
      if (isSensitivePath(abs, p.allowEnvFiles)) return 'writing secret files is not allowed';
      const wt = realish(p.worktree);
      if (abs === wt || abs.startsWith(wt + sep)) return null; // the task's own worktree lives under ~/.foreman, so check it before the protected list
      if (PROTECTED_WRITE.some((d) => abs === d || abs.startsWith(d + sep))) return 'writing to shell profiles, ssh/system config or Foreman data is not allowed';
      const roots = [p.worktree, realish(tmpdir()), '/private/tmp', '/tmp', '/private/var/folders', ...p.allowWriteRoots].map((r) => realish(r));
      return roots.some((r) => abs === r || abs.startsWith(r + sep)) ? null : `writes are limited to the task worktree and temp dirs (add allowWriteRoots in policy.json to relax): ${abs}`;
    }
    default:
      return null;
  }
}
