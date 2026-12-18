// Pure helpers for multi-task plans (no I/O, unit-tested in test/plan.test.ts).

export interface PlannedTask {
  key: string; // stable id inside one plan: t1, t2, ...
  title: string;
  repo: string | null;
  deliverable: 'branch' | 'pr';
  spec: string;
  personas: string[];
  web: boolean;
  after: string[]; // keys of tasks in this plan that must reach review/done first
}

export const MAX_TASKS = 8;

/**
 * Makes `after` safe: only keys of other tasks in the plan, no duplicates, and no cycles
 * (an edge that would close a cycle is dropped, keeping earlier tasks' edges first).
 */
export function cleanDeps(tasks: PlannedTask[]): PlannedTask[] {
  const keys = new Set(tasks.map((t) => t.key));
  const kept = new Map<string, string[]>(tasks.map((t) => [t.key, []]));
  const reaches = (from: string, to: string, seen = new Set<string>()): boolean => {
    if (from === to) return true;
    if (seen.has(from)) return false;
    seen.add(from);
    return (kept.get(from) ?? []).some((n) => reaches(n, to, seen));
  };
  for (const t of tasks) {
    for (const d of new Set(t.after)) {
      if (!keys.has(d) || d === t.key) continue;
      if (reaches(d, t.key)) continue; // d already (transitively) waits for t: adding t -> d would loop
      kept.get(t.key)!.push(d);
    }
  }
  return tasks.map((t) => ({ ...t, after: kept.get(t.key)! }));
}

/** Order in which to create the tasks so every dependency exists before its dependents (stable otherwise). */
export function queueOrder(tasks: PlannedTask[]): PlannedTask[] {
  const clean = cleanDeps(tasks);
  const done = new Set<string>();
  const out: PlannedTask[] = [];
  while (out.length < clean.length) {
    const next = clean.find((t) => !done.has(t.key) && t.after.every((d) => done.has(d)));
    if (!next) break; // unreachable after cleanDeps; guard against an infinite loop anyway
    done.add(next.key);
    out.push(next);
  }
  return out;
}

/** Gives every task a unique key, keeping the planner's keys where they are usable. */
export function assignKeys<T extends { key?: unknown }>(tasks: T[]): (T & { key: string })[] {
  const used = new Set<string>();
  let n = 1;
  return tasks.map((t) => {
    let k = typeof t.key === 'string' && /^[A-Za-z0-9_-]{1,20}$/.test(t.key) && !used.has(t.key) ? t.key : '';
    while (!k || used.has(k)) k = `t${n++}`;
    used.add(k);
    return { ...t, key: k };
  });
}
