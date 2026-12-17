#!/bin/sh
# Creates a sample persona, "foreman-guide", on a running Foreman. It answers questions about Foreman itself
# (how it works, configuration, safety rules) using only this repository as its knowledge.
# Try it: open Personas in the UI, click "Ask…" on foreman-guide, or attach it to a task.
set -e
PORT="${FOREMAN_PORT:-7777}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
python3 - "$ROOT" "http://127.0.0.1:$PORT" <<'PY'
import json, sys, urllib.request, urllib.error
root, base = sys.argv[1:3]
body = {
  "name": "foreman-guide",
  "description": "Guide to Foreman itself: how it runs agents, the task lifecycle, personas, the safety policy and its limits, configuration and troubleshooting.",
  "instructions": ("Prefer README.md for behaviour and configuration, and confirm details in src/. "
                   "The safety rules live in src/guardrules.ts; quote their limits honestly and never imply the guard is a sandbox."),
  "sources": [root],
}
req = urllib.request.Request(base + "/api/personas", json.dumps(body).encode(), {"content-type": "application/json"})
try:
    print("created persona:", json.load(urllib.request.urlopen(req))["name"])
except urllib.error.HTTPError as e:
    print("not created:", json.load(e).get("error"))
PY
