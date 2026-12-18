import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HOME, type Task } from './db.ts';
import { SENSITIVE_DENY } from './personas.ts';
import type { GuardPolicy } from './guardrules.ts';

/**
 * Safety policy for autonomous agents (see guardrules.ts for the rules and their limits).
 * Optional overrides in ~/.foreman/policy.json:
 *   { "extraDeny": ["npm\\s+publish"],       // regexes tested against every shell segment
 *     "allowWriteRoots": ["/Users/me/other"],  // extra places Edit/Write may touch (default: worktree + temp dirs)
 *     "allowEnvFiles": false,                  // let agents read .env files
 *     "worktreeTtlDays": 7 }
 */
export interface Policy {
  extraDeny: string[]; allowWriteRoots: string[]; allowEnvFiles: boolean; worktreeTtlDays: number;
}

export function loadPolicy(): Policy {
  const base: Policy = { extraDeny: [], allowWriteRoots: [], allowEnvFiles: false, worktreeTtlDays: 7 };
  const f = join(HOME, 'policy.json');
  if (!existsSync(f)) return base;
  try {
    const o = JSON.parse(readFileSync(f, 'utf8'));
    return {
      extraDeny: Array.isArray(o.extraDeny) ? o.extraDeny.map(String) : [],
      allowWriteRoots: Array.isArray(o.allowWriteRoots) ? o.allowWriteRoots.map(String) : [],
      allowEnvFiles: o.allowEnvFiles === true,
      worktreeTtlDays: Number(o.worktreeTtlDays) > 0 ? Number(o.worktreeTtlDays) : base.worktreeTtlDays,
    };
  } catch { return base; }
}

const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;
const GUARD_PATH = join(import.meta.dirname, 'guard.ts');
const TOOLS = 'Bash|Read|Grep|Glob|Edit|MultiEdit|Write|NotebookEdit|WebFetch|WebSearch';

/** Writes the task's policy file and returns the --settings JSON that installs the guard hook. */
export function settingsFor(t: Task): string {
  const pol = loadPolicy();
  const dir = join(HOME, 'policies');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${t.id}.json`);
  const gp: GuardPolicy = {
    deliverable: t.deliverable, allow_web: !!t.allow_web, worktree: t.worktree!,
    allowWriteRoots: pol.allowWriteRoots, allowEnvFiles: pol.allowEnvFiles, extraDeny: pol.extraDeny,
  };
  writeFileSync(file, JSON.stringify(gp));
  const command = `${shq(process.execPath)} ${shq(GUARD_PATH)} ${shq(file)}`;
  return JSON.stringify({
    // Read deny rules are enforced by Claude Code itself; Bash rules are not, hence the hook for everything.
    permissions: { deny: pol.allowEnvFiles ? [] : SENSITIVE_DENY },
    hooks: { PreToolUse: [{ matcher: TOOLS, hooks: [{ type: 'command', command, timeout: 15 }] }] },
  });
}

const PLANNER_TOOLS = 'Read|Grep|Glob';

/** --settings JSON for the task planner: read-only, confined to the given repos, same secret-file rules as agents. */
export function plannerSettings(repos: string[]): string {
  const pol = loadPolicy();
  const dir = join(HOME, 'policies');
  mkdirSync(dir, { recursive: true });
  // one file per repo set, so concurrent planning calls never see each other's read roots
  const file = join(dir, `planner-${createHash('sha256').update(repos.join('\n')).digest('hex').slice(0, 12)}.json`);
  const gp: GuardPolicy = {
    deliverable: 'branch', allow_web: false, worktree: repos[0], allowWriteRoots: [], allowEnvFiles: pol.allowEnvFiles,
    extraDeny: pol.extraDeny, readRoots: repos,
  };
  writeFileSync(file, JSON.stringify(gp));
  const command = `${shq(process.execPath)} ${shq(GUARD_PATH)} ${shq(file)}`;
  return JSON.stringify({
    permissions: { deny: pol.allowEnvFiles ? [] : SENSITIVE_DENY },
    hooks: { PreToolUse: [{ matcher: PLANNER_TOOLS, hooks: [{ type: 'command', command, timeout: 15 }] }] },
  });
}

