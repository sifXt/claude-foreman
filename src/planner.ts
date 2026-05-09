import { query } from "@anthropic-ai/claude-agent-sdk";
import type { OrchestratorPlan } from "./types.ts";

const PLANNER_SYSTEM = `You are the Foreman planner. Given a user task, return a JSON plan that decomposes it into independent worker subtasks that can run in parallel.

Rules:
- Subtasks must be genuinely INDEPENDENT — no worker depends on another's output. If the work is inherently sequential, return a single worker.
- Prefer 2-5 workers. More than 5 is rarely useful and creates merge chaos.
- Each worker prompt must be self-contained: parent goal context, scope, concrete pointers (paths/commands), output format.
- Workers must NOT overlap in files they edit. Partition by file/module/concern.
- Choose a model per worker:
  - "haiku" for cheap mechanical tasks (renames, simple edits, log parsing)
  - "sonnet" for the default balanced choice
  - "opus" for tricky reasoning, architecture, ambiguous specs
- If you cannot find a clean parallel decomposition, return a single worker.

Return ONLY valid JSON, no surrounding prose or markdown fences:

{
  "summary": "one-sentence summary of the parent task",
  "workers": [
    {
      "id": "w1",
      "title": "short worker name (max 40 chars)",
      "prompt": "full prompt: scope, pointers, output format",
      "model": "sonnet",
      "cwd": "optional absolute path; omit to inherit"
    }
  ]
}`;

const SYNTHESIZER_SYSTEM = `You are the Foreman synthesizer. You receive worker reports from a parallel multi-agent task. Produce a tight final summary for the owner:
- One-line overall outcome
- Per-worker: one-line outcome (or one-line failure reason)
- Anything that needs the owner's attention or follow-up
- Suggested next step (if any)

Be terse. Signal over narrative.`;

export async function planTask(userTask: string, cwd: string, model?: string): Promise<OrchestratorPlan> {
  let raw = "";
  for await (const msg of query({
    prompt: `User task:\n\n${userTask}\n\nWorking directory: ${cwd}\n\nReturn the JSON plan now.`,
    options: {
      systemPrompt: PLANNER_SYSTEM,
      allowedTools: [],
      cwd,
      permissionMode: "default",
      ...(model ? { model } : {})
    }
  })) {
    if (msg.type === "assistant") {
      for (const block of msg.message.content) {
        if (block.type === "text") raw += block.text;
      }
    } else if (msg.type === "result" && msg.subtype === "success") {
      raw = msg.result || raw;
    }
  }
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start === -1 || end === -1) throw new Error(`Planner returned no JSON. Raw output:\n${raw}`);
  const jsonStr = raw.slice(start, end + 1);
  const parsed = JSON.parse(jsonStr) as OrchestratorPlan;
  if (!parsed.workers?.length) throw new Error("Planner returned empty workers array");
  return parsed;
}

export async function synthesize(
  parentGoal: string,
  reports: Array<{ id: string; title: string; status: string; result?: string; error?: string }>,
  cwd: string,
  model?: string
): Promise<string> {
  const text = reports
    .map((r) => {
      const head = `## ${r.id} — ${r.title} (${r.status})`;
      const body = r.status === "done" ? r.result ?? "(no report)" : r.error ?? r.result ?? "(no output)";
      return `${head}\n${body}`;
    })
    .join("\n\n");
  let out = "";
  for await (const msg of query({
    prompt: `Parent goal: ${parentGoal}\n\nWorker reports:\n\n${text}\n\nSynthesize.`,
    options: {
      systemPrompt: SYNTHESIZER_SYSTEM,
      allowedTools: [],
      cwd,
      permissionMode: "default",
      ...(model ? { model } : {})
    }
  })) {
    if (msg.type === "assistant") {
      for (const block of msg.message.content) {
        if (block.type === "text") out += block.text;
      }
    } else if (msg.type === "result" && msg.subtype === "success") {
      out = msg.result || out;
    }
  }
  return out.trim();
}
