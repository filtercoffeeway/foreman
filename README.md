# Foreman

A taskmaster for autonomous [Claude Code](https://claude.com/claude-code) agents, running in a terminal on your Mac.
Add a task in a web UI, Foreman creates a git worktree and runs `claude` in it, you watch and steer from one place:
reply to its questions, take over the session in a terminal, review the diff, merge or open a PR.

## Requirements

- macOS (notifications and terminal takeover are macOS-specific), Node 24+ (developed on Node 26), git
- the Claude Code CLI (`claude`), already logged in
- optional: `gh` (Create PR), `terminal-notifier` (`brew install terminal-notifier`, clickable notifications)

## Quick start

    git clone https://github.com/filtercoffeeway/foreman.git && cd foreman
    npm test                       # optional sanity check
    npm start                      # UI at http://127.0.0.1:7777, Ctrl+C to stop

Click **Plan task**, describe what you want, review the generated spec, queue it. The planner reads the repo (read-only:
Read/Grep/Glob, confined to that repo, secret files blocked) so the spec names real files and commands; name the repo, or it
guesses one from your request. In the review dialog, tell the planner what to change or answer its questions and click **Revise plan**
as often as you like; your manual edits are kept, and **Undo revision** steps back.
When the work clearly splits (separate areas, repos, or a sequence), the planner proposes several tasks, one tab each, and
says which must wait for which; dependent tasks in the same repo start from the earlier task's branch. Ask it to merge, split, drop
or reorder tasks, or use the tabs directly, then queue them all at once. On a finished task, **Follow-up task** plans the next step from
that task's results (e.g. "make the code changes recommended in the findings") in the same repo and project. Try `scripts/seed-sample-persona.sh`
for a sample persona (see Personas below).

**Heads up:** agents run autonomously with your Claude login and can act on your machine. Read *Safety rails* below first,
and check your employer's policy before pointing it at work repositories.

Design: one short-lived `claude -p` process per turn, resumed by session id. A task waiting on you has
no process. State lives in SQLite (`~/.foreman`). Crashes and restarts recover by resuming the session (keep the lid open; no special sleep handling).
Agents run with `--dangerously-skip-permissions` inside a worktree; the server only accepts localhost
Host/Origin headers.

## Deploys

Give a project a deploy command under ☰ → **Projects** (for example `deploy/deploy.sh bravo`, run from the chosen repo). Agents in that
project then stop at review instead of deploying from their own branch, where parallel tasks would overwrite each other's code.
**Merge & deploy** on a reviewed task pulls the repo's default branch from origin (fast-forward only), merges the task (or, for a PR task,
checks the PR is merged on GitHub) and runs the command from the repo, streaming its output into the task log. Deploys of one repo run one
at a time, each from everything merged so far. **Deploy now** in the Projects dialog redeploys the default branch without a task.
Foreman merges locally and does not push; push `main` yourself when you are ready.

## Running

Foreman runs in the foreground of a terminal; agents only work while it runs.

    npm start          # run it
    npm run dev        # same, but restarts when you change Foreman's own code (src/)

Ctrl+C stops it. Agents that were mid-turn are marked interrupted and resume their session on the next start, so
quitting loses at most the turn in progress. Leave the terminal open (a tmux or screen session works) and keep the
lid open while tasks run. Changes to `ui/index.html` only need a page reload; changes in `src/` need a restart
(`npm run dev` does that for you, which also interrupts and resumes running agents).

If you installed the old launchd service, remove it first, or `npm start` will report that the port is in use:

    launchctl bootout gui/$(id -u)/com.foreman.daemon; rm ~/Library/LaunchAgents/com.foreman.daemon.plist

## Personas

A persona is a read-only expert (default model: Opus) that answers only from its own files and cites them.
Folder: `~/.foreman/personas/<name>/` with a generated `CLAUDE.md` (rules and sources), `notes.md` (edit freely;
answers you give to escalated questions can be saved here) and `snapshots/` (generated facts).

- Attach personas when you review a task. Agents get MCP tools `ask_persona`, `list_personas`, `create_persona`.
- If a persona replies `UNKNOWN`, the question is escalated to your inbox; reply with "save to notes" ticked.
- Agent-created personas stay `pending` until you approve them, and may only read inside the task repo or your project folders.
- Sources must be inside your home folder; `~/.ssh`, `~/.aws`, `.env`, keys and similar are refused or unreadable.

## Safety rails

Agents run with `--dangerously-skip-permissions` inside a git worktree. On top of that, every call to the shell, file (read, write, edit, search) and web tools goes through a
`PreToolUse` hook (other tools, such as MCP servers you add, are not covered) (`src/guard.ts`, rules in `src/guardrules.ts`, unit-tested with `npm test`):

- blocks recursive deletes of home/system dirs, disk and system-control tools, edits to shell profiles / ssh / Foreman data
- `branch` tasks cannot `git push` or change GitHub state; `pr` tasks can push their own branch but not force-push, delete, or touch main/master; nobody can `gh pr merge`
- web access (WebFetch, WebSearch, curl, wget, ...) is **off** unless you tick it when reviewing the task, because web content can carry hidden instructions
- `.env`, keys and credentials cannot be read; environment dumps are blocked
- file edits are limited to the task worktree and temp dirs
- worktrees of tasks done for 7+ days are removed (the branch is kept)

- `sudo`, ssh and deploys are allowed: Foreman does not add restrictions a regular Claude session would not have for the task.
  Commands sent to another host (`ssh host '...'`) and heredoc text fed to non-shell programs are not checked as local commands.
- before stopping to ask you, agents ask an attached persona (for example one that knows your servers) how or whether to do something.

Blocks appear in the task log. Tune with `~/.foreman/policy.json` (`extraDeny` regexes, `allowWriteRoots`, `allowEnvFiles`, `worktreeTtlDays`).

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
