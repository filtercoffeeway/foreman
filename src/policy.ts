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
 *     "defaultBudgetUsd": 5, "worktreeTtlDays": 7 }
 */
export interface Policy {
  extraDeny: string[]; allowWriteRoots: string[]; allowEnvFiles: boolean; defaultBudgetUsd: number; worktreeTtlDays: number;
}

export function loadPolicy(): Policy {
  const base: Policy = { extraDeny: [], allowWriteRoots: [], allowEnvFiles: false, defaultBudgetUsd: Number(process.env.FOREMAN_DEFAULT_BUDGET ?? 5), worktreeTtlDays: 7 };
  const f = join(HOME, 'policy.json');
  if (!existsSync(f)) return base;
  try {
    const o = JSON.parse(readFileSync(f, 'utf8'));
    return {
      extraDeny: Array.isArray(o.extraDeny) ? o.extraDeny.map(String) : [],
      allowWriteRoots: Array.isArray(o.allowWriteRoots) ? o.allowWriteRoots.map(String) : [],
      allowEnvFiles: o.allowEnvFiles === true,
      defaultBudgetUsd: Number(o.defaultBudgetUsd) > 0 ? Number(o.defaultBudgetUsd) : base.defaultBudgetUsd,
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

export const budgetOf = (t: Task): number => t.budget_usd ?? loadPolicy().defaultBudgetUsd;
