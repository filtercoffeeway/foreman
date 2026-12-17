# Foreman

Taskmaster for Claude Code agents (Mac only). Add a task, Foreman creates a git worktree and runs
`claude` in it autonomously. Steer from the UI, survive sleep and restarts.

    npm start                      # http://127.0.0.1:7777
    scripts/install-launchd.sh     # run at login, auto-restart

Design: one short-lived `claude -p` process per turn, resumed by session id. A task waiting on you has
no process. State lives in SQLite (`~/.foreman`). Crashes and restarts recover by resuming the session (keep the lid open; no special sleep handling).
Agents run with `--dangerously-skip-permissions` inside a worktree; the server only accepts localhost
Host/Origin headers.
