// PreToolUse hook: node guard.ts <policy.json>  (tool call JSON on stdin).
// Exit 2 blocks the call and feeds stderr back to the agent. Fails closed on internal errors.
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { evaluate, type GuardPolicy } from './guardrules.ts';

const LOG_DIR = join(process.env.FOREMAN_HOME ?? join(homedir(), '.foreman'), 'logs');

async function main(): Promise<void> {
  let tool = '?';
  let detail = '';
  let reason: string | null = null;
  try {
    const policy = JSON.parse(readFileSync(process.argv[2], 'utf8')) as GuardPolicy;
    const d = JSON.parse(readFileSync(0, 'utf8'));
    tool = String(d.tool_name ?? '?');
    const input = (d.tool_input ?? {}) as Record<string, unknown>;
    detail = String(input.command ?? input.file_path ?? input.path ?? input.url ?? input.query ?? '').slice(0, 300);
    reason = evaluate(policy, tool, input);
  } catch (e) {
    reason = `policy guard error (${(e as Error).message}); failing closed`;
  }
  if (!reason) process.exit(0);

  try {
    mkdirSync(LOG_DIR, { recursive: true });
    appendFileSync(join(LOG_DIR, 'guard.log'), `${new Date().toISOString()} task=${process.env.FOREMAN_TASK_ID ?? '-'} ${tool}: ${reason} | ${detail}\n`);
  } catch { /* logging is best effort */ }
  try {
    if (process.env.FOREMAN_TASK_ID && process.env.FOREMAN_TOKEN) {
      await fetch(`http://127.0.0.1:${process.env.FOREMAN_PORT ?? 7777}/api/internal/policy_block`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-foreman-task': process.env.FOREMAN_TASK_ID, 'x-foreman-token': process.env.FOREMAN_TOKEN },
        body: JSON.stringify({ tool, reason, detail }),
        signal: AbortSignal.timeout(1500),
      });
    }
  } catch { /* the block still applies */ }
  process.stderr.write(`Foreman policy blocked this ${tool} call: ${reason}. Do not try to work around it. If the task truly needs it, ask a relevant persona (ask_persona) whether there is another way; if there is none, explain and ask the user.\n`);
  process.exit(2);
}
void main();
