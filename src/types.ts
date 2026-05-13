export type WorkerStatus =
  | "pending"
  | "running"
  | "needs_input"
  | "done"
  | "failed"
  | "aborted"
  | "blocked";

export type ModelChoice = "opus" | "sonnet" | "haiku" | string;

export interface WorkerSpec {
  id: string;
  title: string;
  prompt: string;
  cwd?: string;
  model?: ModelChoice;
  /** worker ids that must complete (status="done") before this worker starts. Their final reports are injected as context. */
  dependsOn?: string[];
}

export interface WorkerUsage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens?: number;
  cacheReadTokens?: number;
  costUsd: number;
}

export interface Worker extends WorkerSpec {
  status: WorkerStatus;
  log: LogEntry[];
  toolStream: ToolEvent[];
  result?: string;
  error?: string;
  startedAt?: number;
  finishedAt?: number;
  /** last activity timestamp — for stalled-worker detection on the dashboard */
  lastActivityAt?: number;
  /** model resolved for this worker (after defaults) */
  resolvedModel?: string;
  /** token usage and cost (populated when worker finishes) */
  usage?: WorkerUsage;
}

export interface LogEntry {
  ts: number;
  text: string;
  /** rough kind: assist | tool | err | sys | ask | answer | inject */
  kind?: string;
}

export interface ToolEvent {
  ts: number;
  name: string;
  /** short, single-line summary of tool args (file path, command head, etc.) */
  summary: string;
}

export interface OrchestratorPlan {
  summary: string;
  workers: WorkerSpec[];
}

export interface PendingQuestion {
  id: string;
  workerId: string;
  question: string;
  createdAt: number;
}

export interface FileChange {
  /** relative path inside session cwd */
  path: string;
  /** worker ids that touched this file */
  workers: string[];
  additions: number;
  deletions: number;
  /** absolute path to the snapshot file holding pre-edit content */
  snapshotAbs?: string;
  /** if undo has been done */
  reverted?: boolean;
  lastChangedAt: number;
  /** true when 2+ workers have written this file in the same session */
  conflict?: boolean;
}

export interface SessionState {
  id: string;
  parentGoal: string;
  cwd: string;
  startedAt: number;
  finishedAt?: number;
  status: "planning" | "running" | "done" | "failed" | "aborted";
  workers: Worker[];
  questions: PendingQuestion[];
  files: FileChange[];
  finalSummary?: string;
}

export type DaemonEvent =
  | { type: "session_created"; session: SessionState }
  | { type: "session_updated"; sessionId: string; patch: Partial<SessionState> }
  | { type: "worker_updated"; sessionId: string; workerId: string; patch: Partial<Worker> }
  | { type: "worker_log"; sessionId: string; workerId: string; entry: LogEntry }
  | { type: "worker_tool"; sessionId: string; workerId: string; event: ToolEvent }
  | { type: "question_added"; sessionId: string; question: PendingQuestion }
  | { type: "question_answered"; sessionId: string; questionId: string; answer: string }
  | { type: "file_changed"; sessionId: string; file: FileChange }
  | { type: "file_reverted"; sessionId: string; path: string };
