import express from "express";
import path from "node:path";
import { promises as fs } from "node:fs";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import type {
  SessionState,
  Worker,
  PendingQuestion,
  LogEntry,
  ToolEvent,
  FileChange
} from "./types.ts";

export const DAEMON_PORT = 7777;
export const DAEMON_URL = `http://127.0.0.1:${DAEMON_PORT}`;

const projectRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SESSIONS_ROOT = path.join(projectRoot, "sessions");

type SSEClient = { id: string; res: express.Response };

interface DaemonState {
  sessions: Map<string, SessionState>;
  browserClients: SSEClient[];
  cliClients: Map<string, SSEClient[]>;
}

function broadcastToBrowsers(state: DaemonState, payload: unknown) {
  const data = `data: ${JSON.stringify(payload)}\n\n`;
  for (const client of state.browserClients) {
    try { client.res.write(data); } catch {}
  }
}

function broadcastToCli(state: DaemonState, sessionId: string, payload: unknown) {
  const clients = state.cliClients.get(sessionId);
  if (!clients) return;
  const data = `data: ${JSON.stringify(payload)}\n\n`;
  for (const client of clients) {
    try { client.res.write(data); } catch {}
  }
}

async function sessionDir(sessionId: string): Promise<string> {
  const dir = path.join(SESSIONS_ROOT, sessionId);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

/** Append-only event log per session for daemon-restart resilience. */
async function appendEvent(sessionId: string, event: unknown): Promise<void> {
  try {
    const dir = await sessionDir(sessionId);
    await fs.appendFile(path.join(dir, "events.jsonl"), JSON.stringify(event) + "\n");
  } catch {}
}

async function persistSession(session: SessionState): Promise<void> {
  try {
    const dir = await sessionDir(session.id);
    await fs.writeFile(path.join(dir, "state.json"), JSON.stringify(session, null, 2));
  } catch {}
}

/**
 * Debounced persistence — coalesces rapid writes (every log line, every status patch)
 * into at most one disk write per session per ~500ms. Keeps daemon responsive under load.
 */
const persistTimers = new Map<string, NodeJS.Timeout>();
function schedulePersist(session: SessionState, delayMs = 500): void {
  const existing = persistTimers.get(session.id);
  if (existing) clearTimeout(existing);
  const t = setTimeout(() => {
    persistTimers.delete(session.id);
    persistSession(session).catch(() => {});
  }, delayMs);
  persistTimers.set(session.id, t);
}
function flushPersist(session: SessionState): Promise<void> {
  const existing = persistTimers.get(session.id);
  if (existing) {
    clearTimeout(existing);
    persistTimers.delete(session.id);
  }
  return persistSession(session);
}

async function loadPersistedSessions(): Promise<SessionState[]> {
  try {
    const entries = await fs.readdir(SESSIONS_ROOT, { withFileTypes: true });
    const out: SessionState[] = [];
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const stateFile = path.join(SESSIONS_ROOT, e.name, "state.json");
      try {
        const raw = await fs.readFile(stateFile, "utf8");
        const s = JSON.parse(raw) as SessionState;
        // Mark any "running" sessions as aborted on daemon restart — the workers are gone.
        if (s.status === "running" || s.status === "planning") {
          s.status = "aborted";
          s.workers = s.workers.map((w) =>
            w.status === "running" || w.status === "needs_input" || w.status === "pending"
              ? { ...w, status: "aborted" as const }
              : w
          );
        }
        out.push(s);
      } catch {}
    }
    return out;
  } catch {
    return [];
  }
}

function fmtCost(usd: number | undefined): string {
  if (!usd || !Number.isFinite(usd)) return "—";
  return usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(3)}`;
}

function fmtTokens(n: number | undefined): string {
  if (!n) return "0";
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}

/** Render a session as a self-contained markdown report. */
export function renderSessionMarkdown(session: SessionState): string {
  const lines: string[] = [];
  lines.push(`# ${session.parentGoal || session.id}`);
  lines.push("");
  lines.push(`- **Session:** \`${session.id}\``);
  lines.push(`- **Status:** ${session.status}`);
  lines.push(`- **Working directory:** \`${session.cwd}\``);
  lines.push(`- **Started:** ${new Date(session.startedAt).toISOString()}`);
  if (session.finishedAt) {
    lines.push(`- **Finished:** ${new Date(session.finishedAt).toISOString()}`);
    lines.push(`- **Duration:** ${Math.round((session.finishedAt - session.startedAt) / 1000)}s`);
  }
  const totalCost = session.workers.reduce((n, w) => n + (w.usage?.costUsd ?? 0), 0);
  const totalIn = session.workers.reduce((n, w) => n + (w.usage?.inputTokens ?? 0), 0);
  const totalOut = session.workers.reduce((n, w) => n + (w.usage?.outputTokens ?? 0), 0);
  if (totalCost > 0) {
    lines.push(`- **Total cost:** ${fmtCost(totalCost)} (${fmtTokens(totalIn)} in / ${fmtTokens(totalOut)} out)`);
  }
  lines.push("");

  if (session.finalSummary) {
    lines.push("## Final summary");
    lines.push("");
    lines.push(session.finalSummary);
    lines.push("");
  }

  lines.push("## Workers");
  lines.push("");
  for (const w of session.workers) {
    lines.push(`### ${w.id} — ${w.title}`);
    const meta: string[] = [];
    meta.push(`status: \`${w.status}\``);
    if (w.resolvedModel) meta.push(`model: \`${w.resolvedModel}\``);
    if (w.dependsOn?.length) meta.push(`depends on: ${w.dependsOn.map((d) => `\`${d}\``).join(", ")}`);
    if (w.usage) meta.push(`cost: ${fmtCost(w.usage.costUsd)} (${fmtTokens(w.usage.inputTokens)}↑ / ${fmtTokens(w.usage.outputTokens)}↓)`);
    if (w.startedAt && w.finishedAt) meta.push(`took: ${Math.round((w.finishedAt - w.startedAt) / 1000)}s`);
    lines.push(meta.join(" · "));
    lines.push("");
    lines.push("**Prompt:**");
    lines.push("");
    lines.push("```");
    lines.push(w.prompt);
    lines.push("```");
    lines.push("");
    if (w.result) {
      lines.push("**Report:**");
      lines.push("");
      lines.push(w.result);
      lines.push("");
    }
    if (w.error) {
      lines.push("**Error:** " + w.error);
      lines.push("");
    }
  }

  const files = (session.files ?? []).filter((f) => !f.reverted);
  if (files.length > 0) {
    lines.push("## Files changed");
    lines.push("");
    lines.push("| File | +adds | -dels | Workers | Conflict |");
    lines.push("|------|-------|-------|---------|----------|");
    for (const f of files) {
      lines.push(`| \`${f.path}\` | +${f.additions} | -${f.deletions} | ${(f.workers ?? []).join(", ")} | ${f.conflict ? "⚠ yes" : ""} |`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

async function filesAreEqual(a: string, b: string): Promise<boolean> {
  try {
    const [ba, bb] = await Promise.all([fs.readFile(a), fs.readFile(b)]);
    return ba.equals(bb);
  } catch {
    return false;
  }
}

async function computeNumStat(snapshotAbs: string, currentAbs: string): Promise<{ additions: number; deletions: number }> {
  // If the snapshot is identical to the current file the snapshot was taken
  // post-write (new file). Diff against /dev/null to show all lines as additions.
  const useDevNull = await filesAreEqual(snapshotAbs, currentAbs);
  const base = useDevNull ? "/dev/null" : snapshotAbs;
  return new Promise((resolve) => {
    const child = spawn("git", ["diff", "--no-index", "--numstat", base, currentAbs], {
      stdio: ["ignore", "pipe", "ignore"]
    });
    let out = "";
    child.stdout.on("data", (b: Buffer) => (out += b.toString()));
    child.on("close", () => {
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

export function startDaemon(): Promise<void> {
  return new Promise(async (resolve, reject) => {
    const app = express();
    app.use(express.json({ limit: "4mb" }));

    const state: DaemonState = {
      sessions: new Map(),
      browserClients: [],
      cliClients: new Map()
    };

    // Hydrate prior sessions on startup.
    const persisted = await loadPersistedSessions();
    for (const s of persisted) state.sessions.set(s.id, s);

    app.get("/health", (_req, res) => res.json({ ok: true, sessions: state.sessions.size }));

    const publicDir = path.join(projectRoot, "public");
    app.use(express.static(publicDir));

    app.get("/api/sessions", (_req, res) => {
      res.json(Array.from(state.sessions.values()));
    });

    app.get("/api/sessions/:id", (req, res) => {
      const session = state.sessions.get(req.params.id);
      if (!session) return res.status(404).json({ error: "not found" });
      res.json(session);
    });

    app.delete("/api/sessions/:id", async (req, res) => {
      const session = state.sessions.get(req.params.id);
      if (!session) return res.status(404).end();
      state.sessions.delete(req.params.id);
      const existing = persistTimers.get(req.params.id);
      if (existing) { clearTimeout(existing); persistTimers.delete(req.params.id); }
      broadcastToBrowsers(state, { type: "session_removed", sessionId: req.params.id });
      try {
        await fs.rm(path.join(SESSIONS_ROOT, req.params.id), { recursive: true, force: true });
      } catch {}
      res.json({ ok: true });
    });

    // ---- SSE: browser stream ----
    app.get("/api/stream", (req, res) => {
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Connection", "keep-alive");
      res.flushHeaders();
      res.write(`data: ${JSON.stringify({ type: "snapshot", sessions: Array.from(state.sessions.values()) })}\n\n`);
      const client: SSEClient = { id: Math.random().toString(36).slice(2), res };
      state.browserClients.push(client);
      req.on("close", () => {
        state.browserClients = state.browserClients.filter((c) => c.id !== client.id);
      });
    });

    // ---- session create ----
    app.post("/api/sessions", async (req, res) => {
      const { id, parentGoal, cwd, workers } = req.body as {
        id: string; parentGoal: string; cwd: string; workers: Worker[];
      };
      const session: SessionState = {
        id, parentGoal, cwd,
        startedAt: Date.now(),
        status: "running",
        workers,
        questions: [],
        files: []
      };
      state.sessions.set(id, session);
      await flushPersist(session);
      broadcastToBrowsers(state, { type: "session_created", session });
      res.json({ ok: true });
    });

    // ---- worker log ----
    app.post("/api/sessions/:id/worker/:wid/log", async (req, res) => {
      const session = state.sessions.get(req.params.id);
      if (!session) return res.status(404).end();
      const worker = session.workers.find((w) => w.id === req.params.wid);
      if (!worker) return res.status(404).end();
      const entry: LogEntry = {
        ts: Date.now(),
        text: String(req.body.text ?? "").slice(0, 4000),
        kind: typeof req.body.kind === "string" ? req.body.kind : undefined
      };
      worker.log.push(entry);
      worker.lastActivityAt = entry.ts;
      // cap in-memory log
      if (worker.log.length > 500) worker.log.splice(0, worker.log.length - 500);
      broadcastToBrowsers(state, {
        type: "worker_log",
        sessionId: session.id,
        workerId: worker.id,
        entry
      });
      appendEvent(session.id, { type: "worker_log", workerId: worker.id, entry });
      res.json({ ok: true });
    });

    // ---- worker tool stream ----
    app.post("/api/sessions/:id/worker/:wid/tool", async (req, res) => {
      const session = state.sessions.get(req.params.id);
      if (!session) return res.status(404).end();
      const worker = session.workers.find((w) => w.id === req.params.wid);
      if (!worker) return res.status(404).end();
      const event: ToolEvent = {
        ts: Date.now(),
        name: String(req.body.name ?? "").slice(0, 60),
        summary: String(req.body.summary ?? "").slice(0, 200)
      };
      worker.toolStream = worker.toolStream ?? [];
      worker.toolStream.push(event);
      if (worker.toolStream.length > 200) worker.toolStream.splice(0, worker.toolStream.length - 200);
      worker.lastActivityAt = event.ts;
      broadcastToBrowsers(state, {
        type: "worker_tool",
        sessionId: session.id,
        workerId: worker.id,
        event
      });
      appendEvent(session.id, { type: "worker_tool", workerId: worker.id, event });
      res.json({ ok: true });
    });

    // ---- worker status patch ----
    app.post("/api/sessions/:id/worker/:wid/status", async (req, res) => {
      const session = state.sessions.get(req.params.id);
      if (!session) return res.status(404).end();
      const worker = session.workers.find((w) => w.id === req.params.wid);
      if (!worker) return res.status(404).end();
      const patch = req.body as Partial<Worker>;
      Object.assign(worker, patch);
      // Timestamps are set server-side so they are authoritative and included in broadcast.
      if (patch.status === "running" && !worker.startedAt) worker.startedAt = Date.now();
      if (
        (patch.status === "done" || patch.status === "failed" || patch.status === "aborted") &&
        !worker.finishedAt
      ) {
        worker.finishedAt = Date.now();
      }
      worker.lastActivityAt = Date.now();
      const broadcastPatch: Partial<Worker> = {
        ...patch,
        startedAt: worker.startedAt,
        finishedAt: worker.finishedAt,
        lastActivityAt: worker.lastActivityAt
      };
      broadcastToBrowsers(state, {
        type: "worker_updated",
        sessionId: session.id,
        workerId: worker.id,
        patch: broadcastPatch
      });
      appendEvent(session.id, { type: "worker_updated", workerId: worker.id, patch });
      schedulePersist(session);
      res.json({ ok: true });
    });

    // ---- pending question ----
    app.post("/api/sessions/:id/question", async (req, res) => {
      const session = state.sessions.get(req.params.id);
      if (!session) return res.status(404).end();
      const q: PendingQuestion = {
        id: Math.random().toString(36).slice(2, 10),
        workerId: req.body.workerId,
        question: req.body.question,
        createdAt: Date.now()
      };
      session.questions.push(q);
      broadcastToBrowsers(state, { type: "question_added", sessionId: session.id, question: q });
      appendEvent(session.id, { type: "question_added", question: q });
      res.json({ questionId: q.id });
    });

    // CLI subscribes for: answer events, inject events, abort events
    app.get("/api/sessions/:id/incoming", (req, res) => {
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Connection", "keep-alive");
      res.flushHeaders();
      const sid = req.params.id;
      if (!state.cliClients.has(sid)) state.cliClients.set(sid, []);
      const client: SSEClient = { id: Math.random().toString(36).slice(2), res };
      state.cliClients.get(sid)!.push(client);
      req.on("close", () => {
        const arr = state.cliClients.get(sid);
        if (!arr) return;
        state.cliClients.set(sid, arr.filter((c) => c.id !== client.id));
      });
    });

    app.post("/api/sessions/:id/answer", (req, res) => {
      const session = state.sessions.get(req.params.id);
      if (!session) return res.status(404).end();
      const { questionId, answer } = req.body as { questionId: string; answer: string };
      const idx = session.questions.findIndex((q) => q.id === questionId);
      if (idx === -1) return res.status(404).end();
      session.questions.splice(idx, 1);
      broadcastToBrowsers(state, {
        type: "question_answered",
        sessionId: session.id,
        questionId,
        answer
      });
      broadcastToCli(state, session.id, { type: "answer", questionId, answer });
      res.json({ ok: true });
    });

    // ---- owner injects a mid-flight prompt to one worker ----
    app.post("/api/sessions/:id/inject", (req, res) => {
      const session = state.sessions.get(req.params.id);
      if (!session) return res.status(404).end();
      const { workerId, message } = req.body as { workerId: string; message: string };
      if (!message || !workerId) return res.status(400).json({ error: "workerId and message required" });
      broadcastToCli(state, session.id, { type: "inject", workerId, message });
      // also surface in browser log
      const worker = session.workers.find((w) => w.id === workerId);
      if (worker) {
        const entry: LogEntry = { ts: Date.now(), text: `OWNER → ${message}`, kind: "inject" };
        worker.log.push(entry);
        broadcastToBrowsers(state, {
          type: "worker_log", sessionId: session.id, workerId, entry
        });
      }
      res.json({ ok: true });
    });

    // ---- owner aborts a session (or a single worker) ----
    app.post("/api/sessions/:id/abort", (req, res) => {
      const session = state.sessions.get(req.params.id);
      if (!session) return res.status(404).end();
      const { workerId } = (req.body ?? {}) as { workerId?: string };
      broadcastToCli(state, session.id, { type: "abort", workerId: workerId ?? null });
      res.json({ ok: true });
    });

    // ---- file change registration (from worker.ts canUseTool hook) ----
    app.post("/api/sessions/:id/file-change", async (req, res) => {
      const session = state.sessions.get(req.params.id);
      if (!session) return res.status(404).end();
      const { workerId, path: relPath, snapshotAbs, cwd } = req.body as {
        workerId: string; path: string; snapshotAbs: string; cwd: string;
      };
      session.files = session.files ?? [];
      let entry = session.files.find((f) => f.path === relPath);
      if (!entry) {
        entry = {
          path: relPath, workers: [workerId], additions: 0, deletions: 0,
          snapshotAbs, lastChangedAt: Date.now()
        };
        session.files.push(entry);
      } else {
        if (!entry.workers.includes(workerId)) entry.workers.push(workerId);
        entry.lastChangedAt = Date.now();
      }
      // compute live numstat (best effort, async)
      const currentAbs = path.isAbsolute(relPath) ? relPath : path.join(cwd, relPath);
      try {
        const stat = await computeNumStat(snapshotAbs, currentAbs);
        entry.additions = stat.additions;
        entry.deletions = stat.deletions;
      } catch {}
      // conflict = 2+ distinct workers wrote this file
      entry.conflict = (entry.workers?.length ?? 0) >= 2;
      broadcastToBrowsers(state, { type: "file_changed", sessionId: session.id, file: entry });
      appendEvent(session.id, { type: "file_changed", file: entry });
      schedulePersist(session);
      res.json({ ok: true });
    });

    // ---- recompute file stats on demand (after edits keep happening) ----
    app.post("/api/sessions/:id/files/refresh", async (req, res) => {
      const session = state.sessions.get(req.params.id);
      if (!session) return res.status(404).end();
      for (const f of session.files ?? []) {
        if (!f.snapshotAbs) continue;
        const currentAbs = path.isAbsolute(f.path) ? f.path : path.join(session.cwd, f.path);
        try {
          const stat = await computeNumStat(f.snapshotAbs, currentAbs);
          f.additions = stat.additions;
          f.deletions = stat.deletions;
        } catch {}
        broadcastToBrowsers(state, { type: "file_changed", sessionId: session.id, file: f });
      }
      schedulePersist(session);
      res.json({ ok: true });
    });

    // ---- undo a single file (or all if no path provided) ----
    app.post("/api/sessions/:id/files/undo", async (req, res) => {
      const session = state.sessions.get(req.params.id);
      if (!session) return res.status(404).end();
      const { path: relPath } = (req.body ?? {}) as { path?: string };
      const targets = relPath
        ? (session.files ?? []).filter((f) => f.path === relPath)
        : (session.files ?? []).slice();
      let restored = 0;
      for (const f of targets) {
        if (!f.snapshotAbs) continue;
        const currentAbs = path.isAbsolute(f.path) ? f.path : path.join(session.cwd, f.path);
        try {
          const isNew = f.snapshotAbs.endsWith(".__new__") ||
                        await filesAreEqual(f.snapshotAbs, currentAbs);
          if (isNew) {
            // File was created by the worker (snapshot == current or empty sentinel).
            // Undo = delete the file.
            await fs.rm(currentAbs, { force: true });
          } else {
            // File was edited — restore pre-edit snapshot content.
            const buf = await fs.readFile(f.snapshotAbs);
            await fs.mkdir(path.dirname(currentAbs), { recursive: true });
            await fs.writeFile(currentAbs, buf);
          }
          f.reverted = true;
          f.additions = 0;
          f.deletions = 0;
          restored++;
          broadcastToBrowsers(state, { type: "file_reverted", sessionId: session.id, path: f.path });
        } catch (err) {
          // best effort
        }
      }
      schedulePersist(session);
      res.json({ ok: true, restored });
    });

    // ---- finish (synthesis from CLI) ----
    app.post("/api/sessions/:id/finish", async (req, res) => {
      const session = state.sessions.get(req.params.id);
      if (!session) return res.status(404).end();
      const { finalSummary, status } = req.body as { finalSummary: string; status: SessionState["status"] };
      session.finalSummary = finalSummary;
      session.status = status;
      session.finishedAt = Date.now();
      broadcastToBrowsers(state, {
        type: "session_updated",
        sessionId: session.id,
        patch: { finalSummary, status, finishedAt: session.finishedAt }
      });
      await flushPersist(session);
      res.json({ ok: true });
    });

    // ---- retry a single worker (spawns a fresh foreman CLI process) ----
    app.post("/api/sessions/:id/worker/:wid/retry", async (req, res) => {
      const session = state.sessions.get(req.params.id);
      if (!session) return res.status(404).end();
      const worker = session.workers.find((w) => w.id === req.params.wid);
      if (!worker) return res.status(404).end();
      const cliPath = path.join(projectRoot, "src", "cli.tsx");
      const child = spawn("bun", ["run", cliPath, "--retry", session.id, worker.id], {
        detached: true,
        stdio: "ignore",
        env: process.env
      });
      child.unref();
      res.json({ ok: true, pid: child.pid });
    });

    // ---- export session as markdown ----
    app.get("/api/sessions/:id/export", async (req, res) => {
      const session = state.sessions.get(req.params.id);
      if (!session) return res.status(404).end();
      const md = renderSessionMarkdown(session);
      res.setHeader("Content-Type", "text/markdown; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="${session.id}.md"`);
      res.send(md);
    });

    // ---- shutdown the daemon (called by Exit button) ----
    app.post("/api/shutdown", (_req, res) => {
      // First abort any running sessions so CLIs can exit cleanly.
      for (const s of state.sessions.values()) {
        if (s.status === "running") broadcastToCli(state, s.id, { type: "abort", workerId: null });
      }
      res.json({ ok: true });
      // Give clients a moment to receive the abort, then exit.
      setTimeout(() => process.exit(0), 300);
    });

    const server = app.listen(DAEMON_PORT, "127.0.0.1", () => resolve());
    server.on("error", (err) => reject(err));
  });
}

export async function daemonIsAlive(): Promise<boolean> {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 600);
    const r = await fetch(`${DAEMON_URL}/health`, { signal: ctrl.signal });
    clearTimeout(t);
    return r.ok;
  } catch {
    return false;
  }
}

export async function ensureDaemon(scriptPath: string, daemonLogPath: string, pidPath: string): Promise<void> {
  if (await daemonIsAlive()) return;
  const out = await fs.open(daemonLogPath, "a");
  const child = spawn("bun", ["run", scriptPath, "daemon", "--inline"], {
    detached: true,
    stdio: ["ignore", out.fd, out.fd],
    env: process.env
  });
  child.unref();
  await fs.writeFile(pidPath, String(child.pid));
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 200));
    if (await daemonIsAlive()) {
      await out.close();
      return;
    }
  }
  await out.close();
  throw new Error("daemon failed to start within 6s — check .daemon.log");
}
