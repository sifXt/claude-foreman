# Claude Foreman

A multi-agent orchestrator for Claude Code. **You are the owner**, each Claude Code session that calls foreman is a **manager**, foreman dispatches **workers** in parallel, and every worker reports to a shared **floor view** dashboard at `http://127.0.0.1:7777`.

```
                ┌──────────────────────────┐
                │  floor view (browser)    │
                │  http://127.0.0.1:7777   │
                └──────────────▲───────────┘
                               │ SSE
                ┌──────────────┴───────────┐
                │  foreman daemon          │
                │  (auto-spawns once)      │
                └──▲────────▲───────────▲──┘
                   │        │           │
        ┌──────────┴┐  ┌────┴──────┐  ┌─┴────────┐
        │ manager A │  │ manager B │  │ manager C│   ← Claude Code sessions
        │ (Foreman) │  │ (Foreman) │  │ (Foreman)│
        └──┬──┬──┬──┘  └─┬──┬──┬───┘  └──┬──┬────┘
           │  │  │       │  │  │         │  │
        worker workers (parallel `query()` calls — each its own Claude session)
```

## What it does

1. You give it a task — directly via CLI, or by telling Claude Code "have foreman handle this"
2. The planner decomposes the task into independent worker subtasks (with per-worker model choice: opus / sonnet / haiku)
3. Workers run in parallel, each its own Claude session with full Claude Code tools (Read/Write/Edit/Bash/Grep/Glob/WebFetch)
4. The dashboard shows every worker's live status, log stream, **tool stream**, **timer**, **model**, and any pending question
5. When a worker hits a blocking question, it calls a special `mcp__foreman__ask_user` tool — the question pops up on the dashboard, you type the answer, the worker resumes
6. **You can inject mid-flight notes** into any running worker — like sending a chat message into a live Claude Code session
7. **Files tab** lists every modified file with `+adds / -dels`, the worker(s) that touched it, and a per-file **undo** button (top-level "undo all" too)
8. **Plan tab** shows the original prompt and per-worker scopes
9. **Exit** button cleanly aborts running work and shuts down the daemon
10. When all workers finish, a synthesizer agent produces a tight final summary

## Auth

Foreman reuses your **existing Claude Code login** — no separate API key needed. The Claude Agent SDK falls back to the `claude` CLI's stored credentials. If `claude --version` works on your machine, foreman works.

(You can still set `ANTHROPIC_API_KEY` to override, e.g. for billing isolation.)

## Install

Requires [Bun](https://bun.sh). One command:

```bash
git clone https://github.com/<you>/foreman.git
cd foreman
./install.sh
```

The installer:
1. Runs `bun install`
2. `bun link`s `foreman` onto your `PATH`
3. Copies the foreman skill into `~/.claude/skills/foreman/SKILL.md` so any Claude Code session can trigger it

After install, verify:
```bash
foreman --status
```

If `foreman` isn't on your PATH, add bun's global bin (typically `~/.bun/bin`) to your shell rc.

## Usage

### From a Claude Code session (the main way)

After `./install.sh`, in any Claude Code session say:

> Have foreman audit my /api routes for missing auth and write tests for the gaps. Use opus for the audit, sonnet for the test writing.

Claude Code will invoke the skill, dry-run the plan, show it to you, run foreman, and surface the final summary. The dashboard auto-opens in your browser.

You can run **multiple managers in parallel** — open another Claude Code session, kick off another foreman task, and both sessions show up side-by-side in the floor view.

### Direct CLI

```bash
foreman "your task"                            # plan + run + open dashboard
foreman "your task" --cwd ~/projects/myrepo    # set working dir for workers
foreman "your task" --model opus               # planner/synthesizer model
foreman --dry "your task"                      # plan only, print JSON
foreman --plan plan.json                       # run a hand-written plan
foreman --no-open                              # don't open browser
foreman --no-web                               # skip dashboard, stdout-only
foreman --status                               # is the daemon up?
foreman daemon                                 # start daemon in foreground
```

### Hand-written plan

```json
{
  "summary": "audit auth on /api routes and write missing tests",
  "workers": [
    {
      "id": "audit",
      "title": "auth audit",
      "prompt": "Read every file under src/api/. List each handler and whether it has an auth check (requireAuth, isAuthed, session middleware). Output a markdown table.",
      "model": "opus",
      "cwd": "/path/to/myapp"
    },
    {
      "id": "tests",
      "title": "write missing auth tests",
      "prompt": "For every route in src/api/, write tests/auth/<route>.test.ts asserting 401 when no session. Use existing helpers from tests/helpers/.",
      "model": "sonnet",
      "cwd": "/path/to/myapp"
    }
  ]
}
```

```bash
foreman --plan myplan.json
```

## Dashboard features (the floor view)

Every session has three tabs:

### Floor (default)
- One panel per worker
- **Live timer** in `1m 23s` format that freezes the moment the worker finishes
- **Model badge** showing which model the worker is running on
- **Heartbeat** ("last activity 4s ago") so you can spot a stalled worker
- **Tool stream** — a separate column showing each tool call (Read/Edit/Bash/etc.) with its target so you see what the worker is touching at a glance
- **Auto-scroll** keeps logs pinned to the latest message; scroll up and it stops following
- **Inject prompt** — every running worker has a textarea + Send button. Type a note, hit Send, and the worker receives it as the next user message in its session (just like sending a message into a live Claude Code chat)
- **Stop** button per worker for surgical aborts
- **Browser notification + favicon dot** when any worker calls `ask_user`

### Files
- Every file modified by any worker, with `+adds / -dels` (computed via `git diff --no-index --numstat`)
- Tag(s) showing which worker(s) touched the file
- **Undo** per file (restores pre-edit content from the snapshot taken before the first write)
- **Undo all** at the top
- **Refresh stats** to recompute after live edits

### Plan
- The original plan summary
- Each worker's id, title, resolved model, cwd, and full prompt — so you can see exactly what was dispatched

### Top-bar buttons
- **Abort session** — interrupt all running workers in this session (other sessions keep going)
- **Exit** — abort + shut the daemon down + close. Returns control to your Claude Code session.

## How a worker asks you a question

Workers have one extra tool: `mcp__foreman__ask_user(question)`. The system prompt tells them to use it ONLY for blocking questions where guessing would cause damage. When called:

1. Worker pauses (status → `needs_input`, yellow on the dashboard)
2. The question appears in the session's panel with a textarea
3. You type the answer, click `send`
4. The daemon routes the answer back to that specific worker's foreman process
5. Worker receives the answer as the tool result and resumes

This is the human-in-the-loop primitive. If multiple workers ask at once, they queue up — answer them in any order.

## Mid-flight steering

Workers run in **streaming-input mode** under the hood (`prompt: AsyncIterable<SDKUserMessage>`), so each worker is effectively a long-lived Claude session. Whenever you type into the inject textarea and hit Send, your message gets yielded into the same session as a new user message prefixed `[OWNER NOTE]`. The worker reads it on its next turn and adapts. No restart, no context loss.

## Multi-manager (CEO mode)

The daemon is a single persistent process on `127.0.0.1:7777`. Every foreman invocation registers a new session with it. So:

- Open Claude Code in repo A, say "foreman this": session A appears in the sidebar
- Open Claude Code in repo B, say "foreman this": session B appears below
- Both run in parallel, both stream to the same dashboard
- You sit on `localhost:7777` and supervise the floor

To stop the daemon:
```bash
# from the dashboard: click "Exit"
# or:
lsof -ti:7777 | xargs kill
```

## Per-worker models

Each worker picks its own model. Defaults to `sonnet` if you don't say otherwise. The planner picks reasonably:
- `haiku` for cheap mechanical work (renames, log parsing)
- `sonnet` for default
- `opus` for tricky reasoning, ambiguous specs

Override per worker in the plan JSON, or pass `--model` to set the planner/synthesizer's model (workers ignore this — they use what's in the plan).

## Sessions on disk

Every run writes to `sessions/<session-id>/`:
- `plan.json` — the decomposition
- `summary.md` — final synthesis
- `state.json` — full live session state (workers, files, questions) — survives daemon restart
- `events.jsonl` — append-only audit log
- `snapshots/` — pre-edit copies of every file a worker is about to modify (used for undo)

## Limits / notes

- The planner is a single LLM call — bad input, bad plan. Use `--dry` for high-stakes work.
- Workers run in `permissionMode: "default"` with a `canUseTool` callback that auto-approves but snapshots files before edits. If you want strict prompting, customize `src/worker.ts`.
- Workers share the filesystem. If two workers edit the same file, you race. The planner is told to partition cleanly, but verify with `--dry`.
- Cost: a 5-worker run is ~5x the tokens of a single Claude session. Don't run it on trivial tasks.
- The daemon is unauthenticated and bound to `127.0.0.1` only. Don't expose it.
- Undo restores the snapshot taken **the first time a worker tried to edit that file**. Subsequent edits by other workers are also undone in one shot.
- File diff stats use `git diff --no-index --numstat`; git is required regardless of whether the cwd is a repo.

## License

MIT
