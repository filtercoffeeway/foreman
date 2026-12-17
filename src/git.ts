import { execFileSync } from 'node:child_process';
import type { Task } from './db.ts';

const git = (cwd: string, args: string[], timeout = 60_000): string =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout, maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });

const errText = (e: unknown): string => {
  const x = e as { stderr?: Buffer | string; message?: string };
  return String(x.stderr || x.message || e).trim().slice(0, 400);
};

export interface DiffInfo { base: string | null; commits: string; stat: string; status: string; diff: string; truncated: boolean }

export function diffInfo(t: Task): DiffInfo {
  if (!t.worktree) return { base: null, commits: '', stat: '', status: '', diff: '', truncated: false };
  let base = t.base_sha;
  if (!base) {
    // tasks created before base_sha existed: fall back to the merge-base with the main checkout
    try { base = git(t.worktree, ['merge-base', 'HEAD', git(t.repo, ['rev-parse', 'HEAD']).trim()]).trim(); } catch { base = 'HEAD'; }
  }
  const full = git(t.worktree, ['diff', base]);
  const CAP = 400_000;
  return {
    base,
    commits: git(t.worktree, ['log', '--oneline', `${base}..HEAD`]).trim(),
    stat: git(t.worktree, ['diff', '--stat', base]).trim(),
    status: git(t.worktree, ['status', '--short']).trim(),
    diff: full.length > CAP ? full.slice(0, CAP) : full,
    truncated: full.length > CAP,
  };
}

/** Merge the task branch into whatever branch is checked out in the main repo. Refuses on a dirty tree. */
export function mergeLocal(t: Task): { into: string } {
  if (!t.branch || !t.worktree) throw new Error('task has no branch');
  if (git(t.worktree, ['status', '--porcelain']).trim()) throw new Error('worktree has uncommitted changes; ask the agent to commit first');
  if (git(t.repo, ['status', '--porcelain']).trim()) throw new Error('your main checkout has uncommitted changes; commit or stash them first');
  const into = git(t.repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
  try {
    git(t.repo, ['merge', '--no-ff', '-m', `Merge ${t.branch}: ${t.title}`, t.branch]);
  } catch (e) {
    try { git(t.repo, ['merge', '--abort']); } catch { /* nothing to abort */ }
    throw new Error(`merge into ${into} failed (aborted, nothing changed): ${errText(e)}`);
  }
  return { into };
}

/** Push the branch and open a PR. Only ever called from an explicit user click. */
export function createPR(t: Task): string {
  if (!t.branch || !t.worktree) throw new Error('task has no branch');
  try {
    git(t.worktree, ['push', '-u', 'origin', t.branch], 120_000);
    const out = execFileSync('gh', ['pr', 'create', '--fill', '--head', t.branch], {
      cwd: t.worktree, encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'],
    });
    return out.trim().split('\n').pop()!.trim();
  } catch (e) {
    throw new Error(`could not create PR: ${errText(e)}`);
  }
}

export function removeWorktree(t: Task, deleteBranch: 'safe' | 'force' | 'no'): void {
  if (t.worktree) { try { git(t.repo, ['worktree', 'remove', '--force', t.worktree]); } catch { /* already gone */ } }
  if (t.branch && deleteBranch !== 'no') { try { git(t.repo, ['branch', deleteBranch === 'force' ? '-D' : '-d', t.branch]); } catch { /* keep unmerged branch */ } }
}
