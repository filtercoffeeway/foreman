// Deploys run by Foreman, never by agents: merge a task into the repo's default branch, then run the project's deploy
// command from the repo checkout. One deploy at a time per repo, so parallel tasks can never overwrite each other.
import { execFileSync, spawn } from 'node:child_process';
import { addEvent, getProject, getTask, updateTask, type Project } from './db.ts';

const DEPLOY_TIMEOUT_MS = 20 * 60_000;

const git = (cwd: string, args: string[], timeout = 120_000): string =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout, maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const errText = (e: unknown): string => String((e as any)?.stderr || (e as any)?.message || e).trim().slice(0, 500);

// ---------- one deploy at a time per repo ----------
const chains = new Map<string, Promise<unknown>>();
const busy = new Set<string>(); // repos with a deploy queued or running
function serialized<T>(repo: string, fn: () => Promise<T>): Promise<T> {
  const prev = chains.get(repo) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const tail = run.catch(() => {}).finally(() => { if (chains.get(repo) === tail) { chains.delete(repo); busy.delete(repo); } });
  chains.set(repo, tail);
  busy.add(repo);
  return run;
}
export const deployBusy = (repo: string): boolean => busy.has(repo);

/** The branch deploys come from: origin's HEAD if known, else main or master. */
export function defaultBranch(repo: string): string {
  try { return git(repo, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).replace(/^origin\//, ''); } catch { /* no remote HEAD */ }
  for (const b of ['main', 'master']) { try { git(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${b}`]); return b; } catch { /* try next */ } }
  throw new Error('cannot tell the default branch (no origin/HEAD, main or master)');
}

/** Checks the main checkout can be deployed from, and brings it up to date with origin (fast-forward only). */
function prepareRepo(repo: string, log: (s: string) => void): string {
  const branch = defaultBranch(repo);
  const current = git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (current !== branch) throw new Error(`${repo} has ${current} checked out; deploys come from ${branch}. Check out ${branch} there first.`);
  if (git(repo, ['status', '--porcelain'])) throw new Error(`${repo} has uncommitted changes; commit or stash them first.`);
  let upstream = '';
  try { upstream = git(repo, ['rev-parse', '--abbrev-ref', '@{upstream}']); } catch { /* no upstream: local-only repo */ }
  if (upstream) {
    log(`Pulling ${upstream} (fast-forward only)…`);
    try { git(repo, ['pull', '--ff-only', '--quiet']); } catch (e) { throw new Error(`could not fast-forward ${branch} from ${upstream}: ${errText(e)}`); }
  }
  return branch;
}

/** Runs the deploy command in the repo, streaming output to `out`. Rejects on a non-zero exit or timeout. */
function runCommand(cmd: string, cwd: string, out: (chunk: string) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn(process.env.SHELL || '/bin/zsh', ['-c', cmd], { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
    const timer = setTimeout(() => { try { process.kill(-p.pid!, 'SIGTERM'); } catch { /* gone */ } reject(new Error(`deploy timed out after ${DEPLOY_TIMEOUT_MS / 60_000} minutes`)); }, DEPLOY_TIMEOUT_MS);
    p.stdout.setEncoding('utf8'); p.stderr.setEncoding('utf8');
    p.stdout.on('data', out); p.stderr.on('data', out);
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('close', (code) => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(`deploy command exited with code ${code}`)); });
  });
}

/** Collects command output and writes it to the task log in chunks, so a long deploy shows progress. */
function outputSink(taskId: string | null, collect: string[]): { write: (s: string) => void; flush: () => void } {
  let buf = '';
  let timer: NodeJS.Timeout | null = null;
  const flush = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!buf) return;
    if (taskId) addEvent(taskId, 'deploy_log', { text: buf.slice(-20_000) });
    buf = '';
  };
  return {
    write: (s) => { collect.push(s); buf += s; if (!timer) timer = setTimeout(flush, 1500); },
    flush,
  };
}

function prMerged(prUrl: string): boolean {
  try {
    const state = execFileSync('gh', ['pr', 'view', prUrl, '--json', 'state', '-q', '.state'], { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    return state === 'MERGED';
  } catch (e) { throw new Error(`could not check the PR on GitHub: ${errText(e)}`); }
}

export function deployConfig(projectId: string | null): Project & { deploy_repo: string; deploy_cmd: string } {
  const p = projectId ? getProject(projectId) : undefined;
  if (!p?.deploy_cmd?.trim() || !p.deploy_repo) throw new Error('this task\'s project has no deploy command; set one under ☰ → Projects');
  return p as Project & { deploy_repo: string; deploy_cmd: string };
}

/**
 * Merge a reviewed task into the default branch (or, for a PR task, require the PR to be merged on GitHub) and deploy.
 * Returns once the deploy is queued; progress and the result go to the task log.
 */
export function mergeAndDeploy(id: string, hooks: { beforeMerge: (id: string) => Promise<void>; afterMerge: (id: string) => void; notify: (msg: string, id: string) => void }): void {
  const t = getTask(id);
  if (!t) throw new Error('no such task');
  if (t.status !== 'review') throw new Error('only tasks in review can be merged and deployed');
  const cfg = deployConfig(t.project_id);
  if (t.repo !== cfg.deploy_repo) throw new Error(`this task is in ${t.repo}, but the project deploys ${cfg.deploy_repo}`);
  if (busy.has(cfg.deploy_repo)) addEvent(id, 'note', { text: 'Another deploy of this repo is running; this one will start when it finishes.' });
  updateTask(id, { note: 'Deploying…' });

  void serialized(cfg.deploy_repo, async () => {
    const log = (text: string) => addEvent(id, 'note', { text });
    const output: string[] = [];
    const sink = outputSink(id, output);
    let merged = false;
    try {
      const branch = prepareRepo(cfg.deploy_repo, log);
      const cur = getTask(id)!;
      if (cur.pr_url) {
        if (!prMerged(cur.pr_url)) throw new Error('the PR is not merged on GitHub yet; merge it there, then deploy');
        log(`PR is merged on GitHub; ${branch} is up to date.`);
      } else if (cur.branch) {
        let inMain = false;
        try { git(cfg.deploy_repo, ['merge-base', '--is-ancestor', cur.branch, 'HEAD']); inMain = true; } catch { /* not merged yet */ }
        if (!inMain) {
          await hooks.beforeMerge(id); // stop the agent and check its worktree is committed
          if (cur.worktree && git(cur.worktree, ['status', '--porcelain'])) throw new Error('the task worktree has uncommitted changes; ask the agent to commit first');
          try { git(cfg.deploy_repo, ['merge', '--no-ff', '-m', `Merge ${cur.branch}: ${cur.title}`, cur.branch]); }
          catch (e) {
            try { git(cfg.deploy_repo, ['merge', '--abort']); } catch { /* nothing to abort */ }
            throw new Error(`merging ${cur.branch} into ${branch} failed (aborted, nothing changed): ${errText(e)}`);
          }
          merged = true;
          log(`Merged ${cur.branch} into ${branch} (not pushed).`);
        } else log(`${cur.branch} is already in ${branch}.`);
      }
      const rev = git(cfg.deploy_repo, ['rev-parse', '--short', 'HEAD']);
      log(`Deploying ${branch} @ ${rev}: ${cfg.deploy_cmd}`);
      await runCommand(cfg.deploy_cmd, cfg.deploy_repo, sink.write);
      sink.flush();
      hooks.afterMerge(id);
      updateTask(id, { status: 'done', note: `Deployed ${branch} @ ${rev}` });
      log(`Deployed ${branch} @ ${rev}.`);
      hooks.notify(`${getTask(id)!.title}: deployed`, id);
    } catch (e) {
      sink.flush();
      const msg = (e as Error).message;
      updateTask(id, { note: `Deploy failed${merged ? ' (the merge is kept; Merge & deploy again retries the deploy)' : ''}: ${msg}` });
      log(`Deploy failed: ${msg}`);
      hooks.notify(`${getTask(id)!.title}: deploy failed`, id);
    }
  });
}

/** Deploy the project's default branch as it is (no task). Resolves with the output when done. */
export function deployProject(projectId: string): Promise<{ ok: boolean; rev?: string; output: string; error?: string }> {
  const cfg = deployConfig(projectId);
  return serialized(cfg.deploy_repo, async () => {
    const output: string[] = [];
    try {
      const branch = prepareRepo(cfg.deploy_repo, (s) => output.push(s + '\n'));
      const rev = git(cfg.deploy_repo, ['rev-parse', '--short', 'HEAD']);
      output.push(`Deploying ${branch} @ ${rev}: ${cfg.deploy_cmd}\n`);
      await runCommand(cfg.deploy_cmd, cfg.deploy_repo, (s) => output.push(s));
      return { ok: true, rev, output: output.join('').slice(-30_000) };
    } catch (e) {
      return { ok: false, output: output.join('').slice(-30_000), error: (e as Error).message };
    }
  });
}
