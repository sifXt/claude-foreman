---
name: foreman
description: Delegate a task to Claude Foreman — a multi-agent orchestrator that decomposes the task into independent workers, spawns each as its own Claude session in parallel, and reports to a shared web dashboard at http://127.0.0.1:7777. Use when the user says "have foreman handle this", "delegate to foreman", "use foreman for", "send this to foreman", "foreman this", "parallelize this with foreman", or whenever a task is large enough to benefit from 2+ parallel workers and the user wants visibility via the floor-view dashboard.
---

# Claude Foreman skill

You are about to hand a task off to **Foreman**, the user's multi-agent orchestrator. The user is the **owner**; you (this Claude Code session) are a **manager**; Foreman dispatches **workers** in parallel; everything streams to a shared dashboard at `http://127.0.0.1:7777`.

The CLI is on the user's `PATH` as `foreman`. (If for some reason `foreman` isn't on PATH, check whether the repo lives somewhere reachable and run `bun run <repo>/src/cli.tsx` instead.)

## When to use this skill

Use foreman when the task has **2 or more genuinely independent subtasks** that can run in parallel. Examples:
- "audit auth on every API route AND write missing tests" — two independent passes
- "refactor module X into A, B, C" — partition by submodule
- "research approach 1, approach 2, approach 3 and compare" — fan-out

Do NOT use foreman when:
- The task is a single edit or fits in one focused session
- Steps are inherently sequential (each depends on the prior)
- The user just wants *you* to do it — only invoke foreman when they ask, or when you'd like to suggest it (then ask first)

## What you do when invoked

### Step 1 — confirm fit + clarify
Briefly tell the user you're about to delegate to foreman, and confirm:
1. The task statement (one sentence)
2. The working directory (default: current `cwd`)
3. Any constraints they want to specify (e.g. "use opus for the planning worker", "no commits, just diffs")

If the task is ambiguous, ask clarifying questions via `AskUserQuestion` BEFORE invoking foreman. Foreman's planner will not get the user's nuance — you must surface it now.

### Step 2 — produce a plan (recommended) or let foreman plan

**Mode A — let foreman auto-plan** (one shot):
```bash
foreman "<task>" --cwd "<user-cwd>" --no-open
```

**Mode B — pre-plan then run** (more control, recommended for high-stakes work):
```bash
foreman --dry "<task>" --cwd "<user-cwd>" > /tmp/foreman-plan.json
```
Read `/tmp/foreman-plan.json`, show the worker list to the user (titles + models + scopes), let them edit or approve. If they want changes, edit the JSON and:
```bash
foreman --plan /tmp/foreman-plan.json --no-open
```

**Default to Mode B** unless the task is small or the user is in a hurry.

### Step 3 — surface the dashboard
After invoking, tell the user the dashboard URL (`http://127.0.0.1:7777`) and the session ID printed by foreman. Tell them:
- Workers will pause and ask questions in the dashboard if they hit a blocker
- They can inject mid-flight notes into any running worker (the textarea at the bottom of each worker)
- The "Files" tab shows what was modified, with per-file undo
- The "Exit" button shuts the daemon down cleanly when they're done

If `open` package fails on their system, tell them to open `http://127.0.0.1:7777` manually.

### Step 4 — wait, then summarize
Foreman runs synchronously — your bash call blocks until all workers finish (or fail). When it returns:
- Read the final summary it printed
- Read the `summary.md` saved at `<repo>/sessions/<session-id>/`
- Present a tight recap to the user: what each worker did, what landed, what's still open

If a worker failed, do not paper over it — tell the user which one and the error.

## Per-worker model selection

The plan JSON's `model` field per worker accepts: `opus`, `sonnet`, `haiku`, or any full model id. Default is `sonnet` if omitted. If the user requests specific models ("use opus for the architecture worker"), edit the plan JSON before invoking with `--plan`.

## Daemon

The dashboard daemon auto-starts on first use. It runs at `127.0.0.1:7777` and persists across foreman invocations — multiple parallel manager sessions all post to the same dashboard. Each manager's run shows up as a session in the sidebar.

To check daemon status:
```bash
foreman --status
```

## Rules

- **Never invoke foreman silently.** Confirm with the user first — they're the owner, you're the manager. Show them the plan or the task statement before dispatching.
- **Never fabricate worker output.** If foreman reports a failure, report it accurately.
- **Never run foreman on a task that's better done directly.** A single-file edit doesn't need parallelization.
- **Long-running:** foreman runs can take many minutes if workers are doing real work. Don't time out — wait for it.
- **Cost:** a 5-worker run is ~5x the tokens. If the user might not realize, mention it before invoking.

## Quick examples

User: "Have foreman audit my entire /api directory for missing auth and write tests for the gaps."
You: confirm scope → dry-run plan → show user the 2-3 workers (audit, test-writer) → run with `--plan` → summarize.

User: "Foreman this: refactor the auth module into separate files for session, oauth, and middleware."
You: confirm cwd → dry-run plan → likely 3 workers, one per submodule → confirm partition is non-overlapping → run → summarize.

User: "Use foreman to research three caching strategies and recommend one."
You: confirm scope → 3 research workers (one per strategy, can be haiku) + 1 synthesizer worker (sonnet/opus) → run → summarize.
