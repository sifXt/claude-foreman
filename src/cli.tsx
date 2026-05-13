#!/usr/bin/env bun
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promises as fs } from "node:fs";
import open from "open";
import { startDaemon, ensureDaemon, daemonIsAlive, DAEMON_URL, renderSessionMarkdown } from "./daemon.ts";
import { planTask, synthesize, validatePlan } from "./planner.ts";
import { runWorker } from "./worker.ts";
import type { Worker, WorkerSpec, OrchestratorPlan, SessionState } from "./types.ts";

function usage() {
  console.error(`foreman — Claude Foreman, multi-agent orchestrator with shared dashboard

usage:
  foreman "<task>"                     plan + run + auto-open dashboard
  foreman daemon                       start the dashboard daemon (foreground)
  foreman --plan plan.json             run a hand-written plan
  foreman --dry "<task>"               plan only, print JSON, do not run
  foreman --retry <session> <worker>   retry one worker from a prior session
  foreman --export <session> [out.md]  export a session as markdown
  foreman --status                     show daemon status

flags:
  --cwd <path>      working directory for workers (default: current)
  --model <name>    model for planner/synthesizer (e.g. opus, sonnet, haiku)
  --no-open         do not auto-open the browser
  --no-web          skip daemon, run with stdout-only output

plan schema (key fields):
  summary           one-line description
  workers[]
    id              unique short id
    title           short label for the dashboard
    prompt          self-contained worker prompt
    model           "haiku" | "sonnet" | "opus" (default sonnet)
    cwd             optional working dir (defaults to --cwd)
    dependsOn       optional ids of upstream workers whose results are
                    injected into this worker's prompt as context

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
  retry?: { sessionId: string; workerId: string };
  exportSession?: { sessionId: string; outPath?: string };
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
    else if (x === "--retry") {
      const sid = argv[++i];
      const wid = argv[++i];
      if (!sid || !wid) usage();
      a.retry = { sessionId: sid, workerId: wid };
    } else if (x === "--export") {
      const sid = argv[++i];
      if (!sid) usage();
      const next = argv[i + 1];
      const outPath = next && !next.startsWith("--") ? argv[++i] : undefined;
      a.exportSession = { sessionId: sid, outPath };
    } else if (x === "-h" || x === "--help") usage();
    else rest.push(x);
  }
  if (
    a.cmd !== "daemon" &&
    !a.plan &&
    !a.status &&
    !a.retry &&
    !a.exportSession &&
    rest.length === 0
  ) {
    usage();
  }
  a.task = rest.join(" ");
  return a;
}

const projectRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const pidPath = path.join(projectRoot, ".daemon.pid");
const daemonLogPath = path.join(projectRoot, ".daemon.log");
const cliScript = path.join(projectRoot, "src", "cli.tsx");
const sessionsRoot = path.join(projectRoot, "sessions");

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

async function loadSessionFromDisk(sessionId: string): Promise<SessionState> {
  const stateFile = path.join(sessionsRoot, sessionId, "state.json");
  const raw = await fs.readFile(stateFile, "utf8");
  return JSON.parse(raw) as SessionState;
}

interface PendingAsk { questionId: string; resolve: (answer: string) => void; }

interface RunPlanOpts {
  plan: OrchestratorPlan;
  cwd: string;
  model?: string;
  web: boolean;
  open: boolean;
  /** existing session to reuse (e.g. for --retry). If omitted, a new one is created. */
  existingSessionId?: string;
  /** if reusing a session, only run these worker ids (rest are skipped). */
  onlyWorkerIds?: Set<string>;
}

/**
 * Run a plan with dependency-aware scheduling.
 *
 * A worker starts only when every worker in its `dependsOn` list has finished with
 * status "done". If an upstream worker fails or is aborted, dependents are marked
 * "blocked" and skipped (without ever running their prompt).
 */
async function runPlan(opts: RunPlanOpts): Promise<void> {
  const { plan, cwd, model, web, open: openBrowser, existingSessionId, onlyWorkerIds } = opts;

  const sessionId = existingSessionId ?? newSessionId();
  const sessionDir = path.join(sessionsRoot, sessionId);
  const snapshotsDir = path.join(sessionDir, "snapshots");
  await fs.mkdir(snapshotsDir, { recursive: true });
  if (!existingSessionId) {
    await fs.writeFile(path.join(sessionDir, "plan.json"), JSON.stringify(plan, null, 2));
  }

  // Build the live worker objects we'll run. If we're reusing a session, only
  // re-spawn the requested workers; others stay as they were on disk.
  const allWorkers: Worker[] = plan.workers.map((w: WorkerSpec) => ({
    ...w,
    cwd: w.cwd ?? cwd,
    status: "pending",
    log: [],
    toolStream: [],
    resolvedModel: w.model ?? "sonnet"
  }));

  if (web) {
    await ensureDaemon(cliScript, daemonLogPath, pidPath);
    if (!existingSessionId) {
      await fetch(`${DAEMON_URL}/api/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: sessionId,
          parentGoal: plan.summary,
          cwd,
          workers: allWorkers
        })
      });
    } else {
      // reset the worker(s) we're about to re-run so the dashboard shows "pending"
      for (const w of allWorkers) {
        if (onlyWorkerIds?.has(w.id)) {
          await fetch(`${DAEMON_URL}/api/sessions/${sessionId}/worker/${w.id}/status`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              status: "pending",
              startedAt: null,
              finishedAt: null,
              error: null,
              result: null,
              usage: null
            })
          });
        }
      }
    }

    if (openBrowser) {
      try { await open(process.env.FOREMAN_DASHBOARD ?? DAEMON_URL); } catch {}
    }
    console.log(`floor view: ${DAEMON_URL}  (session ${sessionId})`);
  }

  // ---- channels ----
  const pendingAsks = new Map<string, PendingAsk>();
  const injectListeners = new Map<string, Set<(text: string) => void>>();
  const subscribeInjects = (workerId: string, cb: (text: string) => void) => {
    if (!injectListeners.has(workerId)) injectListeners.set(workerId, new Set());
    injectListeners.get(workerId)!.add(cb);
    return () => { injectListeners.get(workerId)?.delete(cb); };
  };

  const sessionAbort = new AbortController();
  const workerAborts = new Map<string, AbortController>();
  for (const w of allWorkers) workerAborts.set(w.id, new AbortController());

  let sseAbort: AbortController | null = null;
  if (web) {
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
                if (pending) { pending.resolve(ev.answer); pendingAsks.delete(ev.questionId); }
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
    if (!web) {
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

  // ---- topological scheduler ----
  type Status = "pending" | "running" | "done" | "failed" | "blocked" | "skipped";
  const workerStatus = new Map<string, Status>();
  const workerResults = new Map<string, { title: string; result: string }>();
  const settled = new Map<string, { ok: boolean; value?: string; error?: unknown }>();

  for (const w of allWorkers) {
    if (onlyWorkerIds && !onlyWorkerIds.has(w.id)) {
      // Skip this worker — assume it has previously completed; check disk if needed
      workerStatus.set(w.id, "skipped");
    } else {
      workerStatus.set(w.id, "pending");
    }
  }

  // For retry: pre-load previously completed workers' results from disk so
  // dependents can still receive their context.
  if (existingSessionId) {
    try {
      const persisted = await loadSessionFromDisk(existingSessionId);
      for (const pw of persisted.workers) {
        if (pw.status === "done" && pw.result) {
          workerResults.set(pw.id, { title: pw.title, result: pw.result });
        }
      }
    } catch {}
  }

  const propagateBlocked = () => {
    let changed = true;
    while (changed) {
      changed = false;
      for (const w of allWorkers) {
        if (workerStatus.get(w.id) !== "pending") continue;
        for (const dep of w.dependsOn ?? []) {
          const s = workerStatus.get(dep);
          if (s === "failed" || s === "blocked") {
            workerStatus.set(w.id, "blocked");
            settled.set(w.id, { ok: false, error: new Error(`blocked: upstream "${dep}" did not complete`) });
            if (web) {
              fetch(`${DAEMON_URL}/api/sessions/${sessionId}/worker/${w.id}/status`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ status: "blocked", error: `upstream "${dep}" did not complete` })
              }).catch(() => {});
            }
            changed = true;
            break;
          }
        }
      }
    }
  };

  const canRun = (w: Worker) => {
    for (const dep of w.dependsOn ?? []) {
      const s = workerStatus.get(dep);
      if (s !== "done" && s !== "skipped") return false;
    }
    return true;
  };

  const launchWorker = (w: Worker): Promise<void> => {
    workerStatus.set(w.id, "running");
    const ac = workerAborts.get(w.id)!;
    sessionAbort.signal.addEventListener("abort", () => ac.abort(), { once: true });
    const upstreamResults = new Map<string, { title: string; result: string }>();
    for (const dep of w.dependsOn ?? []) {
      const r = workerResults.get(dep);
      if (r) upstreamResults.set(dep, r);
    }
    return runWorker(
      {
        worker: w,
        sessionId,
        parentGoal: plan.summary,
        sessionSnapshotsDir: snapshotsDir,
        subscribeInjects,
        abortSignal: ac.signal,
        upstreamResults
      },
      { ask: askUser }
    ).then(
      (result) => {
        workerStatus.set(w.id, "done");
        workerResults.set(w.id, { title: w.title, result });
        settled.set(w.id, { ok: true, value: result });
      },
      (err) => {
        workerStatus.set(w.id, "failed");
        settled.set(w.id, { ok: false, error: err });
        propagateBlocked();
      }
    );
  };

  // Drive the scheduler: keep launching workers whose deps are met, until everything is settled.
  propagateBlocked();
  await new Promise<void>((resolveAll) => {
    const inFlight = new Set<string>();
    const tick = () => {
      for (const w of allWorkers) {
        if (workerStatus.get(w.id) !== "pending") continue;
        if (inFlight.has(w.id)) continue;
        if (canRun(w)) {
          inFlight.add(w.id);
          launchWorker(w).finally(() => {
            inFlight.delete(w.id);
            if (allWorkers.every((x) => workerStatus.get(x.id) !== "pending" && workerStatus.get(x.id) !== "running")) {
              resolveAll();
            } else {
              tick();
            }
          });
        }
      }
      if (allWorkers.every((x) => workerStatus.get(x.id) !== "pending" && workerStatus.get(x.id) !== "running")) {
        resolveAll();
      }
    };
    tick();
  });

  // ---- synthesis ----
  const reports = allWorkers
    .filter((w) => workerStatus.get(w.id) !== "skipped")
    .map((w) => {
      const s = settled.get(w.id);
      const status = workerStatus.get(w.id) ?? "pending";
      if (s?.ok) return { id: w.id, title: w.title, status: "done", result: s.value };
      return {
        id: w.id, title: w.title, status,
        error: s?.error instanceof Error ? s.error.message : String(s?.error ?? "(no error)")
      };
    });

  const allOk = reports.every((r) => r.status === "done");
  const wasAborted = sessionAbort.signal.aborted;
  let finalSummary = "";
  if (wasAborted) {
    finalSummary = "Session aborted by owner. Partial worker reports above.";
  } else if (reports.length === 0) {
    finalSummary = "Nothing to synthesize.";
  } else {
    try {
      finalSummary = await synthesize(plan.summary, reports, cwd, model);
    } catch (err) {
      finalSummary = `synthesis failed: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  await fs.writeFile(path.join(sessionDir, "summary.md"), finalSummary);

  if (web) {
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
  if (web) console.log(`floor view: ${DAEMON_URL}`);

  sseAbort?.abort();
}

async function cmdRun(args: Args) {
  let plan: OrchestratorPlan;
  if (args.plan) {
    const raw = await fs.readFile(args.plan, "utf8");
    plan = validatePlan(JSON.parse(raw));
  } else {
    process.stdout.write("planning…\n");
    plan = await planTask(args.task!, args.cwd, args.model);
  }

  if (args.dry) {
    console.log(JSON.stringify(plan, null, 2));
    return;
  }

  await runPlan({
    plan,
    cwd: args.cwd,
    model: args.model,
    web: args.web,
    open: args.open
  });
}

async function cmdRetry(args: Args) {
  const { sessionId, workerId } = args.retry!;
  const session = await loadSessionFromDisk(sessionId);
  const planPath = path.join(sessionsRoot, sessionId, "plan.json");
  const planRaw = await fs.readFile(planPath, "utf8");
  const plan = validatePlan(JSON.parse(planRaw));
  if (!plan.workers.some((w) => w.id === workerId)) {
    console.error(`worker "${workerId}" not in plan`);
    process.exit(1);
  }
  console.log(`retrying worker ${workerId} in session ${sessionId}…`);
  await runPlan({
    plan,
    cwd: session.cwd,
    model: args.model,
    web: args.web,
    open: false, // dashboard likely already open
    existingSessionId: sessionId,
    onlyWorkerIds: new Set([workerId])
  });
}

async function cmdExport(args: Args) {
  const { sessionId, outPath } = args.exportSession!;
  const session = await loadSessionFromDisk(sessionId);
  const md = renderSessionMarkdown(session);
  if (outPath) {
    await fs.writeFile(outPath, md);
    console.log(`wrote ${outPath}`);
  } else {
    process.stdout.write(md);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.cmd === "daemon") return cmdDaemon(args.inline);
  if (args.status) return cmdStatus();
  if (args.retry) return cmdRetry(args);
  if (args.exportSession) return cmdExport(args);
  return cmdRun(args);
}

main().catch((err) => {
  console.error("foreman error:", err);
  process.exit(1);
});
