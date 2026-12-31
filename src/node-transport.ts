import { createHash, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { RunResult } from "./codex.js";
import type { Workspace } from "./github.js";
import { SharedAuthError } from "./recovery.js";

export const nodePollPath = "/v1/nodes/poll";
const nodeId = z.string().regex(/^[a-zA-Z0-9_-]+$/);
const commandId = z.string().regex(/^[a-zA-Z0-9_.:-]{1,250}$/);
const issueIdentifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/);
const prNumber = z.number().int().positive();
const workspace = z.object({
  path: z.string(),
  branch: z.string(),
  baseline: z.string(),
});
const worktreeStatus = z.object({
  head: z.string().regex(/^[0-9a-f]{40,64}$/),
  clean: z.boolean(),
});
const runResult = z.object({
  threadId: z.string(),
  outcome: z.enum(["completed", "blocked", "failed", "interrupted"]),
  result: z
    .object({
      decision: z.enum([
        "review",
        "ready_to_merge",
        "needs_changes",
        "needs_human",
        "blocked",
        "done",
      ]),
      summary: z.string(),
      humanDecision: z.boolean().optional(),
      prNumber: prNumber.optional(),
      issueIds: z.array(z.string()).optional(),
    })
    .optional(),
  text: z.string().optional(),
  error: z.string().optional(),
  linearFailure: z
    .object({
      tool: z.string().optional(),
      status: z.number().int().min(400).max(599).optional(),
    })
    .optional(),
  capabilityFailure: z
    .enum(["thread/start", "thread/resume", "turn/start"])
    .optional(),
  failure: z
    .enum(["auth", "transient", "missing-thread", "permission"])
    .optional(),
});
const repo = {
  repoId: nodeId,
  github: z.string().regex(/^[^/\s]+\/[^/\s]+$/),
  branch: z.string().min(1),
};
const runInput = z.object({
  jobId: z.string().optional(),
  reviewPosted: z.boolean().optional(),
  provider: z.enum(["codex", "antigravity"]).optional(),
  role: z.enum(["execution", "review", "merge"]).optional(),
  threadId: z.string().optional(),
  title: z.string().optional(),
  prompt: z.string(),
  model: z.string().optional(),
  reasoning: z.string().optional(),
  outputFormat: z.enum(["text", "json"]).optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  developerInstructions: z.string().optional(),
  implementation: z
    .object({ model: z.string(), reasoning: z.string() })
    .optional(),
});
const nodeCommand = z.discriminatedUnion("kind", [
  z.object({ ...repo, kind: z.literal("worktree-status"), issueIdentifier }),
  z.object({ ...repo, kind: z.literal("prepare"), issueIdentifier }),
  z.object({
    ...repo,
    kind: z.literal("run"),
    issueIdentifier: issueIdentifier.optional(),
    input: runInput,
    paths: z.object({
      repository: z.string().min(1),
      workflow: z.string().min(1),
      workspace: z.string().min(1).optional(),
      executionSkill: z.string().min(1).optional(),
    }),
  }),
  z.object({ ...repo, kind: z.literal("cleanup"), issueIdentifier, prNumber }),
  z.object({
    ...repo,
    kind: z.literal("merge"),
    ciInitialized: z.boolean().optional(),
    prNumber,
    expectedHead: z.string().regex(/^[a-fA-F0-9]{40}$/),
  }),
]);
export type NodeCommand = z.infer<typeof nodeCommand>;

type NodeCommandResults = {
  "worktree-status": z.infer<typeof worktreeStatus>;
  prepare: Workspace;
  run: RunResult;
  cleanup: void;
  merge: void;
};
const result = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("completed"),
    value: z.union([workspace, runResult, worktreeStatus, z.null()]),
  }),
  z.object({
    status: z.literal("failed"),
    error: z.string(),
    auth: z.enum(["Codex", "Antigravity", "Linear", "GitHub"]).optional(),
  }),
  z.object({ status: z.literal("interrupted"), error: z.string() }),
]);
export const nodeReport = z.object({
  id: commandId,
  thread: z
    .object({
      id: z.string().min(1),
      cwd: z.string().min(1),
      command: z.string().min(1).optional(),
    })
    .optional(),
  result: result.optional(),
});
export type NodeReport = z.infer<typeof nodeReport>;
const pollRequest = z.object({
  installationId: z.uuid(),
  draining: z.boolean().default(false),
  // Older workers omit this and would strip the provider field from a run.
  antigravity: z.boolean().default(false),
  reports: z.array(nodeReport),
});
export const nodePollResponse = z.object({
  commands: z.array(z.object({ id: commandId, command: nodeCommand })),
  cancel: z.array(commandId),
  acknowledge: z.array(commandId),
});
export type NodePollResponse = z.infer<typeof nodePollResponse>;

export class NodeUnavailableError extends Error {}
export class NodeInterruptedError extends Error {}
export class NodeCommandError extends Error {}

function requiresAntigravity(command: NodeCommand): boolean {
  return command.kind === "run" && command.input.provider === "antigravity";
}

type Node = { id: string; token: string; repositories: string[] };
type Options = {
  path: string;
  nodes: Node[];
  host?: string;
  port?: number;
  offlineAfterMs?: number;
};
type DispatchOptions = {
  signal?: AbortSignal;
  onThread?: (id: string, cwd: string, command?: string) => void;
  existingOnly?: boolean;
};
type CommandRow = {
  repo_id: string;
  kind: NodeCommand["kind"];
  payload: string | null;
  installation_id: string | null;
  cancelled: number;
  thread_id: string | null;
  cwd: string | null;
  resume_command: string | null;
  result: string | null;
};

const digest = (token: string) => createHash("sha256").update(token).digest();

/** The worker pulls commands and reports results. The master persists both before replying. */
export class NodeTransport {
  private readonly db: DatabaseSync;
  private readonly server;
  private readonly nodes = new Map<
    string,
    { key: Buffer; repositories: Set<string> }
  >();
  private readonly lastSeen = new Map<
    string,
    {
      at: number;
      installation: string;
      draining: boolean;
      antigravity: boolean;
      reports: number;
    }
  >();
  private closed = false;

  constructor(private readonly options: Options) {
    for (const node of options.nodes) {
      if (
        this.nodes.has(node.id) ||
        !nodeId.safeParse(node.id).success ||
        !node.token
      )
        throw new Error("Invalid or duplicate Symphony node credentials");
      this.nodes.set(node.id, {
        key: digest(`Bearer ${node.token}`),
        repositories: new Set(node.repositories),
      });
    }
    mkdirSync(dirname(options.path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(options.path);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS node_commands (
        node_id TEXT NOT NULL, id TEXT NOT NULL, repo_id TEXT NOT NULL,
        kind TEXT NOT NULL, payload TEXT,
        installation_id TEXT, started INTEGER NOT NULL DEFAULT 0,
        cancelled INTEGER NOT NULL DEFAULT 0, thread_id TEXT, cwd TEXT, resume_command TEXT, result TEXT,
        PRIMARY KEY (node_id, id)
      );
    `);
    this.interruptUndeliveredMerges();
    this.server = createServer((request, response) => {
      void this.handle(request, response).catch(() =>
        this.respond(response, 500),
      );
    });
  }

  start(): Promise<{ host: string; port: number }> {
    const host = this.options.host ?? "127.0.0.1";
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.options.port ?? 4311, host, () => {
        this.server.off("error", reject);
        const address = this.server.address();
        if (!address || typeof address === "string") {
          reject(new Error("Node transport did not open its listener"));
          return;
        }
        resolve({ host, port: address.port });
      });
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.interruptUndeliveredMerges();
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
      this.server.closeAllConnections();
    });
    this.db.close();
  }

  status(id: string): { online: boolean; lastSeenAt?: number } {
    const seen = this.lastSeen.get(id);
    return {
      online: this.connected(id) && !seen?.draining,
      lastSeenAt: seen?.at,
    };
  }

  hasPendingCommands(): boolean {
    return (
      !this.closed &&
      Boolean(
        this.db
          .prepare(
            "SELECT 1 FROM node_commands WHERE payload IS NOT NULL LIMIT 1",
          )
          .get(),
      )
    );
  }

  get awaitingReceipts(): boolean {
    return [...this.lastSeen.values()].some((node) => node.reports > 0);
  }

  async waitForReceipts(): Promise<void> {
    // A later empty poll confirms the worker received the acknowledgement and
    // removed the result from its own journal before the master goes offline.
    const deadline = Date.now() + (this.options.offlineAfterMs ?? 10_000);
    while (this.awaitingReceipts && Date.now() < deadline) await sleep(100);
  }

  private connected(id: string): boolean {
    const seen = this.lastSeen.get(id);
    return (
      !this.closed &&
      seen !== undefined &&
      Date.now() - seen.at < (this.options.offlineAfterMs ?? 10_000)
    );
  }

  private command(node: string, id: string): CommandRow | undefined {
    return this.db
      .prepare("SELECT * FROM node_commands WHERE node_id = ? AND id = ?")
      .get(node, id) as CommandRow | undefined;
  }

  hasCommand(node: string, id: string): boolean {
    return Boolean(this.command(node, id)?.payload);
  }

  /** Call only after persisting the result's consequences in the master state. */
  acknowledge(node: string, id: string): void {
    this.db
      .prepare(
        `
      UPDATE node_commands SET payload = NULL, result = NULL, thread_id = NULL, cwd = NULL, resume_command = NULL
      WHERE node_id = ? AND id = ? AND result IS NOT NULL
    `,
      )
      .run(node, id);
  }

  private interruptUndeliveredMerges(): void {
    const stopped = JSON.stringify({
      status: "interrupted",
      error: "Master stopped before dispatching merge",
    });
    this.db
      .prepare(
        `
      UPDATE node_commands SET result = ? WHERE kind = 'merge' AND payload IS NOT NULL
      AND installation_id IS NULL AND result IS NULL
    `,
      )
      .run(stopped);
  }

  cancel(node: string, id: string): void {
    const row = this.command(node, id);
    if (!row?.payload || row.result || row.cancelled) return;
    const stopped =
      row.kind === "run"
        ? {
            status: "completed",
            value: {
              threadId: "",
              outcome: "interrupted",
              error: "Cancelled before dispatch",
            },
          }
        : { status: "interrupted", error: "Cancelled before dispatch" };
    this.db
      .prepare(
        `UPDATE node_commands SET cancelled = 1, result = ? WHERE node_id = ? AND id = ?`,
      )
      .run(row.installation_id ? null : JSON.stringify(stopped), node, id);
  }

  async dispatch<C extends NodeCommand>(
    node: string,
    id: string,
    command: C,
    options: DispatchOptions = {},
  ): Promise<NodeCommandResults[C["kind"]]> {
    if (this.closed) throw new NodeUnavailableError("Node transport is closed");
    if (!this.nodes.get(node)?.repositories.has(command.repoId))
      throw new Error(
        `Node ${node} is not configured for repository ${command.repoId}`,
      );
    commandId.parse(id);
    let row = this.command(node, id);
    if (
      row &&
      (row.repo_id !== command.repoId ||
        row.kind !== command.kind ||
        !row.payload)
    )
      throw new Error(`Remote command ${id} was already used`);
    const assigned = nodeCommand.parse(
      row?.payload ? JSON.parse(row.payload) : command,
    );
    const antigravity = requiresAntigravity(assigned);
    const unsupported = () =>
      new NodeUnavailableError(`Node ${node} does not support Antigravity`);
    if (!row) {
      if (
        options.existingOnly ||
        options.signal?.aborted ||
        !this.status(node).online
      )
        throw new NodeUnavailableError(
          `Remote command ${id} could not start on ${node}`,
        );
      if (antigravity && !this.lastSeen.get(node)?.antigravity)
        throw unsupported();
      const payload = JSON.stringify(assigned);
      this.db
        .prepare(
          `INSERT INTO node_commands (node_id, id, repo_id, kind, payload) VALUES (?,?,?,?,?)`,
        )
        .run(node, id, command.repoId, command.kind, payload);
      row = this.command(node, id)!;
    }

    let reportedThread: string | undefined;
    let cancellationRequestedAt: number | undefined;
    while (true) {
      if (row.thread_id && row.cwd && row.thread_id !== reportedThread) {
        options.onThread?.(
          row.thread_id,
          row.cwd,
          row.resume_command ?? undefined,
        );
        reportedThread = row.thread_id;
      }
      if (row.result) {
        const response = result.parse(JSON.parse(row.result));
        if (response.status === "interrupted")
          throw new NodeInterruptedError(response.error);
        if (response.status === "failed") {
          if (response.auth) throw new SharedAuthError(response.auth);
          throw new NodeCommandError(response.error);
        }
        return (response.value ?? undefined) as NodeCommandResults[C["kind"]];
      }
      if (options.signal?.aborted && cancellationRequestedAt === undefined) {
        this.cancel(node, id);
        cancellationRequestedAt = Date.now();
        row = this.command(node, id)!;
        if (row.result) continue;
      }
      if (
        !this.status(node).online &&
        row.kind === "merge" &&
        !row.installation_id
      ) {
        this.cancel(node, id);
        row = this.command(node, id)!;
        continue;
      }
      if (
        !this.connected(node) ||
        (cancellationRequestedAt !== undefined &&
          Date.now() - cancellationRequestedAt >= 5_000)
      )
        throw new NodeUnavailableError(
          `Waiting for remote command ${id} on ${node}`,
        );
      if (
        row.installation_id &&
        row.installation_id !== this.lastSeen.get(node)?.installation
      )
        throw new NodeUnavailableError(
          `Waiting for the original journal on ${node} for command ${id}`,
        );
      if (antigravity && !this.lastSeen.get(node)?.antigravity)
        throw unsupported();
      await sleep(100);
      if (this.closed)
        throw new NodeUnavailableError("Node transport is closed");
      row = this.command(node, id)!;
    }
  }

  private async handle(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (request.method !== "POST" || request.url !== nodePollPath) {
      this.respond(response, 404);
      return;
    }
    const node = request.headers["x-symphony-node"];
    const configured =
      typeof node === "string" ? this.nodes.get(node) : undefined;
    if (
      typeof node !== "string" ||
      !configured ||
      !timingSafeEqual(
        configured.key,
        digest(request.headers.authorization ?? ""),
      )
    ) {
      this.respond(response, 401);
      return;
    }

    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > 8 * 1024 * 1024) {
        this.respond(response, 413);
        return;
      }
      chunks.push(chunk);
    }
    let body: z.infer<typeof pollRequest>;
    try {
      body = pollRequest.parse(
        JSON.parse(Buffer.concat(chunks).toString("utf8")),
      );
    } catch {
      this.respond(response, 400);
      return;
    }
    if (this.closed) {
      this.respond(response, 503);
      return;
    }
    if (
      this.connected(node) &&
      this.lastSeen.get(node)?.installation !== body.installationId
    ) {
      this.respond(response, 409);
      return;
    }

    const reply: NodePollResponse = {
      commands: [],
      cancel: [],
      acknowledge: [],
    };
    this.db.exec("BEGIN");
    try {
      for (const report of body.reports) {
        const row = this.command(node, report.id);
        if (row?.installation_id !== body.installationId) continue;
        if (!row.payload || row.result) {
          if (report.result) reply.acknowledge.push(report.id);
          continue;
        }
        if (report.result?.status === "completed") {
          const schema =
            row.kind === "worktree-status"
              ? worktreeStatus
              : row.kind === "prepare"
                ? workspace
                : row.kind === "run"
                  ? runResult
                  : z.null();
          schema.parse(report.result.value);
        }
        this.db
          .prepare(
            `
          UPDATE node_commands SET started = 1, thread_id = COALESCE(?, thread_id),
            cwd = COALESCE(?, cwd), resume_command = COALESCE(?, resume_command), result = ? WHERE node_id = ? AND id = ?
        `,
          )
          .run(
            report.thread?.id ?? null,
            report.thread?.cwd ?? null,
            report.thread?.command ?? null,
            report.result ? JSON.stringify(report.result) : null,
            node,
            report.id,
          );
        if (report.result) reply.acknowledge.push(report.id);
      }
      const outstanding = this.db
        .prepare(
          `
        SELECT id, repo_id, kind, payload, installation_id, started, cancelled FROM node_commands
        WHERE node_id = ? AND payload IS NOT NULL AND result IS NULL
        AND (installation_id IS NULL OR installation_id = ?)
      `,
        )
        .all(node, body.installationId) as ({ id: string } & Pick<
        CommandRow,
        "repo_id" | "kind" | "installation_id" | "cancelled"
      > & { payload: string; started: number })[];
      for (const entry of outstanding) {
        if (entry.kind === "merge" && entry.installation_id && !entry.started) {
          // The same journal has polled again without accepting the offer. A
          // new merge needs fresh eligibility checks, even on the same head.
          const stopped = JSON.stringify({
            status: "interrupted",
            error: "Worker did not accept the merge offer",
          });
          this.db
            .prepare(
              "UPDATE node_commands SET result = ? WHERE node_id = ? AND id = ?",
            )
            .run(stopped, node, entry.id);
          continue;
        }
        if (entry.cancelled) reply.cancel.push(entry.id);
        if (
          body.draining ||
          entry.started ||
          !configured.repositories.has(entry.repo_id)
        )
          continue;
        const command = nodeCommand.parse(JSON.parse(entry.payload));
        if (requiresAntigravity(command) && !body.antigravity) continue;
        reply.commands.push({ id: entry.id, command });
        this.db
          .prepare(
            "UPDATE node_commands SET installation_id = ? WHERE node_id = ? AND id = ?",
          )
          .run(body.installationId, node, entry.id);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.lastSeen.set(node, {
      at: Date.now(),
      installation: body.installationId,
      draining: body.draining,
      antigravity: body.antigravity,
      reports: body.reports.length,
    });
    this.respond(response, 200, reply);
  }

  private respond(
    response: ServerResponse,
    status: number,
    body?: NodePollResponse,
  ) {
    if (response.destroyed || response.writableEnded) return;
    response.writeHead(status, {
      "content-type": "application/json",
      "cache-control": "no-store",
    });
    response.end(body ? JSON.stringify(body) : "{}");
  }
}
