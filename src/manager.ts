import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { HOME as HOME_DIR, db, bus, getTask, getProject, listTasks, updateTask, addEvent, type Task } from './db.ts';
import { createWorktree, repoRoot } from './worktree.ts';
import { mergeLocal, createPR, removeWorktree } from './git.ts';
import { execFileSync as execSync } from 'node:child_process';
import { runTurn, killTree } from './runner.ts';
import { takeoverCommand, openTerminal, interactiveSessionAlive, findTranscript, readNewLines } from './takeover.ts';
import { statSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { isDue, listSchedules, markRun, getSchedule } from './schedule.ts';
import { settingsFor, loadPolicy } from './policy.ts';
import { mergeAndDeploy } from './deploy.ts';
import { refreshDue, appendNote, createPersona, getPersona, askPersona, knowledgeRoots, taskToken } from './personas.ts';

const MAX_CONCURRENT = Number(process.env.FOREMAN_MAX_CONCURRENT ?? 3);
const MAX_RETRIES = 3;
const MAX_TURNS = Number(process.env.FOREMAN_MAX_TURNS ?? 200);
const NOTIFY = process.env.FOREMAN_NO_NOTIFY !== '1';

const SYSTEM_APPEND = [
  'You are running as an autonomous Foreman task inside an isolated git worktree. Work independently and do not wait for confirmation.',
  'If you are genuinely blocked or need a decision from the user, ask one concise question and stop.',
  'The very last line of your final message of each turn must be exactly `FOREMAN_STATUS: DONE` if the task is complete,',
  'or `FOREMAN_STATUS: QUESTION` if you need the user to respond.',
  'Deploying, sudo and ssh to the user\'s machines are allowed when the task calls for them.',
].join(' ');

const MCP_PATH = join(import.meta.dirname, 'mcp.ts');
const MAX_PERSONA_ASKS = Number(process.env.FOREMAN_MAX_PERSONA_ASKS ?? 20);

export const taskPersonas = (t: Task): string[] => { try { return JSON.parse(t.personas) as string[]; } catch { return []; } };

/** Projects with a deploy command deploy through Foreman after review, so parallel tasks never overwrite each other's deploys. */
function deployPrompt(t: Task): string {
  const p = t.project_id ? getProject(t.project_id) : undefined;
  if (!p?.deploy_cmd) return '';
  return `Deploys for this project go through Foreman: after review the user merges this branch and Foreman runs \`${p.deploy_cmd}\` from the merged ${p.deploy_repo}. `
    + 'Do not deploy yourself (from this branch other tasks\' work would be overwritten). When the work is ready, say what the deploy should do and how to verify it, and stop for review. '
    + 'Read-only checks on the target hosts are fine.';
}

function personaPrompt(t: Task): string {
  const lines = taskPersonas(t).map((n) => getPersona(n)).filter((p) => !!p)
    .map((p) => `- ${p!.name}${p!.status === 'pending' ? ' (pending user approval, cannot answer yet)' : ''}: ${p!.description}`);
  return [
    'You have Foreman MCP tools: ask_persona, list_personas, create_persona.',
    lines.length
      ? `Expert personas attached to this task:\n${lines.join('\n')}\nBefore asking the user about something a persona covers, ask that persona: how to do something on the systems it knows, whether a step such as a deploy is expected, or which way is safe. Do not stop to ask the user what a persona can answer. Personas answer only from their own knowledge files and cite them.`
      : 'No expert personas are attached to this task.',
    'If a persona says it cannot answer, stop and ask the user instead of guessing. Use create_persona only for recurring expertise no existing persona covers; it needs user approval.',
  ].join(' ');
}

function mcpArgs(t: Task): string[] {
  const cfg = { mcpServers: { foreman: { command: process.execPath, args: [MCP_PATH], env: {
    FOREMAN_PORT: String(process.env.FOREMAN_PORT ?? 7777), FOREMAN_TASK_ID: t.id, FOREMAN_TOKEN: taskToken(t.id) } } } };
  return ['--mcp-config', JSON.stringify(cfg)];
}

interface Live {
  proc: ChildProcess;
  lastEventAt: number;
  killedFor: null | 'interrupt' | 'stop' | 'shutdown';
  gotResult: boolean;
  isError: boolean;
  subtype: string;
  finalText: string;
  rateLimitedUntil: number | null;
  exited: Promise<void>;
  markExited: () => void;
}
const live = new Map<string, Live>();

// ---------- helpers ----------

const URL_BASE = `http://127.0.0.1:${process.env.FOREMAN_PORT ?? 7777}`;
let notifier: string | null | undefined;
function findNotifier(): string | null {
  if (notifier !== undefined) return notifier;
  try { notifier = execSync('which', ['terminal-notifier'], { encoding: 'utf8' }).trim() || null; } catch { notifier = null; }
  return notifier;
}

/** Native notification; with terminal-notifier, clicking it opens that task in the UI. */
function notify(msg: string, taskId?: string): void {
  if (!NOTIFY) return;
  const tn = findNotifier();
  if (tn) {
    const args = ['-title', 'Foreman', '-message', msg, '-sound', 'default'];
    if (taskId) args.push('-open', `${URL_BASE}/#task/${taskId}`, '-group', `foreman-${taskId}`);
    spawn(tn, args, { stdio: 'ignore' }).on('error', () => {});
    return;
  }
  spawn('osascript', ['-e', 'on run argv', '-e', 'display notification (item 1 of argv) with title "Foreman"', '-e', 'end run', msg], { stdio: 'ignore' }).on('error', () => {});
}

function note(id: string, text: string): void {
  addEvent(id, 'note', { text });
}

function initialPrompt(t: Task): string {
  const how =
    t.deliverable === 'pr'
      ? `When finished: commit your work, push branch \`${t.branch}\`, and open a pull request with \`gh pr create\`. Report the PR URL.`
      : `When finished: commit your work on the current branch (\`${t.branch}\`). Do not push.`;
  return `${t.prompt}\n\n---\n${how}`;
}

const resumePrompt = (why: string): string =>
  `Your session was interrupted (${why}). Inspect the current state of the worktree (git status, running processes, partial output) ` +
  `before doing anything, then continue the task from where you left off. Do not redo work that is already complete.`;

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// Keep the Mac awake (idle + system sleep on AC) only while an agent is running.
let caffeinate: ChildProcess | null = null;
function syncPower(): void {
  if (live.size > 0 && !caffeinate) {
    caffeinate = spawn('caffeinate', ['-i', '-s', '-w', String(process.pid)], { stdio: 'ignore' });
    caffeinate.on('exit', () => { caffeinate = null; });
    caffeinate.on('error', () => { caffeinate = null; });
  } else if (live.size === 0 && caffeinate) {
    caffeinate.kill();
    caffeinate = null;
  }
}

// ---------- turn lifecycle ----------

function startTurn(id: string, prompt: string, resume: boolean): void {
  if (live.has(id)) return;
  const t = getTask(id)!;
  updateTask(id, { status: 'running', note: null, blocked_until: null });

  let markExited!: () => void;
  const exited = new Promise<void>((r) => { markExited = r; });
  const l: Live = {
    proc: null as unknown as ChildProcess,
    lastEventAt: Date.now(), killedFor: null, gotResult: false, isError: false,
    subtype: '', finalText: '', rateLimitedUntil: null, exited, markExited,
  };

  const handle = runTurn(
    { cwd: t.worktree!, sessionId: t.session_id, resume, prompt, maxTurns: MAX_TURNS, appendSystem: `${SYSTEM_APPEND} ${personaPrompt(t)} ${deployPrompt(t)}`, model: t.model, extraArgs: [...mcpArgs(t), '--settings', settingsFor(t)],
      env: { FOREMAN_PORT: String(process.env.FOREMAN_PORT ?? 7777), FOREMAN_HOME: HOME_DIR, FOREMAN_TASK_ID: t.id, FOREMAN_TOKEN: taskToken(t.id) } },
    (ev) => {
      l.lastEventAt = Date.now();
      if (ev.type === 'system' && ev.subtype === 'init' && !getTask(id)!.has_session) updateTask(id, { has_session: 1 });
      if (ev.type === 'result') {
        l.gotResult = true;
        l.isError = !!ev.is_error;
        l.subtype = String(ev.subtype ?? '');
        l.finalText = String(ev.result ?? '');
        updateTask(id, { cost: getTask(id)!.cost + Number(ev.total_cost_usd ?? 0) });
      }
      if (ev.type === 'rate_limit_event') {
        const info = ev.rate_limit_info ?? {};
        if (!String(info.status ?? 'allowed').startsWith('allowed') && info.resetsAt) l.rateLimitedUntil = info.resetsAt * 1000;
      }
      addEvent(id, String(ev.type ?? 'unknown'), ev);
    },
  );
  l.proc = handle.proc;
  live.set(id, l);
  updateTask(id, { pid: handle.proc.pid ?? null });
  syncPower();

  handle.done.then((r) => onExit(id, l, r.code, r.stderr));
}

function onExit(id: string, l: Live, code: number | null, stderr: string): void {
  live.delete(id);
  syncPower();
  l.markExited();
  updateTask(id, { pid: null });

  switch (l.killedFor) {
    case 'interrupt': return; // sendMessage() starts the next turn
    case 'shutdown': return; // stays 'running' so reconcile() resumes it on next start
    case 'stop':
      updateTask(id, { status: 'needs-input', note: 'Stopped by you' });
      return;
  }

  if (l.gotResult && !l.isError) {
    const done = /FOREMAN_STATUS:\s*DONE/.test(l.finalText);
    const pr = l.finalText.match(/https:\/\/github\.com\/[^\s)>\]]+\/pull\/\d+/)?.[0];
    updateTask(id, { status: done ? 'review' : 'needs-input', retries: 0, note: null, ...(pr ? { pr_url: pr } : {}) });
    notify(`${getTask(id)!.title}: ${done ? 'ready for review' : 'needs your input'}`, id);
    return;
  }
  if (l.gotResult && l.subtype === 'error_max_turns') {
    updateTask(id, { status: 'needs-input', note: `Hit the ${MAX_TURNS}-turn cap` });
    notify(`${getTask(id)!.title}: hit the turn cap`, id);
    return;
  }
  if (l.rateLimitedUntil && l.rateLimitedUntil > Date.now()) {
    updateTask(id, { status: 'blocked', blocked_until: l.rateLimitedUntil, note: 'Usage limit reached; resumes automatically' });
    return;
  }
  recover(id, `claude exited with code ${code}${stderr ? `: ${stderr.trim().slice(-200)}` : ''}`);
}

/** Auto-resume after an unexpected interruption, with exponential backoff and a retry cap. */
function recover(id: string, why: string): void {
  const t = getTask(id)!;
  const retries = t.retries + 1;
  if (retries > MAX_RETRIES) {
    updateTask(id, { status: 'needs-input', note: `Auto-resume failed ${MAX_RETRIES} times (${why}). Take a look.` });
    notify(`${t.title}: could not recover`, id);
    return;
  }
  updateTask(id, { status: 'interrupted', retries, note: `Interrupted (${why}); resuming (attempt ${retries}/${MAX_RETRIES})` });
  note(id, `Interrupted: ${why}. Auto-resume ${retries}/${MAX_RETRIES}.`);
  setTimeout(() => {
    const cur = getTask(id);
    if (cur && cur.status === 'interrupted' && !live.has(id)) startTurn(id, resumePrompt(why), !!cur.has_session);
  }, Math.min(2000 * 2 ** (retries - 1), 30_000));
}

// ---------- public API ----------

export function createTask(i: { prompt: string; repo: string; deliverable?: 'branch' | 'pr'; title?: string; personas?: string[]; model?: string; allow_web?: boolean; depends_on?: string[]; schedule_id?: string; project_id?: string | null }): Task {
  const prompt = (i.prompt ?? '').trim();
  if (!prompt) throw new Error('prompt is required');
  const repo = repoRoot((i.repo ?? '').replace(/^~(?=\/|$)/, homedir()));
  const id = randomUUID().slice(0, 8);
  const now = Date.now();
  const title = (i.title?.trim() || prompt.split('\n')[0]).slice(0, 80);
  const personas = [...new Set((i.personas ?? []).map(String))];
  for (const n of personas) if (!getPersona(n)) throw new Error(`unknown persona: ${n}`);
  const model = i.model && /^[a-z0-9][a-z0-9._-]{1,60}$/.test(i.model) ? i.model : null;
  const deps = [...new Set((i.depends_on ?? []).map(String))];
  for (const d of deps) if (!getTask(d)) throw new Error(`unknown dependency task: ${d}`);
  const projectId = i.project_id ? String(i.project_id) : null;
  if (projectId && !getProject(projectId)) throw new Error(`unknown project: ${projectId}`);
  const startStatus = deps.length && !depsSatisfied(deps) ? 'waiting' : 'queued';
  db.prepare(
    `INSERT INTO tasks(id,title,prompt,repo,deliverable,status,session_id,personas,model,allow_web,depends_on,schedule_id,project_id,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(id, title, prompt, repo, i.deliverable === 'pr' ? 'pr' : 'branch', startStatus, randomUUID(), JSON.stringify(personas), model, i.allow_web ? 1 : 0, JSON.stringify(deps), i.schedule_id ?? null, projectId, now, now);
  const t = getTask(id)!;
  bus.emit('task', t);
  tick();
  return t;
}

export function setTaskProject(id: string, projectId: string | null): Task {
  if (projectId && !getProject(projectId)) throw new Error(`unknown project: ${projectId}`);
  return updateTask(id, { project_id: projectId });
}

/** Steer: interrupt the agent if it is mid-turn, then resume its session with your message. */
export async function sendMessage(id: string, text: string, opts: { savePersona?: boolean } = {}): Promise<void> {
  const t = getTask(id);
  if (!t) throw new Error('no such task');
  if (!text.trim()) throw new Error('empty message');
  if (t.status === 'queued') throw new Error('task has not started yet');
  if (watches.has(id)) throw new Error('you are driving this session in a terminal; quit it first, then hand back');
  addEvent(id, 'user_msg', { text });
  if (t.escalation) {
    try {
      const e = JSON.parse(t.escalation) as { persona: string; question: string };
      if (opts.savePersona && getPersona(e.persona)) {
        appendNote(e.persona, `- Q: ${e.question}\n  A (from the user, ${new Date().toISOString().slice(0, 10)}): ${text.trim()}`);
        note(id, `Saved your answer to ${e.persona}'s notes.`);
      }
    } catch { /* malformed escalation: ignore */ }
    updateTask(id, { escalation: null });
  }
  const l = live.get(id);
  if (l) {
    l.killedFor = 'interrupt';
    killTree(l.proc);
    await l.exited;
  }
  updateTask(id, { retries: 0 });
  startTurn(id, text, !!getTask(id)!.has_session);
}

export function stopTask(id: string): void {
  const l = live.get(id);
  if (!l) return;
  l.killedFor = 'stop';
  killTree(l.proc);
}

export function markDone(id: string): void {
  const l = live.get(id);
  if (l) { l.killedFor = 'stop'; killTree(l.proc); }
  updateTask(id, { status: 'done', note: null });
}


// ---------- take over (human drives the session in a terminal) ----------

interface Watch { path: string | null; offset: number; seen: boolean; missing: number; startedAt: number }
const watches = new Map<string, Watch>();

function startWatch(id: string): void {
  const t = getTask(id)!;
  const path = findTranscript(t.session_id);
  watches.set(id, { path, offset: path ? statSync(path).size : 0, seen: false, missing: 0, startedAt: Date.now() });
}

/** Mirror what the human does in the terminal into the task log, so the board stays live. */
function tailTranscript(id: string, w: Watch): void {
  if (!w.path) {
    w.path = findTranscript(getTask(id)!.session_id);
    if (!w.path) return;
  }
  const r = readNewLines(w.path, w.offset);
  w.offset = r.offset;
  for (const line of r.lines) {
    let e: any;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.isSidechain || e.isMeta) continue;
    if (e.type === 'assistant' && Array.isArray(e.message?.content)) {
      addEvent(id, 'assistant', { message: { content: e.message.content } });
    } else if (e.type === 'user') {
      const c = e.message?.content;
      const text = typeof c === 'string' ? c : Array.isArray(c) && !c.some((b: any) => b.type === 'tool_result')
        ? c.filter((b: any) => b.type === 'text').map((b: any) => b.text).join('\n') : '';
      if (text.trim() && !text.startsWith('<')) addEvent(id, 'user_msg', { text });
    }
  }
}

function pollWatches(): void {
  for (const [id, w] of watches) {
    tailTranscript(id, w);
    const alive = interactiveSessionAlive(getTask(id)!.session_id);
    if (alive) { w.seen = true; w.missing = 0; continue; }
    w.missing++;
    const ended = w.seen ? w.missing >= 2 : Date.now() - w.startedAt > 90_000;
    if (!ended) continue;
    tailTranscript(id, w);
    watches.delete(id);
    note(id, 'Terminal session ended.');
    updateTask(id, { status: 'needs-input', note: 'Terminal session ended. Hand back to the agent, move to review, or mark done.' });
    notify(`${getTask(id)!.title}: terminal session ended`, id);
  }
}

export async function takeOver(id: string): Promise<void> {
  const t = getTask(id);
  if (!t) throw new Error('no such task');
  if (!t.worktree || !t.has_session) throw new Error('nothing to take over yet (the agent has not started)');
  if (watches.has(id)) throw new Error('already taken over');
  const l = live.get(id);
  if (l) { l.killedFor = 'interrupt'; killTree(l.proc); await l.exited; }
  updateTask(id, { status: 'human-driven', note: 'You are driving this session in a terminal.', retries: 0 });
  note(id, 'You took over this session in a terminal. The agent is paused.');
  startWatch(id);
  openTerminal(takeoverCommand(t.worktree, t.session_id));
}

async function stopLive(id: string): Promise<void> {
  const l = live.get(id);
  if (l) { l.killedFor = 'stop'; killTree(l.proc); await l.exited; }
}

/** Merge & deploy through Foreman (see deploy.ts): stop the agent, merge, deploy, then remove the worktree. */
export function mergeDeployTask(id: string): void {
  if (watches.has(id)) throw new Error('terminal session still open');
  mergeAndDeploy(id, {
    beforeMerge: (tid) => stopLive(tid),
    afterMerge: (tid) => { const t = getTask(tid)!; if (t.worktree) { removeWorktree(t, 'safe'); updateTask(tid, { worktree: null }); } },
    notify,
  });
}

export async function mergeTask(id: string): Promise<{ into: string }> {
  const t = getTask(id)!;
  if (watches.has(id)) throw new Error('terminal session still open');
  await stopLive(id);
  const r = mergeLocal(t);
  removeWorktree(t, 'safe');
  updateTask(id, { status: 'done', note: `Merged into ${r.into}`, worktree: null });
  note(id, `Merged ${t.branch} into ${r.into}.`);
  return r;
}

export async function prTask(id: string): Promise<string> {
  const t = getTask(id)!;
  if (t.pr_url) return t.pr_url;
  const url = createPR(t);
  updateTask(id, { pr_url: url });
  note(id, `Opened PR: ${url}`);
  return url;
}

export async function discardTask(id: string): Promise<void> {
  const t = getTask(id)!;
  watches.delete(id);
  await stopLive(id);
  removeWorktree(t, 'force');
  updateTask(id, { status: 'done', note: 'Discarded (worktree and branch removed)', worktree: null });
  note(id, 'Discarded: worktree and branch removed.');
}

/** Statuses with no agent process and nothing scheduled to run: safe to delete. */
export const DELETABLE = new Set(['done', 'failed', 'review', 'needs-input']);

/**
 * Deletes tasks and their activity logs, and removes their worktrees. Git branches are kept, so committed work survives.
 * Returns the ids actually deleted (tasks that are running, waiting or driven in a terminal are skipped).
 */
export function deleteTasks(ids: string[]): string[] {
  const gone: string[] = [];
  for (const id of new Set(ids)) {
    const t = getTask(id);
    if (!t || !DELETABLE.has(t.status) || live.has(id) || watches.has(id)) continue;
    // a task still waiting on this one would otherwise lose its base branch silently
    if (listTasks().some((x) => x.status === 'waiting' && depsOf(x).includes(id))) continue;
    if (t.worktree) removeWorktree(t, 'no');
    db.prepare('DELETE FROM events WHERE task_id = ?').run(id);
    db.prepare('DELETE FROM tasks WHERE id = ?').run(id);
    try { rmSync(join(HOME_DIR, 'policies', `${id}.json`), { force: true }); } catch { /* best effort */ }
    bus.emit('task_deleted', id);
    gone.push(id);
  }
  return gone;
}

/** Remove worktrees of long-finished tasks. The branch is kept, so work is never lost. */
export function gcWorktrees(): void {
  const cutoff = Date.now() - loadPolicy().worktreeTtlDays * 86_400_000;
  for (const t of listTasks()) {
    if (t.status === 'done' && t.worktree && t.updated_at < cutoff && !live.has(t.id) && !watches.has(t.id)) {
      removeWorktree(t, 'no');
      updateTask(t.id, { worktree: null });
      note(t.id, `Worktree removed after ${loadPolicy().worktreeTtlDays} days; branch ${t.branch} kept.`);
    }
  }
}

export function markReview(id: string): void {
  if (watches.has(id)) throw new Error('terminal session still open');
  updateTask(id, { status: 'review', note: null });
}

// ---------- personas (called by the MCP bridge on behalf of a task agent) ----------

export async function personaAsk(taskId: string, name: string, question: string): Promise<string> {
  const t = getTask(taskId)!;
  const allowed = taskPersonas(t);
  const p = getPersona(name);
  if (!p || !allowed.includes(name)) {
    return `Persona "${name}" is not available for this task. Available: ${allowed.join(', ') || 'none'}. Ask the user instead, or propose a new persona with create_persona.`;
  }
  if (p.status !== 'active') return `Persona "${name}" is waiting for the user's approval and cannot answer yet. Ask the user instead.`;
  if (t.persona_asks >= MAX_PERSONA_ASKS) return `This task has used its ${MAX_PERSONA_ASKS} persona questions. Ask the user instead.`;
  updateTask(taskId, { persona_asks: t.persona_asks + 1 });
  note(taskId, `Asking persona ${name}: ${question.slice(0, 160)}`);
  const r = await askPersona(name, question, `Asked by an agent working on "${t.title}" (task ${t.id}).`);
  addEvent(taskId, 'persona_qa', { persona: name, question, answer: r.answer, unknown: r.unknown, cost: r.cost });
  updateTask(taskId, { cost: getTask(taskId)!.cost + r.cost });
  if (!r.unknown) return r.answer;
  const missing = r.answer.replace(/^\s*UNKNOWN:\s*/i, '').trim();
  updateTask(taskId, { escalation: JSON.stringify({ persona: name, question, missing }) });
  notify(`${t.title}: persona ${name} could not answer`, taskId);
  return `The persona "${name}" could not answer (missing: ${missing}). Foreman escalated the question to the user. Do not guess. ` +
    `End your turn now: state what you are blocked on and restate the question, and finish with FOREMAN_STATUS: QUESTION.`;
}

export function personaList(taskId: string): string {
  const t = getTask(taskId)!;
  const rows = taskPersonas(t).map((n) => getPersona(n)).filter((p) => !!p)
    .map((p) => `- ${p!.name} [${p!.status}]: ${p!.description}`);
  return rows.length ? rows.join('\n') : 'No personas are attached to this task.';
}

export function personaCreate(taskId: string, i: { name: string; description: string; sources: string[] }): string {
  const t = getTask(taskId)!;
  const roots = [...knowledgeRoots(), t.repo, ...(t.worktree ? [t.worktree] : [])].map((r) => { try { return realpathSync(r); } catch { return r; } });
  const p = createPersona({ name: i.name, description: i.description, sources: Array.isArray(i.sources) ? i.sources.map(String) : [], status: 'pending', createdBy: taskId, restrictTo: roots });
  updateTask(taskId, { personas: JSON.stringify([...new Set([...taskPersonas(t), p.name])]) });
  note(taskId, `Proposed new persona "${p.name}" (pending your approval).`);
  notify(`Persona "${p.name}" needs your approval`, taskId);
  return `Persona "${p.name}" was created in a pending state. The user must approve it before it can answer, so for now ask the user directly.`;
}

// ---------- scheduler and restart ----------

const depsOf = (t: Task): string[] => { try { return JSON.parse(t.depends_on) as string[]; } catch { return []; } };
function depsSatisfied(ids: string[]): boolean {
  return ids.every((d) => { const x = getTask(d); return !x || x.status === 'review' || x.status === 'done'; });
}

/** B builds on top of A's branch when A is in the same repo, so dependent work stacks. */
function baseRefFor(t: Task): string {
  for (const d of depsOf(t)) {
    const x = getTask(d);
    if (x && x.repo === t.repo && x.branch) return x.branch;
  }
  return 'HEAD';
}

function begin(t: Task): void {
  try {
    const base = baseRefFor(t);
    if (base !== 'HEAD') addEvent(t.id, 'note', { text: `Starting from the branch of the task it depends on (${base}).` });
    const wt = createWorktree(t.repo, t.id, base);
    const u = updateTask(t.id, { worktree: wt.path, branch: wt.branch, base_sha: wt.base });
    startTurn(t.id, initialPrompt(u), false);
  } catch (e) {
    updateTask(t.id, { status: 'failed', note: `Could not create worktree: ${(e as Error).message}` });
  }
}

export function runSchedule(id: string): Task {
  const sc = getSchedule(id);
  if (!sc) throw new Error('no such schedule');
  markRun(id);
  return createTask({ prompt: sc.prompt, repo: sc.repo, deliverable: sc.deliverable, title: `↻ ${sc.title}`, personas: JSON.parse(sc.personas), allow_web: !!sc.allow_web, schedule_id: id });
}

function fireSchedules(): void {
  const now = new Date();
  for (const sc of listSchedules()) {
    if (!isDue(sc, now)) continue;
    // don't pile up runs: skip while the previous run is still in flight
    const busy = listTasks().some((t) => t.schedule_id === sc.id && ['waiting', 'queued', 'running', 'interrupted', 'blocked', 'human-driven'].includes(t.status));
    if (busy) continue;
    try { runSchedule(sc.id); } catch (e) { console.error(`schedule ${sc.id} failed:`, (e as Error).message); markRun(sc.id); }
  }
}

function tick(): void {
  const now = Date.now();
  for (const t of listTasks()) {
    if (t.status !== 'waiting') continue;
    const deps = depsOf(t);
    const failed = deps.map((d) => getTask(d)).find((x) => x && x.status === 'failed');
    if (failed) updateTask(t.id, { status: 'needs-input', note: `Dependency "${failed.title}" failed. Hand back to start anyway, or discard.` });
    else if (depsSatisfied(deps)) updateTask(t.id, { status: 'queued' });
  }
  for (const t of listTasks()) {
    if (live.size >= MAX_CONCURRENT) break;
    if (t.status === 'queued') begin(t);
    else if (t.status === 'blocked' && t.blocked_until && t.blocked_until <= now && !live.has(t.id)) {
      startTurn(t.id, resumePrompt('the usage limit was reached and has now reset'), !!t.has_session);
    }
  }
}

/** After a daemon restart: resume everything that was mid-flight. */
/** True if the task's worktree belongs to this Foreman home (a copied database must never touch another instance's agents). */
function ownsWorktree(t: Task): boolean {
  if (!t.worktree) return true;
  const mine = join(HOME_DIR, 'worktrees');
  try { return realpathSync(t.worktree).startsWith(realpathSync(mine) + '/'); } catch { return t.worktree.startsWith(mine + '/'); }
}

function reconcile(): void {
  for (const t of listTasks()) {
    if (t.status !== 'running' && t.status !== 'interrupted') continue;
    if (!ownsWorktree(t)) { console.error(`Skipping task ${t.id}: its worktree ${t.worktree} belongs to another Foreman home.`); continue; }
    // A crashed daemon can leave an orphaned claude behind; two writers on one session would corrupt it.
    if (t.pid && pidAlive(t.pid)) {
      try {
        const cmd = execFileSync('ps', ['-p', String(t.pid), '-o', 'command='], { encoding: 'utf8' });
        if (cmd.includes(t.session_id)) process.kill(-t.pid, 'SIGTERM');
      } catch { /* gone */ }
    }
    updateTask(t.id, { pid: null });
    note(t.id, 'Foreman restarted; resuming this task.');
    if (t.has_session) startTurn(t.id, resumePrompt('Foreman restarted'), true);
    else startTurn(t.id, initialPrompt(t), false);
  }
}

export function start(): void {
  reconcile();
  refreshDue();
  setInterval(refreshDue, 3600_000);
  gcWorktrees();
  setInterval(gcWorktrees, 3600_000);
  for (const t of listTasks()) if (t.status === 'human-driven') startWatch(t.id);
  setInterval(pollWatches, 3000);
  setInterval(tick, 2000);
  setInterval(fireSchedules, 30_000);
  fireSchedules();
}

export function shutdown(): void {
  for (const l of live.values()) {
    l.killedFor = 'shutdown';
    killTree(l.proc);
  }
  caffeinate?.kill();
}
