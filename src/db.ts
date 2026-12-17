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
ensureColumn('tasks', 'budget_usd', 'REAL');
ensureColumn('tasks', 'depends_on', "TEXT NOT NULL DEFAULT '[]'");
ensureColumn('tasks', 'schedule_id', 'TEXT');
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
