import { DatabaseSync } from 'node:sqlite';
import { EventEmitter } from 'node:events';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const HOME = process.env.FOREMAN_HOME ?? join(homedir(), '.foreman');
mkdirSync(join(HOME, 'worktrees'), { recursive: true });
mkdirSync(join(HOME, 'logs'), { recursive: true });

export type Status =
  | 'queued' | 'running' | 'needs-input' | 'review' | 'done'
  | 'interrupted' | 'blocked' | 'failed' | 'human-driven' | 'waiting';

export interface Task {
  id: string;
  title: string;
  prompt: string;
  repo: string;
  deliverable: 'branch' | 'pr';
  status: Status;
  session_id: string;
  has_session: number; // 1 once claude has created the session (so --resume is valid)
  worktree: string | null;
  branch: string | null;
  base_sha: string | null;
  pr_url: string | null;
  model: string | null;
  personas: string; // JSON array of persona names attached to this task
  escalation: string | null; // JSON {persona, question, missing} when a persona could not answer
  persona_asks: number;
  pid: number | null;
  retries: number;
  blocked_until: number | null;
  note: string | null;
  cost: number;
  project_id: string | null;
  created_at: number;
  updated_at: number;
}

export interface EventRow {
  id: number;
  task_id: string;
  ts: number;
  type: string;
  data: string; // JSON
}

/** 'task' -> Task, 'event' -> EventRow */
export const bus = new EventEmitter();
bus.setMaxListeners(100);

export const db = new DatabaseSync(join(HOME, 'foreman.db'));
db.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  repo TEXT NOT NULL,
  deliverable TEXT NOT NULL DEFAULT 'branch',
  status TEXT NOT NULL DEFAULT 'queued',
  session_id TEXT NOT NULL,
  has_session INTEGER NOT NULL DEFAULT 0,
  worktree TEXT,
  branch TEXT,
  pid INTEGER,
  retries INTEGER NOT NULL DEFAULT 0,
  blocked_until INTEGER,
  note TEXT,
  cost REAL NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  ts INTEGER NOT NULL,
  type TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_task ON events(task_id, id);
`);

/** Tiny forward-only migrations: add a column if the table predates it. */
export function ensureColumn(table: string, column: string, ddl: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as unknown as { name: string }[];
  if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
}
ensureColumn('tasks', 'base_sha', 'TEXT');
ensureColumn('tasks', 'pr_url', 'TEXT');
ensureColumn('tasks', 'model', 'TEXT');
ensureColumn('tasks', 'personas', "TEXT NOT NULL DEFAULT '[]'");
ensureColumn('tasks', 'escalation', 'TEXT');
ensureColumn('tasks', 'persona_asks', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('tasks', 'allow_web', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('tasks', 'depends_on', "TEXT NOT NULL DEFAULT '[]'");
ensureColumn('tasks', 'schedule_id', 'TEXT');
ensureColumn('tasks', 'project_id', 'TEXT');
db.exec(`
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  created_at INTEGER NOT NULL
);`);
ensureColumn('projects', 'deploy_repo', 'TEXT');
ensureColumn('projects', 'deploy_cmd', 'TEXT');
db.exec(`
CREATE TABLE IF NOT EXISTS personas (
  name TEXT PRIMARY KEY,
  description TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT 'opus',
  sources TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active',
  session_id TEXT NOT NULL,
  has_session INTEGER NOT NULL DEFAULT 0,
  asked INTEGER NOT NULL DEFAULT 0,
  created_by TEXT,
  refresh_cmd TEXT,
  refreshed_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);`);

export interface Project { id: string; name: string; created_at: number; deploy_repo: string | null; deploy_cmd: string | null }

export function listProjects(): Project[] {
  return db.prepare('SELECT * FROM projects ORDER BY name COLLATE NOCASE').all() as unknown as Project[];
}

export function getProject(id: string): Project | undefined {
  return db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as unknown as Project | undefined;
}

/** Creates a project, or returns the existing one with the same name (case-insensitive). */
export function createProject(rawName: string): Project {
  const name = String(rawName ?? '').trim().replace(/\s+/g, ' ');
  if (!name) throw new Error('project name is required');
  if (name.length > 60) throw new Error('project name is too long (60 characters max)');
  const existing = db.prepare('SELECT * FROM projects WHERE name = ?').get(name) as unknown as Project | undefined;
  if (existing) return existing;
  const p: Project = { id: crypto.randomUUID().slice(0, 8), name, created_at: Date.now() };
  db.prepare('INSERT INTO projects(id, name, created_at) VALUES (?,?,?)').run(p.id, p.name, p.created_at);
  return p;
}

/** Rename a project or set how it deploys. deploy_repo must be a git repo path; an empty deploy_cmd turns deploys off. */
export function updateProject(id: string, patch: { name?: string; deploy_repo?: string | null; deploy_cmd?: string | null }): Project {
  const p = getProject(id);
  if (!p) throw new Error('no such project');
  const name = patch.name === undefined ? p.name : String(patch.name).trim().replace(/\s+/g, ' ');
  if (!name) throw new Error('project name is required');
  if (name.length > 60) throw new Error('project name is too long (60 characters max)');
  const clash = db.prepare('SELECT id FROM projects WHERE name = ? AND id != ?').get(name, id);
  if (clash) throw new Error(`another project is already called ${name}`);
  const repo = patch.deploy_repo === undefined ? p.deploy_repo : (patch.deploy_repo ? String(patch.deploy_repo) : null);
  const cmd = patch.deploy_cmd === undefined ? p.deploy_cmd : (String(patch.deploy_cmd ?? '').trim() || null);
  if (cmd && !repo) throw new Error('pick the repo to deploy from');
  if (cmd && cmd.length > 2000) throw new Error('deploy command is too long');
  db.prepare('UPDATE projects SET name = ?, deploy_repo = ?, deploy_cmd = ? WHERE id = ?').run(name, repo, cmd, id);
  return getProject(id)!;
}

export function getTask(id: string): Task | undefined {
  return db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as unknown as Task | undefined;
}

export function listTasks(): Task[] {
  return db.prepare('SELECT * FROM tasks ORDER BY created_at ASC').all() as unknown as Task[];
}

/** Column names come from our own code, never from request input. */
export function updateTask(id: string, patch: Partial<Task>): Task {
  const keys = Object.keys(patch);
  const sets = keys.map((k) => `${k} = ?`).concat('updated_at = ?');
  const vals = keys.map((k) => (patch as Record<string, unknown>)[k] ?? null);
  db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ?`).run(...(vals as never[]), Date.now(), id);
  const t = getTask(id)!;
  bus.emit('task', t);
  return t;
}

export function addEvent(taskId: string, type: string, data: unknown): EventRow {
  let s = JSON.stringify(data);
  if (s.length > 30000) s = JSON.stringify({ truncated: true, bytes: s.length, type });
  const ts = Date.now();
  const r = db.prepare('INSERT INTO events(task_id, ts, type, data) VALUES (?,?,?,?)').run(taskId, ts, type, s);
  const ev: EventRow = { id: Number(r.lastInsertRowid), task_id: taskId, ts, type, data: s };
  bus.emit('event', ev);
  return ev;
}

export function getEvents(taskId: string, after = 0): EventRow[] {
  return db
    .prepare('SELECT * FROM events WHERE task_id = ? AND id > ? ORDER BY id ASC')
    .all(taskId, after) as unknown as EventRow[];
}
