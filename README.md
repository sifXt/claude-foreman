# Claude Foreman

> Multi-agent orchestrator for [Claude Code](https://claude.com/claude-code). One owner, many workers, one floor view.

Claude Foreman decomposes a task into independent worker subtasks and runs each as its own Claude session in parallel. Every worker streams to a shared web dashboard at `http://127.0.0.1:7777` so you can watch what's happening, inject mid-flight notes, answer blocking questions, and undo file changes per worker.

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
        worker workers — parallel `query()` calls, one Claude session each
```

## Features

- **Parallel + dependency-aware execution.** Workers with no `dependsOn` run in parallel. Workers with dependencies wait for their upstream workers and receive those reports as injected context.
- **Per-worker model selection** — `haiku`, `sonnet`, or `opus`, picked per worker to keep cost down.
- **Live floor view.** Every worker's log, tool stream, timer, model, and last-activity heartbeat update in real time. SSE with exponential backoff + jitter on reconnect.
- **Mid-flight injection.** Type a note in the dashboard, hit Send — the worker receives it as a new user message in the same session.
- **Blocking questions.** A worker can call `mcp__foreman__ask_user(question)` and pause until you answer in the dashboard.
- **File tracking with per-file undo.** Every write/edit snapshots the pre-edit content. Undo one file, undo all, or refresh stats.
- **Conflict detection.** When two workers write the same file, the dashboard flags it visibly so you don't lose work to a silent last-write-wins race.
- **Cost & token display.** Every worker shows its cost and token usage; the session header sums them.
- **Retry a single failed worker.** Failed, aborted, or blocked workers get a Retry button — re-run just that worker with upstream results re-injected.
- **Session export.** One click → markdown report containing the plan, every worker's prompt and report, file changes, and cost.
- **Session deletion.** Old sessions can be removed from the sidebar with their files on disk.

## Auth

Foreman reuses your **existing Claude Code login** — no separate API key needed. The Claude Agent SDK falls back to the `claude` CLI's stored credentials. If `claude --version` works on your machine, foreman works.

You can override with `ANTHROPIC_API_KEY` for billing isolation.

## Install

Requires [Bun](https://bun.sh).

```bash
git clone https://github.com/sifXt/claude-foreman.git
cd claude-foreman
./install.sh
```

The installer:
1. `bun install` — pulls dependencies
2. `bun link` — puts `foreman` on your `PATH`
3. Copies `skills/foreman/SKILL.md` into `~/.claude/skills/foreman/SKILL.md` so any Claude Code session can trigger it

Verify:
```bash
foreman --status
```

If `foreman` isn't on your PATH, add bun's global bin (typically `~/.bun/bin`) to your shell rc.

## Usage

### From a Claude Code session (recommended)

After installing the skill, in any Claude Code session say:

> Have foreman audit my /api routes for missing auth and write tests for the gaps. Use opus for the audit, sonnet for the test writing.

Claude Code will design the plan, show it to you, get your confirmation, write the plan file, run foreman, and surface the final summary. The dashboard opens automatically in your browser.

You can run multiple managers in parallel — open another Claude Code session, kick off another foreman task, and both show up side by side in the floor view.

### Direct CLI

```bash
foreman "your task"                            # plan + run + open dashboard
foreman "your task" --cwd ~/projects/myrepo    # set working dir for workers
foreman "your task" --model opus               # planner/synthesizer model
foreman --dry "your task"                      # plan only, print JSON
foreman --plan plan.json                       # run a hand-written plan
foreman --retry <session> <worker>             # retry one worker from a prior run
foreman --export <session> [out.md]            # export session as markdown
foreman --no-open                              # don't open browser
foreman --no-web                               # skip dashboard, stdout-only
foreman --status                               # is the daemon up?
foreman daemon                                 # start daemon in foreground
```

### Hand-written plan

Each worker may declare a `dependsOn` list. Workers with no deps start immediately and run in parallel; dependents wait and receive their upstream workers' final reports as context.

```json
{
  "summary": "research two storage approaches, then write a recommendation",
  "workers": [
    {
      "id": "research-postgres",
      "title": "Research Postgres approach",
      "prompt": "Investigate using Postgres with jsonb columns for this use case. Output a markdown summary of pros/cons.",
      "model": "sonnet"
    },
    {
      "id": "research-mongo",
      "title": "Research MongoDB approach",
      "prompt": "Investigate using MongoDB for this use case. Output a markdown summary of pros/cons.",
      "model": "sonnet"
    },
    {
      "id": "recommend",
      "title": "Write recommendation",
      "prompt": "Read the two research reports and write a one-page recommendation with rationale.",
      "model": "opus",
      "dependsOn": ["research-postgres", "research-mongo"]
    }
  ]
}
```

```bash
foreman --plan myplan.json
```

## Dashboard

Every session has three tabs:

### Floor (default)
- One panel per worker with live timer, model badge, dependency badge, cost badge, heartbeat
- **Tool stream** column showing each tool call with its target — see what files a worker is touching at a glance
- **Auto-scroll** on both the log and the tool stream — scroll up to detach, scroll to bottom to re-attach
- **Inject prompt** textarea per running worker — sends a new user message into the worker's session
- **Retry** button for failed / aborted / blocked workers
- **Stop** button for surgical aborts
- Browser notification + favicon dot when any worker calls `ask_user`
- Form persistence — typed values are preserved across re-renders, so you never lose what you were typing

### Files
- Every modified file with `+adds / -dels`, the worker(s) that touched it, and a per-file **Undo**
- **Conflict warning** when 2+ workers wrote the same file
- **Undo all** at the top
- **Refresh stats** to recompute after live edits

### Plan
- Each worker's id, title, model, cwd, full prompt, dependencies, and final cost

### Header buttons
- **Export .md** — download a markdown report of the entire session
- **Abort session** — interrupt all running workers in this session
- **Exit** — abort + shut the daemon down + close. Returns control to your Claude Code session.

### Sidebar
- Live and historical sessions, newest first
- Hover over a finished session to reveal a **×** delete button (removes from the sidebar and deletes the session's files on disk)

## How a worker asks a question

Workers have one extra MCP tool: `mcp__foreman__ask_user(question)`. The system prompt tells them to use it only when the answer would change their approach in a way they can't reasonably guess.

1. Worker pauses (status → `needs_input`, yellow on the dashboard)
2. The question appears in the session's panel with a textarea
3. You type the answer, click `send`
4. The daemon routes the answer back to that specific worker's foreman process
5. Worker receives the answer as the tool result and resumes

If multiple workers ask at once they queue up — answer in any order.

## Mid-flight steering

Workers run in streaming-input mode (`prompt: AsyncIterable<SDKUserMessage>`), so each worker is a long-lived Claude session. When you inject a note from the dashboard, your message gets yielded into the same session as a new user message prefixed `[OWNER NOTE]`. The worker reads it on its next turn and adapts. No restart, no context loss.

## Multi-manager (CEO mode)

The daemon is a single persistent process on `127.0.0.1:7777`. Every `foreman` invocation registers a new session with it. So:

- Open Claude Code in repo A, say "foreman this" → session A appears in the sidebar
- Open Claude Code in repo B, say "foreman this" → session B appears below
- Both run in parallel, both stream to the same dashboard
- You sit on `localhost:7777` and supervise the floor

To stop the daemon:
```bash
# from the dashboard: click "Exit"
# or:
lsof -ti:7777 | xargs kill
```

## Sessions on disk

Every run writes to `sessions/<session-id>/`:
- `plan.json` — the decomposition
- `summary.md` — final synthesis
- `state.json` — full live session state (workers, files, questions) — survives daemon restart
- `events.jsonl` — append-only audit log
- `snapshots/` — pre-edit copies of every file a worker is about to modify (used for undo)

Persistence is debounced — rapid status/log updates coalesce into at most one disk write per session per ~500ms, keeping the daemon responsive under load.

## Limits / notes

- The planner is a single LLM call — bad input, bad plan. Use `--dry` for high-stakes work, or hand-write a plan and use `--plan`.
- Workers run in `permissionMode: "acceptEdits"` and snapshot files before any write. Customize in `src/worker.ts`.
- Workers share the filesystem. The dashboard now flags file conflicts when two workers touch the same path, but the actual partition discipline is still on the planner.
- Cost: a 5-worker run is roughly 5× the tokens of a single Claude session. The dashboard shows per-worker and session totals so you can see exactly where money went.
- The daemon is unauthenticated and bound to `127.0.0.1` only. Don't expose it.
- Undo restores the snapshot taken the first time any worker tried to write a file. Subsequent edits by other workers are undone in one shot.
- File diff stats use `git diff --no-index --numstat`; git is required regardless of whether the cwd is a repo.

## Contributing

PRs welcome. See [CONTRIBUTING.md](./CONTRIBUTING.md).

## License

MIT — see [LICENSE](./LICENSE).
