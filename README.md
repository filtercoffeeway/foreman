# Foreman

Taskmaster for Claude Code agents (Mac only). Add a task, Foreman creates a git worktree and runs
`claude` in it autonomously. Steer from the UI, survive sleep and restarts.

    npm start                      # http://127.0.0.1:7777
    scripts/install-launchd.sh     # run at login, auto-restart

Design: one short-lived `claude -p` process per turn, resumed by session id. A task waiting on you has
no process. State lives in SQLite (`~/.foreman`). Crashes and restarts recover by resuming the session (keep the lid open; no special sleep handling).
Agents run with `--dangerously-skip-permissions` inside a worktree; the server only accepts localhost
Host/Origin headers.

## Personas

A persona is a read-only expert (default model: Opus) that answers only from its own files and cites them.
Folder: `~/.foreman/personas/<name>/` with a generated `CLAUDE.md` (rules and sources), `notes.md` (edit freely;
answers you give to escalated questions can be saved here) and `snapshots/` (generated facts).

- Attach personas when you review a task. Agents get MCP tools `ask_persona`, `list_personas`, `create_persona`.
- If a persona replies `UNKNOWN`, the question is escalated to your inbox; reply with "save to notes" ticked.
- Agent-created personas stay `pending` until you approve them, and may only read inside the task repo or your project folders.
- Sources must be inside your home folder; `~/.ssh`, `~/.aws`, `.env`, keys and similar are refused or unreadable.
