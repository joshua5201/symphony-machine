import type { postedReviewDecisions } from "./antigravity.js";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { MaintenanceScan } from "./maintenance.js";
import type { AgentRoute } from "./config.js";
import type { AuthService } from "./recovery.js";

export type AuthHold = {
  service: AuthService;
  resumeRequested?: boolean;
  node?: string;
};

export type Job = {
  id: string;
  repo: string;
  issueId: string;
  identifier: string;
  role: "execution" | "review" | "maintenance" | "merge";
  status: "running" | "waiting" | "blocked" | "done" | "failed";
  node?: string;
  nodeCwd?: string;
  nodeCodexCommand?: string; // Legacy resume executable.
  nodeCommand?: string;
  // Keep defaults with the session. Linear overrides are resolved per turn.
  route?: AgentRoute;
  pendingRoute?: AgentRoute;
  nodeOperation?: { id: string; kind: "prepare" | "run" | "cleanup" };
  threadId?: string;
  // Recovery evidence retained for executions created by the old phase runner.
  workerThreadId?: string;
  phase?: "plan" | "implement" | "verify";
  handoff?: string;
  workerSummary?: string;
  workspace?: { path: string; branch: string; baseline: string };
  prNumber?: number;
  head?: string;
  // Last completed independent PR review; discussion remains on GitHub.
  reviewedHead?: string;
  reviewAttempt?: string;
  // Permission denials belong to this review attempt, including node recovery.
  reviewRetry?: {
    denials: number;
    postedDecision?: (typeof postedReviewDecisions)[number];
  };
  // Persist before launching an Antigravity Lead, including across node reconnect.
  awaitingWorkerProof?: boolean;
  fingerprint?: string;
  transientRetryAt?: number;
  summary?: string;
  maintenance?: MaintenanceScan;
  createdIssueIds?: string[];
  startedAt: string;
  updatedAt: string;
};
export class Store {
  private db: DatabaseSync;
  constructor(file: string) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    this.db.exec(
      "PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, data TEXT NOT NULL);",
    );
  }
  jobs(): Job[] {
    return (
      this.db.prepare("SELECT data FROM jobs ORDER BY rowid").all() as {
        data: string;
      }[]
    ).map((x) => JSON.parse(x.data));
  }
  requestRetry(job: Job) {
    job.status = "waiting";
    // Retain the delivery identity so a published COMMENT can be recovered.
    if (job.role === "review" && job.reviewRetry) job.reviewRetry.denials = 0;
    else job.fingerprint = undefined;
    job.transientRetryAt = undefined;
    this.save(job);
  }
  save(job: Job) {
    job.updatedAt = new Date().toISOString();
    this.db
      .prepare(
        "INSERT INTO jobs VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
      )
      .run(job.id, JSON.stringify(job));
  }
  transaction(write: () => void) {
    this.db.exec("BEGIN");
    try {
      write();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  get maintenancePaused() {
    return this.get<boolean>("maintenance_paused") === true;
  }
  setPaused(scope: string, paused: boolean, maintenanceOnly = false) {
    if (maintenanceOnly) {
      if (scope !== "all")
        throw new Error("Maintenance pause applies to all repositories");
      this.set("maintenance_paused", paused);
      return;
    }
    this.transaction(() => {
      this.set(`pause:${scope}`, paused);
      const auth = this.get<AuthHold>(`auth:${scope}`);
      if (auth)
        this.set(`auth:${scope}`, { ...auth, resumeRequested: !paused });
    });
  }
  get<T>(key: string): T | undefined {
    const row = this.db.prepare("SELECT data FROM kv WHERE key=?").get(key) as
      { data: string } | undefined;
    return row ? JSON.parse(row.data) : undefined;
  }
  set(key: string, value: unknown) {
    this.db
      .prepare(
        "INSERT INTO kv VALUES (?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data",
      )
      .run(key, JSON.stringify(value));
  }
  close() {
    this.db.close();
  }
}
