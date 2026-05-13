# Contributing to Claude Foreman

Thanks for your interest in contributing. This is a small, opinionated tool — keep changes minimal, focused, and aligned with the project's philosophy.

## Philosophy

- **The owner is in charge.** The dashboard is a control plane, not a passive log viewer. Every new feature should make the owner more capable, not the agents more autonomous.
- **The planner is dumb on purpose.** It's a single LLM call. Don't make it a sub-orchestrator. If you need richer planning, write a plan by hand and use `--plan`.
- **Workers are scoped.** Each worker is one Claude session with one scope. Don't add hidden cross-worker state.
- **Cost matters.** A 5-worker run is roughly 5× the tokens. Surface cost; don't hide it.

## Setup

```bash
git clone https://github.com/sifXt/claude-foreman.git
cd claude-foreman
bun install
bun link
```

Run locally:
```bash
# Foreground daemon (so you see logs):
bun run src/cli.tsx daemon

# In another terminal, kick off a task:
foreman "your task"
```

Typecheck:
```bash
bunx tsc --noEmit
```

## Code layout

- `src/cli.tsx` — entrypoint, argument parsing, session scheduling (topological), retry / export commands
- `src/daemon.ts` — Express server, SSE broadcast, session persistence, file snapshots, markdown export
- `src/worker.ts` — single-worker execution, Claude Agent SDK glue, file checkpointing, owner-injection handling
- `src/planner.ts` — LLM-driven plan generation + Zod-validated plan schema
- `src/types.ts` — shared TypeScript types
- `public/index.html` — the floor view dashboard (vanilla JS, single file by design)
- `skills/foreman/SKILL.md` — the Claude Code skill that gets installed into `~/.claude/skills/`

## What we'd love help with

- More example plan templates (`/security-audit`, `/test-coverage`, etc.)
- A `--watch` mode for iterative development
- Smarter file-conflict resolution (e.g., serialize writers, propose 3-way merges)
- Better stalled-worker detection (heartbeat thresholds, auto-abort)
- Notification integrations (Slack/Discord/email) when sessions finish
- More robust planner output validation
- E2E tests for the dashboard
- Documentation improvements / cookbook-style examples

## What we won't merge

- Anything that auto-escalates worker permissions beyond `acceptEdits`
- Anything that exposes the daemon outside `127.0.0.1` without explicit opt-in
- Anything that silently widens worker scope at runtime
- Auto-model routing inside foreman (the *manager* — the calling Claude Code session — should pick models; foreman just executes)

## Pull request checklist

- [ ] `bunx tsc --noEmit` passes
- [ ] Manual smoke test: `foreman "trivial task"` runs end-to-end and the dashboard renders
- [ ] No breaking changes to plan JSON schema without a migration note
- [ ] README updated if user-visible behavior changed
- [ ] No new dependencies unless absolutely necessary

## Reporting bugs

Open an issue with:
- Foreman version (`git rev-parse HEAD`)
- Bun version (`bun --version`)
- The plan JSON (redact prompts if needed)
- The session directory's `state.json` and `events.jsonl` if you can share them
- What you expected vs. what happened
