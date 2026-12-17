import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { HOME } from './db.ts';

export function repoRoot(path: string): string {
  try {
    return execFileSync('git', ['-C', path, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  } catch {
    throw new Error(`not a git repository: ${path}`);
  }
}

/** One worktree + branch per task, so parallel agents never touch each other's files. */
export function createWorktree(repo: string, taskId: string, baseRef = 'HEAD'): { path: string; branch: string; base: string } {
  const path = join(HOME, 'worktrees', taskId);
  const branch = `foreman/${taskId}`;
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-b', branch, path, baseRef], { stdio: 'pipe' });
  const base = execFileSync('git', ['-C', path, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  return { path, branch, base };
}
