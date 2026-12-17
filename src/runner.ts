import { spawn, type ChildProcess } from 'node:child_process';

export interface TurnOpts {
  cwd: string;
  sessionId: string;
  resume: boolean; // false: create the session with --session-id; true: --resume it
  prompt: string;
  maxTurns: number;
  appendSystem: string;
  model?: string | null;
  extraArgs?: string[];
  env?: Record<string, string>;
}

export interface TurnResult {
  code: number | null;
  signal: string | null;
  stderr: string;
}

export interface TurnHandle {
  proc: ChildProcess;
  done: Promise<TurnResult>;
}

/**
 * Run ONE turn of a Claude Code session: a short-lived `claude -p` process that
 * reads the prompt from stdin, streams JSON events, and exits when the turn ends.
 * A task waiting on the user therefore has no process at all.
 */
export function runTurn(o: TurnOpts, onEvent: (ev: any) => void): TurnHandle {
  const args = [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--dangerously-skip-permissions',
    '--max-turns', String(o.maxTurns),
    '--append-system-prompt', o.appendSystem,
    ...(o.model ? ['--model', o.model] : []),
    ...(o.extraArgs ?? []),
    ...(o.resume ? ['--resume', o.sessionId] : ['--session-id', o.sessionId]),
  ];

  // detached => own process group, so we can kill claude and every tool it spawned together
  const proc = spawn('claude', args, { cwd: o.cwd, detached: true, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...(o.env ?? {}) } });
  proc.stdin!.on('error', () => {});
  proc.stdin!.end(o.prompt);

  let buf = '';
  proc.stdout!.setEncoding('utf8');
  proc.stdout!.on('data', (d: string) => {
    buf += d;
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      try { onEvent(JSON.parse(line)); } catch { onEvent({ type: 'raw', text: line }); }
    }
  });

  let stderr = '';
  proc.stderr!.setEncoding('utf8');
  proc.stderr!.on('data', (d: string) => { stderr = (stderr + d).slice(-4000); });

  const done = new Promise<TurnResult>((resolve) => {
    proc.on('error', (e) => resolve({ code: -1, signal: null, stderr: String(e.message) }));
    proc.on('close', (code, signal) => resolve({ code, signal, stderr }));
  });

  return { proc, done };
}

export function killTree(proc: ChildProcess, sig: NodeJS.Signals = 'SIGTERM'): void {
  if (!proc.pid) return;
  try { process.kill(-proc.pid, sig); } catch { /* already gone */ }
}
