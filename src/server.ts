import http from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { addEvent, bus, createProject, updateProject, getEvents, getTask, listProjects, listTasks, type EventRow, type Task } from './db.ts';
import { followUpFor, listRepos, planTask } from './intake.ts';
import { deployProject } from './deploy.ts';
import { createTask, mergeDeployTask, deleteTasks, setTaskProject, discardTask, markDone, markReview, mergeTask, prTask, runSchedule, sendMessage, stopTask, takeOver } from './manager.ts';
import { diffInfo } from './git.ts';
import { createSchedule, deleteSchedule, getSchedule, listSchedules, setScheduleEnabled } from './schedule.ts';
import { repoRoot } from './worktree.ts';
import { approvePersona, askPersona, createPersona, deletePersona, getPersona, listPersonas, readNotes, refreshPersona, verifyToken, writeNotes } from './personas.ts';
import { personaAsk, personaCreate, personaList } from './manager.ts';

export const PORT = Number(process.env.FOREMAN_PORT ?? 7777);
// Host/Origin allowlist: stops DNS-rebinding and drive-by POSTs from web pages in your browser,
// which matters because this server can launch autonomous agents.
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const UI = join(import.meta.dirname, '..', 'ui', 'index.html');

function json(res: http.ServerResponse, code: number, body: unknown): void {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readBody(req: http.IncomingMessage): Promise<any> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 1_000_000) throw new Error('body too large');
    chunks.push(c as Buffer);
  }
  const s = Buffer.concat(chunks).toString('utf8');
  return s ? JSON.parse(s) : {};
}

const server = http.createServer(async (req, res) => {
  try {
    if (!ALLOWED_HOSTS.has(req.headers.host ?? '')) return json(res, 403, { error: 'bad host' });
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;

    if (req.method !== 'GET') {
      const origin = req.headers.origin;
      if (origin && !ALLOWED_HOSTS.has(new URL(origin).host)) return json(res, 403, { error: 'bad origin' });
      if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) return json(res, 415, { error: 'json only' });
    }

    if (req.method === 'GET' && path === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return void res.end(readFileSync(UI));
    }

    // ---- internal: called by the per-task MCP bridge; needs the task's HMAC token ----
    if (req.method === 'POST' && path.startsWith('/api/internal/')) {
      const tid = String(req.headers['x-foreman-task'] ?? '');
      if (!/^[0-9a-f]{8}$/.test(tid) || !getTask(tid) || !verifyToken(tid, String(req.headers['x-foreman-token'] ?? ''))) return json(res, 401, { error: 'unauthorized' });
      const b = await readBody(req);
      if (path === '/api/internal/ask_persona') return json(res, 200, { text: await personaAsk(tid, String(b.persona ?? ''), String(b.question ?? '')) });
      if (path === '/api/internal/policy_block') { addEvent(tid, 'policy_block', { tool: String(b.tool ?? ''), reason: String(b.reason ?? ''), detail: String(b.detail ?? '') }); return json(res, 200, { text: 'ok' }); }
      if (path === '/api/internal/list_personas') return json(res, 200, { text: personaList(tid) });
      if (path === '/api/internal/create_persona') return json(res, 200, { text: personaCreate(tid, b) });
      return json(res, 404, { error: 'unknown internal call' });
    }

    // ---- schedules (UI) ----
    if (path === '/api/schedules' && req.method === 'GET') return json(res, 200, listSchedules());
    if (path === '/api/schedules' && req.method === 'POST') {
      const b = await readBody(req);
      const personas = Array.isArray(b.personas) ? b.personas.map(String) : [];
      for (const n of personas) if (!getPersona(n)) throw new Error(`unknown persona: ${n}`);
      return json(res, 201, createSchedule({ title: b.title, prompt: b.prompt, repo: repoRoot(String(b.repo ?? '').replace(/^~(?=\/|$)/, process.env.HOME ?? '')), deliverable: b.deliverable, cadence: String(b.cadence ?? ''), at: b.at, personas: JSON.stringify(personas), allow_web: b.allow_web ? 1 : 0 }));
    }
    const sm = path.match(/^\/api\/schedules\/([0-9a-f]{8})\/(toggle|delete|run)$/);
    if (sm && req.method === 'POST') {
      const sc = getSchedule(sm[1]);
      if (!sc) return json(res, 404, { error: 'no such schedule' });
      if (sm[2] === 'toggle') { setScheduleEnabled(sc.id, !sc.enabled); return json(res, 200, { ok: true }); }
      if (sm[2] === 'delete') { deleteSchedule(sc.id); return json(res, 200, { ok: true }); }
      return json(res, 201, runSchedule(sc.id));
    }

    // ---- personas (UI) ----
    if (path === '/api/personas' && req.method === 'GET') return json(res, 200, listPersonas());
    if (path === '/api/personas' && req.method === 'POST') {
      const b = await readBody(req);
      return json(res, 201, createPersona({ name: b.name, description: b.description, sources: Array.isArray(b.sources) ? b.sources : [], model: b.model, instructions: b.instructions, refreshCmd: b.refresh_cmd || null }));
    }
    const pm = path.match(/^\/api\/personas\/([a-z][a-z0-9-]{1,40})(?:\/(notes|approve|ask|delete|refresh))?$/);
    if (pm) {
      const [, pname, pact] = pm;
      const persona = getPersona(pname);
      if (!persona) return json(res, 404, { error: 'no such persona' });
      if (req.method === 'GET' && !pact) return json(res, 200, { ...persona, notes: readNotes(pname) });
      if (req.method === 'POST' && pact === 'notes') { writeNotes(pname, String((await readBody(req)).text ?? '')); return json(res, 200, { ok: true }); }
      if (req.method === 'POST' && pact === 'approve') { approvePersona(pname); return json(res, 200, { ok: true }); }
      if (req.method === 'POST' && pact === 'delete') { deletePersona(pname); return json(res, 200, { ok: true }); }
      if (req.method === 'POST' && pact === 'refresh') return json(res, 200, { output: await refreshPersona(pname) });
      if (req.method === 'POST' && pact === 'ask') {
        if (persona.status !== 'active') return json(res, 409, { error: 'persona is pending approval' });
        return json(res, 200, await askPersona(pname, String((await readBody(req)).question ?? ''), 'Asked directly by the user in the Foreman UI.'));
      }
    }

    if (path === '/favicon.ico') { res.writeHead(204); return void res.end(); }

    if (req.method === 'GET' && path === '/api/repos') return json(res, 200, listRepos());

    if (req.method === 'POST' && path === '/api/intake') {
      const b = await readBody(req);
      const followUp = b.from_task ? followUpFor(String(b.from_task)) : undefined;
      const revise = b.feedback ? {
        current: { tasks: Array.isArray(b.current?.tasks) ? b.current.tasks : [], questions: Array.isArray(b.current?.questions) ? b.current.questions : [] },
        history: (Array.isArray(b.history) ? b.history : []).map((t: any) => ({ feedback: String(t?.feedback ?? ''), note: t?.note ? String(t.note) : undefined })),
        feedback: String(b.feedback),
      } : undefined;
      return json(res, 200, await planTask(String(b.prompt ?? ''), { repoHint: b.repo ? String(b.repo) : undefined, revise, followUp, personas: listPersonas().filter((p) => p.status === 'active').map((p) => ({ name: p.name, description: p.description })) }));
    }

    if (req.method === 'GET' && path === '/api/tasks') return json(res, 200, listTasks());

    if (req.method === 'POST' && path === '/api/tasks') {
      const b = await readBody(req);
      return json(res, 201, createTask({ prompt: b.prompt, repo: b.repo, deliverable: b.deliverable, title: b.title, personas: Array.isArray(b.personas) ? b.personas : [], model: b.model, allow_web: !!b.allow_web, depends_on: Array.isArray(b.depends_on) ? b.depends_on : [], project_id: b.project_id ? String(b.project_id) : null }));
    }

    if (req.method === 'POST' && path === '/api/tasks/delete') {
      const ids = (await readBody(req)).ids;
      if (!Array.isArray(ids) || !ids.length || ids.length > 1000) return json(res, 400, { error: 'ids must be a non-empty list' });
      return json(res, 200, { deleted: deleteTasks(ids.map(String)) });
    }

    if (req.method === 'GET' && path === '/api/projects') return json(res, 200, listProjects());
    if (req.method === 'POST' && path === '/api/projects') return json(res, 201, createProject(String((await readBody(req)).name ?? '')));
    const projM = path.match(/^\/api\/projects\/([0-9a-f]{8})(?:\/(deploy))?$/);
    if (projM && req.method === 'POST') {
      const b = await readBody(req);
      if (projM[2] === 'deploy') return json(res, 200, await deployProject(projM[1]));
      if (b.deploy_repo && !listRepos().includes(String(b.deploy_repo))) return json(res, 400, { error: 'unknown repo' });
      return json(res, 200, updateProject(projM[1], { name: b.name, deploy_repo: b.deploy_repo, deploy_cmd: b.deploy_cmd }));
    }

    if (req.method === 'GET' && path === '/api/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      res.write(': connected\n\n');
      const onTask = (t: Task) => res.write(`data: ${JSON.stringify({ kind: 'task', task: t })}\n\n`);
      const onEvent = (e: EventRow) => res.write(`data: ${JSON.stringify({ kind: 'event', event: e })}\n\n`);
      const onDeleted = (id: string) => res.write(`data: ${JSON.stringify({ kind: 'deleted', id })}\n\n`);
      const ping = setInterval(() => res.write(': ping\n\n'), 15000);
      bus.on('task', onTask);
      bus.on('event', onEvent);
      bus.on('task_deleted', onDeleted);
      req.on('close', () => { clearInterval(ping); bus.off('task', onTask); bus.off('event', onEvent); bus.off('task_deleted', onDeleted); });
      return;
    }

    const m = path.match(/^\/api\/tasks\/([0-9a-f]{8})(?:\/(events|message|stop|done|takeover|review|diff|merge|pr|discard|project|deploy))?$/);
    if (m) {
      const [, id, action] = m;
      if (!getTask(id)) return json(res, 404, { error: 'no such task' });
      if (req.method === 'GET' && action === 'events') return json(res, 200, getEvents(id, Number(url.searchParams.get('after') ?? 0)));
      if (req.method === 'GET' && !action) return json(res, 200, getTask(id));
      if (req.method === 'POST' && action === 'message') {
        const b = await readBody(req);
        await sendMessage(id, String(b.text ?? ''), { savePersona: !!b.savePersona });
        return json(res, 200, { ok: true });
      }
      if (req.method === 'POST' && action === 'deploy') { mergeDeployTask(id); return json(res, 202, { queued: true }); }
      if (req.method === 'POST' && action === 'project') {
        const b = await readBody(req);
        return json(res, 200, setTaskProject(id, b.project_id ? String(b.project_id) : null));
      }
      if (req.method === 'POST' && action === 'stop') { stopTask(id); return json(res, 200, { ok: true }); }
      if (req.method === 'POST' && action === 'done') { markDone(id); return json(res, 200, { ok: true }); }
      if (req.method === 'GET' && action === 'diff') return json(res, 200, diffInfo(getTask(id)!));
      if (req.method === 'POST' && action === 'merge') return json(res, 200, await mergeTask(id));
      if (req.method === 'POST' && action === 'pr') return json(res, 200, { url: await prTask(id) });
      if (req.method === 'POST' && action === 'discard') { await discardTask(id); return json(res, 200, { ok: true }); }
      if (req.method === 'POST' && action === 'takeover') { await takeOver(id); return json(res, 200, { ok: true }); }
      if (req.method === 'POST' && action === 'review') { markReview(id); return json(res, 200, { ok: true }); }
    }

    json(res, 404, { error: 'not found' });
  } catch (e) {
    json(res, 400, { error: (e as Error).message });
  }
});

/** Binds the port, then calls onReady. Exits if another Foreman (or anything else) already has the port. */
export function listen(onReady: () => void): void {
  server.once('error', (e: NodeJS.ErrnoException) => {
    if (e.code === 'EADDRINUSE') {
      console.error(`Port ${PORT} is already in use: Foreman is probably running already (another terminal, or the old launchd service).`);
      console.error(`Stop that one first, or run a second copy with FOREMAN_PORT=<port> and FOREMAN_HOME=<dir>. Check with: lsof -i :${PORT}`);
    } else console.error(`Could not start the server: ${e.message}`);
    process.exit(1);
  });
  server.listen(PORT, '127.0.0.1', () => {
    console.log(`Foreman running at http://127.0.0.1:${PORT}  (Ctrl+C to stop; agents pause and resume on the next start)`);
    onReady();
  });
}
