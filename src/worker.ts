import { query, createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import type { Query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import path from "node:path";
import { promises as fs } from "node:fs";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import type { WorkerSpec } from "./types.ts";
import { DAEMON_URL } from "./daemon.ts";

const WORKER_SYSTEM_APPEND = `You are a Foreman worker — one of several agents dispatched in parallel by an orchestrator (the foreman) for the user (the owner).

Stay strictly inside your scope. If you discover related work, mention it in your final report — do NOT silently expand scope.

If you hit a blocking question whose answer would change your approach in a way you cannot reasonably guess, call \`mcp__foreman__ask_user\`. The owner sees the question on the floor-view dashboard and types an answer back. Use this ONLY for genuinely blocking questions, not preferences you can pick a sane default for.

The owner can also inject mid-flight notes via the dashboard — these arrive as ordinary user messages prefixed "[OWNER NOTE]". Treat them as authoritative steering and adapt your plan accordingly.

End with a tight final report:
- What you did
- What you verified
- Out-of-scope observations the owner should know
- Anything blocked or unfinished, and why

Keep all interim text terse — the owner is watching the live floor view.`;

interface RunWorkerArgs {
  worker: WorkerSpec;
  sessionId: string;
  parentGoal: string;
  sessionSnapshotsDir: string;
  /** notify the orchestrator that the query handle is ready (for abort/inject) */
  onQueryReady?: (q: Query) => void;
  /** subscribe to owner injections targeted at this worker */
  subscribeInjects: (workerId: string, cb: (text: string) => void) => () => void;
  /** signal that the worker should be aborted */
  abortSignal: AbortSignal;
  /** results from upstream workers this worker depends on, keyed by worker id */
  upstreamResults?: Map<string, { title: string; result: string }>;
}

interface AskUserChannel {
  ask: (workerId: string, question: string) => Promise<string>;
}

const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit", "Update"]);

async function postJson(url: string, body: unknown) {
  try {
    await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
  } catch {}
}

async function postLog(sessionId: string, workerId: string, text: string, kind = "sys") {
  await postJson(`${DAEMON_URL}/api/sessions/${sessionId}/worker/${workerId}/log`, { text, kind });
}

async function postStatus(sessionId: string, workerId: string, patch: Record<string, unknown>) {
  await postJson(`${DAEMON_URL}/api/sessions/${sessionId}/worker/${workerId}/status`, patch);
}

async function postToolEvent(sessionId: string, workerId: string, name: string, summary: string) {
  await postJson(`${DAEMON_URL}/api/sessions/${sessionId}/worker/${workerId}/tool`, { name, summary });
}

async function postFileChange(
  sessionId: string,
  workerId: string,
  relPath: string,
  snapshotAbs: string,
  cwd: string
) {
  await postJson(`${DAEMON_URL}/api/sessions/${sessionId}/file-change`, {
    workerId,
    path: relPath,
    snapshotAbs,
    cwd
  });
}

function sha1(s: string): string {
  return crypto.createHash("sha1").update(s).digest("hex").slice(0, 20);
}

/** Captures pre-edit content for any file the worker is about to write/edit. */
async function snapshotFile(absPath: string, snapshotsDir: string): Promise<string | null> {
  try {
    await fs.access(absPath);
  } catch {
    // file doesn't exist yet — record that as an empty baseline so undo deletes it
    const key = sha1(absPath) + ".__new__";
    const out = path.join(snapshotsDir, key);
    await fs.writeFile(out, "");
    return out;
  }
  const key = sha1(absPath);
  const out = path.join(snapshotsDir, key);
  try {
    await fs.access(out);
    return out; // already snapshotted
  } catch {}
  try {
    const content = await fs.readFile(absPath);
    await fs.writeFile(out, content);
    return out;
  } catch {
    return null;
  }
}

function summarizeToolInput(name: string, input: Record<string, unknown>): string {
  const fp = (input.file_path ?? input.path ?? input.notebook_path) as string | undefined;
  if (fp) return fp;
  if (name === "Bash") {
    const cmd = (input.command as string | undefined) ?? "";
    return cmd.split("\n")[0].slice(0, 120);
  }
  if (name === "Grep") {
    return `${(input.pattern as string) ?? ""}${input.path ? " in " + input.path : ""}`.slice(0, 120);
  }
  if (name === "Glob") return ((input.pattern as string) ?? "").slice(0, 120);
  if (name === "WebFetch" || name === "WebSearch") {
    return ((input.url as string) ?? (input.query as string) ?? "").slice(0, 120);
  }
  // fallback: first string-y value
  for (const v of Object.values(input)) {
    if (typeof v === "string") return v.slice(0, 120);
  }
  return "";
}

/** Resolve a file path to absolute. Always succeeds — no cwd restriction. */
function resolveFilePath(cwd: string, p: string): string | null {
  if (!p) return null;
  return path.isAbsolute(p) ? p : path.join(cwd, p);
}

export async function runWorker(
  args: RunWorkerArgs,
  channel: AskUserChannel
): Promise<string> {
  const { worker, sessionId, parentGoal, sessionSnapshotsDir, abortSignal } = args;
  const workerCwd = worker.cwd ?? process.cwd();

  await fs.mkdir(sessionSnapshotsDir, { recursive: true });

  await postStatus(sessionId, worker.id, { status: "running", resolvedModel: worker.model ?? "sonnet" });
  await postLog(sessionId, worker.id, `START: ${worker.title}`, "sys");

  // ---- ask_user MCP tool (existing) ----
  const askUserServer = createSdkMcpServer({
    name: "foreman",
    version: "1.0.0",
    tools: [
      tool(
        "ask_user",
        "Ask the owner (the human) a blocking question via the Foreman dashboard. Use ONLY when you cannot proceed without their input.",
        { question: z.string().describe("Specific blocking question. Include the options you're choosing between if relevant.") },
        async ({ question }) => {
          await postStatus(sessionId, worker.id, { status: "needs_input" });
          await postLog(sessionId, worker.id, `ASK: ${question}`, "ask");
          const answer = await channel.ask(worker.id, question);
          await postLog(sessionId, worker.id, `ANSWER: ${answer}`, "answer");
          await postStatus(sessionId, worker.id, { status: "running" });
          return { content: [{ type: "text", text: answer }] };
        }
      )
    ]
  });

  // ---- Streaming input generator ----
  // Yields the initial worker prompt, then any owner-injected notes as they arrive.
  // The async-iterable form keeps the SDK session alive across multiple turns.
  const injectionQueue: string[] = [];
  let injectResolver: (() => void) | null = null;
  const wakeInject = () => {
    const r = injectResolver;
    injectResolver = null;
    r?.();
  };
  const unsubscribe = args.subscribeInjects(worker.id, (text) => {
    injectionQueue.push(text);
    postLog(sessionId, worker.id, `INJECT: ${text}`, "inject");
    wakeInject();
  });

  let finishedNaturally = false;

  async function* promptStream(): AsyncIterableIterator<SDKUserMessage> {
    let upstreamSection = "";
    if (args.upstreamResults && args.upstreamResults.size > 0) {
      upstreamSection = "\n\n# Output from workers you depend on\n";
      for (const [id, { title, result }] of args.upstreamResults.entries()) {
        upstreamSection += `\n## ${id} — ${title}\n${result}\n`;
      }
    }
    const fullPrompt = `# Parent task
${parentGoal}

# Your scope (worker ${worker.id}: ${worker.title})
${worker.prompt}${upstreamSection}

# Reminder
Stay in scope. Use \`mcp__foreman__ask_user\` only for blocking questions. End with a tight final report.`;

    yield {
      type: "user",
      message: { role: "user", content: fullPrompt },
      parent_tool_use_id: null,
      session_id: sessionId
    };

    // After the initial prompt, yield owner injections as they arrive.
    while (!finishedNaturally && !abortSignal.aborted) {
      if (injectionQueue.length === 0) {
        await new Promise<void>((res) => {
          injectResolver = res;
          // also wake on abort or natural completion
          const onAbort = () => {
            injectResolver = null;
            res();
          };
          abortSignal.addEventListener("abort", onAbort, { once: true });
        });
        if (finishedNaturally || abortSignal.aborted) break;
      }
      const next = injectionQueue.shift();
      if (next == null) continue;
      yield {
        type: "user",
        message: { role: "user", content: `[OWNER NOTE] ${next}` },
        parent_tool_use_id: null,
        session_id: sessionId
      };
    }
  }

  let finalText = "";

  // File tracking and tool stream are captured from the tool_use blocks in the
  // assistant message stream (which arrives before the tool executes), so we
  // don't need canUseTool. permissionMode: acceptEdits auto-approves file edits.
  const q = query({
    prompt: promptStream(),
    options: {
      systemPrompt: {
        type: "preset",
        preset: "claude_code",
        append: WORKER_SYSTEM_APPEND
      },
      mcpServers: { foreman: askUserServer },
      allowedTools: [
        "mcp__foreman__ask_user",
        "Read", "Write", "Edit", "MultiEdit", "NotebookEdit",
        "Bash", "Grep", "Glob", "WebFetch", "WebSearch"
      ],
      cwd: workerCwd,
      permissionMode: "acceptEdits",
      enableFileCheckpointing: true,
      ...(worker.model ? { model: worker.model } : {})
    }
  });

  args.onQueryReady?.(q);

  // Abort handler — cleanly interrupt the streaming session.
  const onAbort = () => {
    q.interrupt().catch(() => {});
    wakeInject();
  };
  abortSignal.addEventListener("abort", onAbort, { once: true });

  try {
    for await (const msg of q) {
      if (msg.type === "assistant") {
        for (const block of msg.message.content) {
          if (block.type === "text") {
            await postLog(sessionId, worker.id, `ASSIST: ${block.text.slice(0, 600)}`, "assist");
          } else if (block.type === "tool_use") {
            // tool_use arrives BEFORE the SDK executes the tool, so this is
            // the correct moment to snapshot files (pre-edit state).
            const input = (block.input ?? {}) as Record<string, unknown>;
            const summary = summarizeToolInput(block.name, input);
            await postToolEvent(sessionId, worker.id, block.name, summary);
            if (WRITE_TOOLS.has(block.name)) {
              const fp = (input.file_path ?? input.path ?? input.notebook_path) as string | undefined;
              const abs = fp ? resolveFilePath(workerCwd, fp) : null;
              if (abs) {
                const snap = await snapshotFile(abs, sessionSnapshotsDir);
                if (snap) {
                  const rel = path.relative(workerCwd, abs);
                  const displayPath = rel.startsWith("..") ? abs : rel;
                  await postLog(sessionId, worker.id, `FILE: ${displayPath}`, "tool");
                  await postFileChange(sessionId, worker.id, displayPath, snap, workerCwd);
                }
              }
            }
          }
        }
      } else if (msg.type === "result") {
        const usage = (msg as any).usage as
          | { input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number }
          | undefined;
        const cost = typeof (msg as any).total_cost_usd === "number" ? (msg as any).total_cost_usd : 0;
        const usagePatch = usage
          ? {
              usage: {
                inputTokens: usage.input_tokens ?? 0,
                outputTokens: usage.output_tokens ?? 0,
                cacheCreationTokens: usage.cache_creation_input_tokens,
                cacheReadTokens: usage.cache_read_input_tokens,
                costUsd: cost
              }
            }
          : undefined;
        if (msg.subtype === "success") {
          finalText = msg.result;
          await postLog(sessionId, worker.id, "DONE", "sys");
          if (usagePatch) await postStatus(sessionId, worker.id, usagePatch);
        } else {
          if (usagePatch) await postStatus(sessionId, worker.id, usagePatch);
          throw new Error(msg.subtype);
        }
        finishedNaturally = true;
        wakeInject();
      }
    }
    await postStatus(sessionId, worker.id, { status: "done", result: finalText });
    return finalText;
  } catch (err) {
    if (abortSignal.aborted) {
      await postLog(sessionId, worker.id, "ABORTED by owner", "sys");
      await postStatus(sessionId, worker.id, { status: "aborted" });
      return "(aborted by owner)";
    }
    const message = err instanceof Error ? err.message : String(err);
    await postLog(sessionId, worker.id, `ERROR: ${message}`, "err");
    await postStatus(sessionId, worker.id, { status: "failed", error: message });
    throw err;
  } finally {
    unsubscribe();
  }
}

/**
 * Best-effort: compute additions/deletions between snapshot and current file.
 * Uses `git diff --no-index --numstat` (git is required regardless of repo).
 */
export async function computeFileDiff(
  snapshotAbs: string,
  currentAbs: string
): Promise<{ additions: number; deletions: number }> {
  return new Promise((resolve) => {
    const child = spawn("git", ["diff", "--no-index", "--numstat", snapshotAbs, currentAbs], {
      stdio: ["ignore", "pipe", "ignore"]
    });
    let out = "";
    child.stdout.on("data", (b) => (out += b.toString()));
    child.on("close", () => {
      // numstat: "<add>\t<del>\t<path>" — but for binary files it can be "-\t-\t..."
      const line = out.trim().split("\n")[0] ?? "";
      const parts = line.split(/\s+/);
      const add = parseInt(parts[0] ?? "0", 10);
      const del = parseInt(parts[1] ?? "0", 10);
      resolve({
        additions: Number.isFinite(add) ? add : 0,
        deletions: Number.isFinite(del) ? del : 0
      });
    });
    child.on("error", () => resolve({ additions: 0, deletions: 0 }));
  });
}
