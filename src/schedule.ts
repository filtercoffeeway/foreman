import { randomUUID } from 'node:crypto';
import { db } from './db.ts';

export interface Schedule {
  id: string;
  title: string;
  prompt: string;
  repo: string;
  deliverable: 'branch' | 'pr';
  personas: string; // JSON array
  allow_web: number;
  cadence: string; // hourly | daily | weekdays | weekly:<0-6, 0=Sunday>
  at: string; // HH:MM local time (ignored for hourly)
  enabled: number;
  last_run: number | null;
  created_at: number;
}

db.exec(`
CREATE TABLE IF NOT EXISTS schedules (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, prompt TEXT NOT NULL, repo TEXT NOT NULL,
  deliverable TEXT NOT NULL DEFAULT 'branch', personas TEXT NOT NULL DEFAULT '[]', allow_web INTEGER NOT NULL DEFAULT 0,
  cadence TEXT NOT NULL, at TEXT NOT NULL DEFAULT '09:00', enabled INTEGER NOT NULL DEFAULT 1,
  last_run INTEGER, created_at INTEGER NOT NULL
);`);

export const CADENCE_RE = /^(hourly|daily|weekdays|weekly:[0-6])$/;

/** The most recent moment this schedule was due, at or before `now` (local time). */
export function lastDue(cadence: string, at: string, now: Date): Date {
  const [hh, mm] = /^\d{1,2}:\d{2}$/.test(at) ? at.split(':').map(Number) : [9, 0];
  if (cadence === 'hourly') { const d = new Date(now); d.setMinutes(0, 0, 0); return d; }
  const d = new Date(now);
  d.setHours(hh, mm, 0, 0);
  if (d > now) d.setDate(d.getDate() - 1);
  const ok = (x: Date): boolean => {
    if (cadence === 'daily') return true;
    if (cadence === 'weekdays') return x.getDay() >= 1 && x.getDay() <= 5;
    if (cadence.startsWith('weekly:')) return x.getDay() === Number(cadence.split(':')[1]);
    return true;
  };
  for (let i = 0; i < 8 && !ok(d); i++) d.setDate(d.getDate() - 1);
  return d;
}

/** Due if its latest due time is newer than the last run (catches up once after the Mac was off or asleep). */
export function isDue(s: Pick<Schedule, 'cadence' | 'at' | 'last_run' | 'enabled' | 'created_at'>, now: Date): boolean {
  if (!s.enabled) return false;
  const ld = lastDue(s.cadence, s.at, now).getTime();
  return ld > (s.last_run ?? s.created_at);
}

export function listSchedules(): Schedule[] {
  return db.prepare('SELECT * FROM schedules ORDER BY created_at').all() as unknown as Schedule[];
}
export function getSchedule(id: string): Schedule | undefined {
  return db.prepare('SELECT * FROM schedules WHERE id = ?').get(id) as unknown as Schedule | undefined;
}
export function createSchedule(i: Pick<Schedule, 'title' | 'prompt' | 'repo' | 'cadence'> & Partial<Schedule>): Schedule {
  if (!CADENCE_RE.test(i.cadence)) throw new Error('cadence must be hourly, daily, weekdays or weekly:<0-6>');
  if (i.at && !/^([01]?\d|2[0-3]):[0-5]\d$/.test(i.at)) throw new Error('time must be HH:MM');
  if (!i.prompt?.trim()) throw new Error('prompt is required');
  const id = randomUUID().slice(0, 8);
  const now = Date.now();
  db.prepare(`INSERT INTO schedules(id,title,prompt,repo,deliverable,personas,allow_web,cadence,at,enabled,last_run,created_at) VALUES (?,?,?,?,?,?,?,?,?,1,NULL,?)`)
    .run(id, (i.title?.trim() || i.prompt.split('\n')[0]).slice(0, 70), i.prompt.trim(), i.repo, i.deliverable === 'pr' ? 'pr' : 'branch', i.personas ?? '[]', i.allow_web ? 1 : 0, i.cadence, i.at || '09:00', now);
  return getSchedule(id)!;
}
export function setScheduleEnabled(id: string, on: boolean): void { db.prepare('UPDATE schedules SET enabled = ? WHERE id = ?').run(on ? 1 : 0, id); }
export function deleteSchedule(id: string): void { db.prepare('DELETE FROM schedules WHERE id = ?').run(id); }
export function markRun(id: string, at = Date.now()): void { db.prepare('UPDATE schedules SET last_run = ? WHERE id = ?').run(at, id); }
