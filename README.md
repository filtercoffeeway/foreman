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

## Safety rails

Agents run with `--dangerously-skip-permissions` inside a git worktree. On top of that, every tool call goes through a
`PreToolUse` hook (`src/guard.ts`, rules in `src/guardrules.ts`, unit-tested with `npm test`):

- blocks `sudo`, recursive deletes of home/system dirs, disk and system-control tools, edits to shell profiles / ssh / Foreman data
- `branch` tasks cannot `git push` or change GitHub state; `pr` tasks can push their own branch but not force-push, delete, or touch main/master; nobody can `gh pr merge`
- web access (WebFetch, WebSearch, curl, wget, ...) is **off** unless you tick it when reviewing the task, because web content can carry hidden instructions
- `.env`, keys and credentials cannot be read; environment dumps are blocked
- file edits are limited to the task worktree and temp dirs
- each task has a budget (default $5, raise it from the UI); worktrees of tasks done for 7+ days are removed (the branch is kept)

Blocks appear in the task log. Tune with `~/.foreman/policy.json` (`extraDeny` regexes, `allowWriteRoots`, `allowEnvFiles`, `defaultBudgetUsd`, `worktreeTtlDays`).

**This is defence in depth, not a sandbox.** In this Claude Code version Bash deny rules in settings are not enforced, so the hook is the
only barrier for shell commands, and it matches command text. A script that opens a socket, or an unusual way of quoting a command, can get
past it. Don't point autonomous agents at repos or machines you could not afford to have an agent misuse.

## Dependencies and recurring tasks

- **Start after**: when reviewing a task, pick tasks it depends on. It waits until they reach review or done, then starts from the branch of the
  first dependency in the same repo, so the work stacks (its diff shows only its own changes).
- **Schedules** (header button): hourly, daily, weekdays or weekly at a local time. A run is skipped while the previous run is still in flight;
  a run missed while the Mac was off fires once when Foreman is back.

## Development

    npm test                     # guard rules and schedule logic
    FOREMAN_HOME=/tmp/fh FOREMAN_PORT=7789 npm start    # throwaway instance for experiments
