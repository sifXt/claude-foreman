---
name: foreman
description: Delegate a task to Claude Foreman — a multi-agent orchestrator that decomposes the task into independent workers, spawns each as its own Claude session in parallel, and reports to a shared web dashboard at http://127.0.0.1:7777. Use when the user says "have foreman handle this", "delegate to foreman", "use foreman for", "send this to foreman", "foreman this", "parallelize this with foreman", or whenever a task is large enough to benefit from 2+ parallel workers and the user wants visibility via the floor-view dashboard.
---

# Claude Foreman skill

You are the **manager** — you design the plan; Foreman only executes it. Workers run in parallel and stream to a shared dashboard at `http://127.0.0.1:7777`.

CLI: `bun run ~/projects/personal/foreman/src/cli.tsx` (or `foreman` if on PATH).

---

## When to use foreman

**Only use foreman** when the task has **2 or more genuinely independent subtasks** that cannot be done sequentially and benefit from real parallelism:
- "research approach A and approach B simultaneously"
- "audit auth on every route AND write missing tests" — independent passes
- "implement feature F on frontend AND backend simultaneously"
- "refactor module X into A, B, C" — partition by submodule

**Do NOT use foreman** for:
- Tasks with fewer than 2 genuinely independent parts
- Single-file edits, small focused tasks, or simple changes — just do it yourself
- Sequential steps where later steps depend on earlier ones
- Tasks you can finish faster alone than the foreman coordination overhead takes

---

## Workflow

### Step 1 — design plan and show the user FIRST (no files written yet)

Think through the task and design the worker breakdown. **Before writing any JSON or running any commands**, present the plan to the user in plain text and ask for confirmation:

```
Here's the Foreman plan (N workers):
1. **Worker title** — what this worker will do
2. **Worker title** — what this worker will do
...

Estimated cost: roughly Nx a single-agent run. Proceed?
```

Do NOT write anything or run anything yet. Wait for the user to confirm (or adjust the plan).

### Step 2 — after confirmation: write the plan JSON (no permission prompt needed)

Only after the user confirms, write `/tmp/foreman-plan.json`:

```json
{
  "summary": "One-sentence description of the overall task",
  "workers": [
    {
      "id": "w1",
      "title": "Short worker title",
      "prompt": "Full self-contained prompt. Include all context — file paths, what to search for, what to produce. Workers have no shared memory.",
      "model": "sonnet"
    },
    {
      "id": "w2",
      "title": "Synthesis worker",
      "prompt": "...",
      "model": "opus",
      "dependsOn": ["w1"]
    }
  ]
}
```

**Model selection — minimize cost aggressively:**
- `haiku` — read-only searches, simple lookups, data gathering, anything non-creative
- `sonnet` — standard implementation work (default)
- `opus` — only for genuinely complex reasoning or architecture decisions

Use `haiku` for any worker that is primarily reading/searching. Fewer workers and cheaper models = lower cost. Merge related work when possible.

**`dependsOn` — for multi-phase tasks:**
A worker with `dependsOn: ["w1", "w2"]` starts only after w1 and w2 complete. Their final reports are injected as context.

- Use it when a worker genuinely needs an earlier worker's output (e.g., a "write recommendation" worker that needs two research reports first).
- Do NOT use it just because workers touch the same area — if they can run in parallel, leave dependsOn empty.
- Workers with no `dependsOn` run fully in parallel.
- If an upstream worker fails, its dependents are marked `blocked` and skipped (not run).

### Step 3 — run (no confirmation needed, the user already approved)

```bash
bun run ~/projects/personal/foreman/src/cli.tsx --plan /tmp/foreman-plan.json
```

The browser dashboard opens automatically at `http://127.0.0.1:7777`. The bash call blocks until all workers finish.

### Step 4 — context handoff (you take control back)

When the bash call returns, its stdout contains `=== final summary ===` followed by a synthesis of all worker results. **Use that stdout output directly — do not read any session files.**

After foreman returns:
1. Parse the final summary from stdout
2. Check if all workers succeeded (look for "failed" or "aborted" workers in the summary)
3. Tell the user concisely: what each worker did, what files changed, what succeeded/failed
4. If there is follow-up work (failed workers, open threads, next steps), say so and offer to continue
5. **Continue the conversation naturally** — you are fully back in control; treat foreman as if it was just part of your own execution

Do NOT end the response with just the summary. Keep the thread going — ask the user what's next or proceed with obvious next steps.

---

## Rules

- **Plan first, execute after confirmation.** Always show the plan to the user and get a yes before writing JSON or running commands.
- **You write the plan.** Never use `--dry` to outsource planning.
- **Never use `--no-open`.** Dashboard always opens.
- **Minimize workers and cost.** Fewer workers, cheaper models where possible.
- **Never fabricate output.** Report failures from the stdout summary accurately.
- **Always hand back context.** After foreman finishes, don't stop — summarize and continue.

---

## Quick reference

```bash
# Write the plan yourself to /tmp/foreman-plan.json, then:
bun run ~/projects/personal/foreman/src/cli.tsx --plan /tmp/foreman-plan.json

# Retry just one failed worker from a previous session:
bun run ~/projects/personal/foreman/src/cli.tsx --retry <session-id> <worker-id>

# Export a session as a markdown report:
bun run ~/projects/personal/foreman/src/cli.tsx --export <session-id> /tmp/report.md

# Check daemon status:
bun run ~/projects/personal/foreman/src/cli.tsx --status
```
