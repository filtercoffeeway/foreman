import http from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { bus, getEvents, getTask, listTasks, type EventRow, type Task } from './db.ts';
import { listRepos, planTask } from './intake.ts';
import { createTask, discardTask, markDone, markReview, mergeTask, prTask, sendMessage, stopTask, takeOver } from './manager.ts';
import { diffInfo } from './git.ts';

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

    if (path === '/favicon.ico') { res.writeHead(204); return void res.end(); }

    if (req.method === 'GET' && path === '/api/repos') return json(res, 200, listRepos());

    if (req.method === 'POST' && path === '/api/intake') {
      const b = await readBody(req);
      return json(res, 200, await planTask(String(b.prompt ?? ''), { repoHint: b.repo ? String(b.repo) : undefined }));
    }

    if (req.method === 'GET' && path === '/api/tasks') return json(res, 200, listTasks());

    if (req.method === 'POST' && path === '/api/tasks') {
      const b = await readBody(req);
      return json(res, 201, createTask({ prompt: b.prompt, repo: b.repo, deliverable: b.deliverable, title: b.title }));
    }

    if (req.method === 'GET' && path === '/api/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      res.write(': connected\n\n');
      const onTask = (t: Task) => res.write(`data: ${JSON.stringify({ kind: 'task', task: t })}\n\n`);
      const onEvent = (e: EventRow) => res.write(`data: ${JSON.stringify({ kind: 'event', event: e })}\n\n`);
      const ping = setInterval(() => res.write(': ping\n\n'), 15000);
      bus.on('task', onTask);
      bus.on('event', onEvent);
      req.on('close', () => { clearInterval(ping); bus.off('task', onTask); bus.off('event', onEvent); });
      return;
    }

    const m = path.match(/^\/api\/tasks\/([0-9a-f]{8})(?:\/(events|message|stop|done|takeover|review|diff|merge|pr|discard))?$/);
    if (m) {
      const [, id, action] = m;
      if (!getTask(id)) return json(res, 404, { error: 'no such task' });
      if (req.method === 'GET' && action === 'events') return json(res, 200, getEvents(id, Number(url.searchParams.get('after') ?? 0)));
      if (req.method === 'GET' && !action) return json(res, 200, getTask(id));
      if (req.method === 'POST' && action === 'message') {
        const b = await readBody(req);
        await sendMessage(id, String(b.text ?? ''));
        return json(res, 200, { ok: true });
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

export function listen(): void {
  server.listen(PORT, '127.0.0.1', () => console.log(`foreman listening on http://127.0.0.1:${PORT}`));
}
