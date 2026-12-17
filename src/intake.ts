import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { db, HOME } from './db.ts';

export interface Proposal {
  title: string;
  repo: string | null;
  deliverable: 'branch' | 'pr';
  spec: string;
  questions: string[];
  personas: string[];
  web: boolean;
}

const SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string' },
    repo: { type: ['string', 'null'] },
    deliverable: { enum: ['branch', 'pr'] },
    spec: { type: 'string' },
    questions: { type: 'array', items: { type: 'string' } },
    personas: { type: 'array', items: { type: 'string' } },
    web: { type: 'boolean' },
  },
  required: ['title', 'repo', 'deliverable', 'spec', 'questions', 'personas', 'web'],
  additionalProperties: false,
};

/** Candidate repos: recently used by tasks first, then git repos directly under the scan roots. */
export function listRepos(): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (p: string) => { if (!seen.has(p) && existsSync(p)) { seen.add(p); out.push(p); } };
  const used = db.prepare('SELECT repo FROM tasks GROUP BY repo ORDER BY MAX(created_at) DESC').all() as unknown as { repo: string }[];
  used.forEach((r) => add(r.repo));
  const roots = (process.env.FOREMAN_REPO_ROOTS ?? join(homedir(), 'Documents', 'projects')).split(':');
  for (const root of roots) {
    let names: string[] = [];
    try { names = readdirSync(root); } catch { continue; }
    for (const n of names.sort()) if (existsSync(join(root, n, '.git'))) add(join(root, n));
  }
  return out;
}

function runClaude(prompt: string, timeoutMs = 120_000): Promise<any> {
  const cwd = join(HOME, 'intake'); // neutral dir: no project CLAUDE.md leaks into planning
  mkdirSync(cwd, { recursive: true });
  return new Promise((resolve, reject) => {
    const p = spawn('claude', [
      '-p', '--output-format', 'json', '--tools', '', '--no-session-persistence', '--disable-slash-commands',
      '--max-turns', '3', '--json-schema', JSON.stringify(SCHEMA),
    ], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    const timer = setTimeout(() => { p.kill('SIGKILL'); reject(new Error('planning timed out')); }, timeoutMs);
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('close', () => {
      clearTimeout(timer);
      try { resolve(JSON.parse(out)); } catch { reject(new Error(`planning failed: ${(err || out).slice(0, 300)}`)); }
    });
    p.stdin.end(prompt);
  });
}

export async function planTask(
  raw: string,
  opts: { repoHint?: string; personas?: { name: string; description: string }[] } = {},
): Promise<Proposal> {
  const repos = listRepos();
  const prompt = [
    'You prepare tasks for autonomous coding agents. Turn the request below into a task definition.',
    '- title: at most 70 characters.',
    '- repo: exactly one of the candidate repo paths, or null if you cannot tell. ' + (opts.repoHint ? `The user says the repo is: ${opts.repoHint}` : ''),
    '- deliverable: "pr" only if the request mentions a pull request, pushing, or shipping; otherwise "branch".',
    '- spec: clear, self-contained instructions for the agent. Keep the user\'s intent and wording of requirements; add structure, not new requirements.',
    '  End with a short "Acceptance criteria" bullet list of things that can be checked. Do not invent facts about the code.',
    '- questions: genuinely blocking ambiguities the user should resolve before starting (usually empty).',
    '- personas: names of expert personas that would help (from the list below), usually empty.',
    '- web: true only if the task needs browsing the internet.',
    '',
    'Candidate repos:',
    ...repos.slice(0, 60).map((r) => `- ${r}`),
    '',
    'Personas available:',
    ...(opts.personas?.length ? opts.personas.map((p) => `- ${p.name}: ${p.description}`) : ['(none)']),
    '',
    'Request:',
    '<<<',
    raw,
    '>>>',
  ].join('\n');

  const res = await runClaude(prompt);
  const o = res.structured_output ?? (() => { try { return JSON.parse(String(res.result ?? '').replace(/^```(?:json)?|```$/gm, '').trim()); } catch { return null; } })();
  if (!o) throw new Error('planning returned no structured output');
  const names = new Set((opts.personas ?? []).map((p) => p.name));
  return {
    title: String(o.title ?? raw.split('\n')[0]).slice(0, 80),
    repo: typeof o.repo === 'string' && repos.includes(o.repo) ? o.repo : null,
    deliverable: o.deliverable === 'pr' ? 'pr' : 'branch',
    spec: String(o.spec ?? raw),
    questions: Array.isArray(o.questions) ? o.questions.map(String) : [],
    personas: Array.isArray(o.personas) ? o.personas.map(String).filter((n: string) => names.has(n)) : [],
    web: !!o.web,
  };
}
