import { query } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { OrchestratorPlan } from "./types.ts";

const PLANNER_SYSTEM = `You are the Foreman planner. Given a user task, return a JSON plan that decomposes it into worker subtasks.

Rules:
- Prefer 2-5 workers. More than 5 is rarely useful and creates merge chaos.
- Workers that can run in parallel should have NO dependsOn. Workers that need an earlier worker's output should list it in dependsOn.
- Each worker prompt must be self-contained: parent goal context, scope, concrete pointers (paths/commands), output format.
- Workers must NOT overlap in files they edit. Partition by file/module/concern.
- Choose a model per worker:
  - "haiku" for cheap mechanical tasks (renames, simple edits, log parsing, read-only research)
  - "sonnet" for the default balanced choice
  - "opus" for tricky reasoning, architecture, ambiguous specs
- If you cannot find a useful decomposition, return a single worker.

Return ONLY valid JSON, no surrounding prose or markdown fences:

{
  "summary": "one-sentence summary of the parent task",
  "workers": [
    {
      "id": "w1",
      "title": "short worker name (max 40 chars)",
      "prompt": "full prompt: scope, pointers, output format",
      "model": "sonnet",
      "cwd": "optional absolute path; omit to inherit",
      "dependsOn": ["w0"]
    }
  ]
}`;

const SYNTHESIZER_SYSTEM = `You are the Foreman synthesizer. You receive worker reports from a parallel multi-agent task. Produce a tight final summary for the owner:
- One-line overall outcome
- Per-worker: one-line outcome (or one-line failure reason)
- Anything that needs the owner's attention or follow-up
- Suggested next step (if any)

Be terse. Signal over narrative.`;

const WorkerSpecSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  prompt: z.string().min(1),
  cwd: z.string().optional(),
  model: z.string().optional(),
  dependsOn: z.array(z.string()).optional()
});

const PlanSchema = z.object({
  summary: z.string().min(1),
  workers: z.array(WorkerSpecSchema).min(1)
});

/** Extract the first valid JSON object from a noisy LLM response. */
function extractJson(raw: string): string {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]+?)```/);
  if (fenced) return fenced[1].trim();
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) {
    throw new Error(`Planner returned no JSON object. Raw output:\n${raw.slice(0, 800)}`);
  }
  return raw.slice(start, end + 1);
}

/** Validate a plan (from planner or hand-written) and check dependency integrity. */
export function validatePlan(plan: unknown): OrchestratorPlan {
  const parsed = PlanSchema.parse(plan);
  const ids = new Set(parsed.workers.map((w) => w.id));
  if (ids.size !== parsed.workers.length) {
    throw new Error("Plan has duplicate worker ids");
  }
  for (const w of parsed.workers) {
    for (const d of w.dependsOn ?? []) {
      if (!ids.has(d)) throw new Error(`Worker "${w.id}" depends on unknown worker "${d}"`);
      if (d === w.id) throw new Error(`Worker "${w.id}" cannot depend on itself`);
    }
  }
  // cycle detection
  const seen = new Set<string>();
  const path = new Set<string>();
  const visit = (id: string) => {
    if (path.has(id)) throw new Error(`Dependency cycle involving "${id}"`);
    if (seen.has(id)) return;
    path.add(id);
    const w = parsed.workers.find((x) => x.id === id);
    for (const d of w?.dependsOn ?? []) visit(d);
    path.delete(id);
    seen.add(id);
  };
  for (const w of parsed.workers) visit(w.id);
  return parsed as OrchestratorPlan;
}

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
  const jsonStr = extractJson(raw);
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonStr);
  } catch (err) {
    throw new Error(`Planner returned invalid JSON: ${err instanceof Error ? err.message : err}\n\nRaw:\n${jsonStr.slice(0, 500)}`);
  }
  return validatePlan(parsed);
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
