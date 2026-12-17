// Minimal MCP server (stdio, newline-delimited JSON-RPC) that gives a task agent access to Foreman personas.
// Started by `claude` itself via --mcp-config; it only forwards calls to the local Foreman daemon.
// stdout is reserved for protocol messages: never console.log here.
import { createInterface } from 'node:readline';

const PORT = process.env.FOREMAN_PORT ?? '7777';
const TASK = process.env.FOREMAN_TASK_ID ?? '';
const TOKEN = process.env.FOREMAN_TOKEN ?? '';

const TOOLS = [
  {
    name: 'ask_persona',
    description:
      'Ask an expert persona a question. Personas are read-only experts that answer ONLY from their own knowledge files and cite them. ' +
      'Use this before asking the user about a domain a persona covers. If it cannot answer, the question is escalated to the user.',
    inputSchema: {
      type: 'object',
      properties: {
        persona: { type: 'string', description: 'Persona name, from list_personas' },
        question: { type: 'string', description: 'A specific, self-contained question' },
      },
      required: ['persona', 'question'],
    },
  },
  {
    name: 'list_personas',
    description: 'List the expert personas available to this task, with what each one knows.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'create_persona',
    description:
      'Propose a new expert persona for recurring expertise that no existing persona covers. It stays pending until the user approves it, ' +
      'so it cannot answer yet. Sources must be files or directories inside this task\'s repo or the user\'s project folders.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'lowercase-with-dashes' },
        description: { type: 'string', description: 'What this persona is an expert in' },
        sources: { type: 'array', items: { type: 'string' }, description: 'Absolute paths of files or directories it may read' },
      },
      required: ['name', 'description', 'sources'],
    },
  },
];

const send = (o: unknown): void => { process.stdout.write(JSON.stringify(o) + '\n'); };

async function callDaemon(tool: string, args: unknown): Promise<string> {
  const r = await fetch(`http://127.0.0.1:${PORT}/api/internal/${tool}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-foreman-task': TASK, 'x-foreman-token': TOKEN },
    body: JSON.stringify(args ?? {}),
    signal: AbortSignal.timeout(10 * 60_000),
  });
  const j = (await r.json().catch(() => ({}))) as { text?: string; error?: string };
  if (!r.ok) throw new Error(j.error ?? `foreman returned ${r.status}`);
  return j.text ?? '';
}

createInterface({ input: process.stdin }).on('line', async (line) => {
  let m: any;
  try { m = JSON.parse(line); } catch { return; }
  if (m.id === undefined || m.id === null) return; // notification
  const reply = (result: unknown) => send({ jsonrpc: '2.0', id: m.id, result });
  const fail = (code: number, message: string) => send({ jsonrpc: '2.0', id: m.id, error: { code, message } });
  try {
    switch (m.method) {
      case 'initialize':
        return reply({ protocolVersion: m.params?.protocolVersion ?? '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'foreman', version: '0.1.0' } });
      case 'ping':
        return reply({});
      case 'tools/list':
        return reply({ tools: TOOLS });
      case 'tools/call': {
        const name = String(m.params?.name ?? '');
        if (!TOOLS.some((t) => t.name === name)) return fail(-32602, `unknown tool ${name}`);
        try {
          return reply({ content: [{ type: 'text', text: await callDaemon(name, m.params?.arguments) }] });
        } catch (e) {
          return reply({ isError: true, content: [{ type: 'text', text: `Foreman error: ${(e as Error).message}` }] });
        }
      }
      default:
        return fail(-32601, `method not found: ${m.method}`);
    }
  } catch (e) {
    fail(-32603, (e as Error).message);
  }
});
