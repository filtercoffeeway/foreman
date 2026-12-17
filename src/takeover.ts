import { execFileSync, spawn } from 'node:child_process';
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/** Command a human runs in a terminal to continue this exact session. */
export function takeoverCommand(worktree: string, sessionId: string): string {
  const override = process.env.FOREMAN_TAKEOVER_COMMAND; // tests only
  if (override) return override.replaceAll('{sid}', sessionId).replaceAll('{wt}', worktree);
  return `cd ${shq(worktree)} && claude --dangerously-skip-permissions --resume ${sessionId}`;
}

/** Open a terminal window running `cmd`. FOREMAN_TERMINAL = Terminal (default) | iTerm | none. */
export function openTerminal(cmd: string): void {
  const app = process.env.FOREMAN_TERMINAL ?? 'Terminal';
  if (app === 'none') {
    spawn('/bin/sh', ['-c', cmd], { detached: true, stdio: 'ignore' }).unref();
    return;
  }
  const script =
    app === 'iTerm'
      ? ['on run argv', 'tell application "iTerm"', 'activate', 'set w to (create window with default profile)',
         'tell current session of w to write text (item 1 of argv)', 'end tell', 'end run']
      : ['on run argv', 'tell application "Terminal"', 'activate', 'do script (item 1 of argv)', 'end tell', 'end run'];
  const args = script.flatMap((l) => ['-e', l]);
  spawn('osascript', [...args, cmd], { stdio: 'ignore' }).on('error', () => {});
}

/** Is an interactive (non -p) claude process attached to this session? */
export function interactiveSessionAlive(sessionId: string): boolean {
  try {
    const out = execFileSync('ps', ['-axo', 'command='], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    return out.split('\n').some((l) => l.includes(sessionId) && !/\s-p\s/.test(l) && !l.includes('Foreman-probe'));
  } catch {
    return false;
  }
}

/** Find the session transcript Claude Code writes under ~/.claude/projects/<encoded-cwd>/<id>.jsonl */
export function findTranscript(sessionId: string): string | null {
  const root = join(homedir(), '.claude', 'projects');
  if (!existsSync(root)) return null;
  for (const d of readdirSync(root)) {
    const p = join(root, d, `${sessionId}.jsonl`);
    if (existsSync(p)) return p;
  }
  return null;
}

/** Read complete lines appended since `offset`. Returns the lines and the new offset. */
export function readNewLines(path: string, offset: number): { lines: string[]; offset: number } {
  const size = statSync(path).size;
  if (size <= offset) return { lines: [], offset };
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(size - offset);
    readSync(fd, buf, 0, buf.length, offset);
    const text = buf.toString('utf8');
    const cut = text.lastIndexOf('\n');
    if (cut < 0) return { lines: [], offset };
    return { lines: text.slice(0, cut).split('\n').filter(Boolean), offset: offset + Buffer.byteLength(text.slice(0, cut + 1)) };
  } finally {
    closeSync(fd);
  }
}
