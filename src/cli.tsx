#!/usr/bin/env bun
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promises as fs } from "node:fs";
import open from "open";
import { startDaemon, ensureDaemon, daemonIsAlive, DAEMON_URL } from "./daemon.ts";
import { planTask, synthesize } from "./planner.ts";
import { runWorker } from "./worker.ts";
import type { Worker, WorkerSpec, OrchestratorPlan } from "./types.ts";

function usage() {
  console.error(`foreman — Claude Foreman, multi-agent orchestrator with shared dashboard

usage:
  foreman "<task>"                # plan + run + auto-open dashboard
  foreman daemon                  # start the dashboard daemon (foreground)
  foreman daemon --inline         # internal: spawned by the CLI in background
  foreman --plan plan.json        # run a hand-written plan
  foreman --dry "<task>"          # plan only, print JSON, do not run
  foreman --status                # show daemon status

flags:
  --cwd <path>      working directory for workers (default: current)
  --model <name>    model for planner/synthesizer (e.g. opus, sonnet, haiku)
  --no-open         do not auto-open the browser
  --no-web          skip daemon, run with stdout-only output

env:
  ANTHROPIC_API_KEY optional. If unset, the SDK falls back to your Claude Code login.
  FOREMAN_DASHBOARD if set, browser will auto-open this URL instead of the default.
`);
  process.exit(1);
}

interface Args {
  cmd?: "daemon" | "run";
  task?: string;
  plan?: string;
  dry: boolean;
  cwd: string;
  model?: string;
  open: boolean;
  web: boolean;
  inline: boolean;
  status: boolean;
}

function parseArgs(argv: string[]): Args {
  const a: Args = { dry: false, cwd: process.cwd(), open: true, web: true, inline: false, status: false };
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    if (x === "daemon") a.cmd = "daemon";
    else if (x === "--plan") a.plan = argv[++i];
    else if (x === "--dry") a.dry = true;
    else if (x === "--cwd") a.cwd = path.resolve(argv[++i]);
    else if (x === "--model") a.model = argv[++i];
    else if (x === "--no-open") a.open = false;
    else if (x === "--no-web") a.web = false;
    else if (x === "--inline") a.inline = true;
    else if (x === "--status") a.status = true;
    else if (x === "-h" || x === "--help") usage();
    else rest.push(x);
  }
  if (a.cmd !== "daemon" && !a.plan && !a.status && rest.length === 0) usage();
  a.task = rest.join(" ");
  return a;
}

const projectRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const pidPath = path.join(projectRoot, ".daemon.pid");
const daemonLogPath = path.join(projectRoot, ".daemon.log");
const cliScript = path.join(projectRoot, "src", "cli.tsx");

async function cmdDaemon(inline: boolean) {
  if (await daemonIsAlive()) {
    console.error(`daemon already running at ${DAEMON_URL}`);
    process.exit(0);
  }
  await startDaemon();
  if (inline) {
    return new Promise<void>(() => {});
  }
  console.log(`foreman daemon listening at ${DAEMON_URL}`);
  return new Promise<void>(() => {});
}

async function cmdStatus() {
  const alive = await daemonIsAlive();
  if (!alive) {
    console.log("daemon: not running");
    return;
  }
  const r = await fetch(`${DAEMON_URL}/health`);
  const j = await r.json();
  console.log(`daemon: running at ${DAEMON_URL}, sessions=${j.sessions}`);
}

function newSessionId() {
  const t = new Date();
  const stamp = t.toISOString().replace(/[:.]/g, "-");
  return `s-${stamp}-${Math.random().toString(36).slice(2, 6)}`;
}

interface PendingAsk { questionId: string; resolve: (answer: string) => void; }

async function cmdRun(args: Args) {
  let plan: OrchestratorPlan;
  if (args.plan) {
    const raw = await fs.readFile(args.plan, "utf8");
    plan = JSON.parse(raw);
  } else {
    process.stdout.write("planning…\n");
    plan = await planTask(args.task!, args.cwd, args.model);
  }

  if (args.dry) {
    console.log(JSON.stringify(plan, null, 2));
    return;
  }

  const sessionId = newSessionId();
  const sessionDir = path.join(projectRoot, "sessions", sessionId);
  const snapshotsDir = path.join(sessionDir, "snapshots");
  await fs.mkdir(snapshotsDir, { recursive: true });
  await fs.writeFile(path.join(sessionDir, "plan.json"), JSON.stringify(plan, null, 2));

  const workers: Worker[] = plan.workers.map((w: WorkerSpec) => ({
    ...w,
    cwd: w.cwd ?? args.cwd,
    status: "pending",
    log: [],
    toolStream: [],
    resolvedModel: w.model ?? "sonnet"
  }));

  if (args.web) {
    await ensureDaemon(cliScript, daemonLogPath, pidPath);
    await fetch(`${DAEMON_URL}/api/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: sessionId,
        parentGoal: plan.summary || args.task!,
        cwd: args.cwd,
        workers
      })
    });

    if (args.open) {
      try { await open(process.env.FOREMAN_DASHBOARD ?? DAEMON_URL); } catch {}
    }
    console.log(`floor view: ${DAEMON_URL}  (session ${sessionId})`);
  }

  // ---- channels ----
  const pendingAsks = new Map<string, PendingAsk>();
  // workerId -> set of inject callbacks
  const injectListeners = new Map<string, Set<(text: string) => void>>();
  const subscribeInjects = (workerId: string, cb: (text: string) => void) => {
    if (!injectListeners.has(workerId)) injectListeners.set(workerId, new Set());
    injectListeners.get(workerId)!.add(cb);
    return () => {
      injectListeners.get(workerId)?.delete(cb);
    };
  };

  const sessionAbort = new AbortController();
  const workerAborts = new Map<string, AbortController>();
  for (const w of workers) workerAborts.set(w.id, new AbortController());

  let sseAbort: AbortController | null = null;

  if (args.web) {
    sseAbort = new AbortController();
    (async () => {
      try {
        const r = await fetch(`${DAEMON_URL}/api/sessions/${sessionId}/incoming`, { signal: sseAbort!.signal });
        const reader = r.body!.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let idx;
          while ((idx = buf.indexOf("\n\n")) !== -1) {
            const chunk = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            const line = chunk.split("\n").find((l) => l.startsWith("data: "));
            if (!line) continue;
            try {
              const ev = JSON.parse(line.slice(6));
              if (ev.type === "answer") {
                const pending = pendingAsks.get(ev.questionId);
                if (pending) {
                  pending.resolve(ev.answer);
                  pendingAsks.delete(ev.questionId);
                }
              } else if (ev.type === "inject") {
                const cbs = injectListeners.get(ev.workerId);
                cbs?.forEach((cb) => cb(ev.message));
              } else if (ev.type === "abort") {
                if (ev.workerId) {
                  workerAborts.get(ev.workerId)?.abort();
                } else {
                  sessionAbort.abort();
                  for (const ac of workerAborts.values()) ac.abort();
                }
              }
            } catch {}
          }
        }
      } catch {}
    })();
  }

  const askUser = async (workerId: string, question: string): Promise<string> => {
    if (!args.web) {
      process.stdout.write(`\n[${workerId}] ${question}\n→ `);
      return new Promise((resolve) => {
        process.stdin.once("data", (b) => resolve(b.toString().trim()));
      });
    }
    const r = await fetch(`${DAEMON_URL}/api/sessions/${sessionId}/question`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workerId, question })
    });
    const { questionId } = (await r.json()) as { questionId: string };
    return new Promise((resolve) => {
      pendingAsks.set(questionId, { questionId, resolve });
    });
  };

  const results = await Promise.allSettled(
    workers.map((w) => {
      const ac = workerAborts.get(w.id)!;
      // chain session-wide abort onto each worker
      sessionAbort.signal.addEventListener("abort", () => ac.abort(), { once: true });
      return runWorker(
        {
          worker: w,
          sessionId,
          parentGoal: plan.summary || args.task!,
          sessionSnapshotsDir: snapshotsDir,
          subscribeInjects,
          abortSignal: ac.signal
        },
        { ask: askUser }
      );
    })
  );

  const reports = workers.map((w, i) => {
    const r = results[i];
    if (r.status === "fulfilled") {
      return { id: w.id, title: w.title, status: "done", result: r.value };
    }
    return {
      id: w.id, title: w.title, status: "failed",
      error: r.reason instanceof Error ? r.reason.message : String(r.reason)
    };
  });

  const allOk = results.every((r) => r.status === "fulfilled");
  const wasAborted = sessionAbort.signal.aborted;
  let finalSummary = "";
  if (wasAborted) {
    finalSummary = "Session aborted by owner. Partial worker reports above.";
  } else {
    try {
      finalSummary = await synthesize(plan.summary || args.task!, reports, args.cwd, args.model);
    } catch (err) {
      finalSummary = `synthesis failed: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  await fs.writeFile(path.join(sessionDir, "summary.md"), finalSummary);

  if (args.web) {
    await fetch(`${DAEMON_URL}/api/sessions/${sessionId}/finish`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        finalSummary,
        status: wasAborted ? "aborted" : (allOk ? "done" : "failed")
      })
    });
  }

  console.log("\n=== final summary ===\n" + finalSummary);
  console.log(`\nsession: ${sessionDir}`);
  if (args.web) console.log(`floor view: ${DAEMON_URL}`);

  sseAbort?.abort();
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.cmd === "daemon") return cmdDaemon(args.inline);
  if (args.status) return cmdStatus();
  return cmdRun(args);
}

main().catch((err) => {
  console.error("foreman error:", err);
  process.exit(1);
});
