import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { AntigravityRunner } from "./antigravity.js";
import type { CodexRunner } from "./codex.js";
import { GitHub } from "./github.js";
import {
  nodePollPath,
  nodePollResponse,
  nodeReport,
  NodeInterruptedError,
  type NodeCommand,
  type NodeReport,
} from "./node-transport.js";
import { executionSkill } from "./prompts.js";
import { SharedAuthError } from "./recovery.js";

type Options = {
  masterUrl: string;
  nodeId: string;
  token: string;
  dataDir: string;
  repositories: Record<
    string,
    { path: string; worktreeRoot?: string; remote?: string }
  >;
  codex: Pick<CodexRunner, "run" | "failure">;
  antigravity?: Pick<AntigravityRunner, "run">;
  antigravityCommand?: string;
  workflow: string;
  resumeCommand?: string;
  pollIntervalMs?: number;
  onError?: (error: unknown) => void;
};

const entry = nodeReport.extend({
  kind: z.enum(["prepare", "run", "cleanup", "merge", "worktree-status"]),
});
type Entry = z.infer<typeof entry>;
const journal = z.object({
  nodeId: z.string(),
  installationId: z.uuid(),
  entries: z.array(entry),
});

/** A foreground worker. Connectivity is independent of active agent turns. */
export class NodeWorker {
  private readonly url: URL;
  private readonly journalPath: string;
  private readonly installationId: string;
  private readonly entries = new Map<string, Entry>();
  private readonly active = new Map<
    string,
    { abort: AbortController; finished: Promise<void> }
  >();
  private readonly activeWorkspaces = new Set<string>();
  private polling?: Promise<void>;
  private journalFailure?: unknown;

  constructor(private readonly options: Options) {
    this.url = new URL(nodePollPath, options.masterUrl);
    if (
      !["http:", "https:"].includes(this.url.protocol) ||
      this.url.username ||
      this.url.password
    )
      throw new Error(
        "Symphony master URL must use HTTP(S) without URL credentials",
      );
    mkdirSync(options.dataDir, { recursive: true, mode: 0o700 });
    this.journalPath = resolve(options.dataDir, "node-worker.json");
    let stored: z.infer<typeof journal> | undefined;
    try {
      stored = journal.parse(
        JSON.parse(readFileSync(this.journalPath, "utf8")),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (stored && stored.nodeId !== options.nodeId)
      throw new Error("Worker journal belongs to another node slug");
    this.installationId = stored?.installationId ?? randomUUID();
    for (const record of stored?.entries ?? []) {
      if (!record.result) {
        const error = "Worker restarted before recording the command result";
        record.result =
          record.kind === "run"
            ? {
                status: "completed",
                value: {
                  threadId: record.thread?.id ?? "",
                  outcome: "interrupted",
                  error,
                },
              }
            : { status: "interrupted", error };
      }
      this.entries.set(record.id, record);
    }
    this.persist();
  }

  get busy(): boolean {
    return Boolean(
      this.active.size ||
      this.entries.size ||
      this.journalFailure ||
      this.options.codex.failure,
    );
  }

  async run(signal?: AbortSignal, interrupt?: AbortSignal): Promise<void> {
    const interruptActive = () => {
      for (const run of this.active.values()) run.abort.abort();
    };
    interrupt?.addEventListener("abort", interruptActive);
    try {
      while (true) {
        if (this.journalFailure) throw this.journalFailure;
        const draining = Boolean(
          signal?.aborted || interrupt?.aborted || this.options.codex.failure,
        );
        if (interrupt?.aborted) interruptActive();
        const drained = draining && this.active.size === 0;
        try {
          await this.poll(draining ? undefined : signal, draining);
        } catch (error) {
          if (draining || !signal?.aborted) this.options.onError?.(error);
        }
        if (drained) {
          if (this.options.codex.failure)
            throw new Error(
              `Codex on node ${this.options.nodeId} stopped; restart the worker to resume`,
            );
          return;
        }
        try {
          await sleep(this.options.pollIntervalMs ?? 1_000, undefined, {
            signal: draining ? undefined : signal,
          });
        } catch (error) {
          if (!signal?.aborted) throw error;
        }
      }
    } finally {
      interrupt?.removeEventListener("abort", interruptActive);
      interruptActive();
      await Promise.all([...this.active.values()].map((run) => run.finished));
    }
  }

  pollOnce(signal?: AbortSignal): Promise<void> {
    this.polling ??= this.poll(signal).finally(() => {
      this.polling = undefined;
    });
    return this.polling;
  }

  private async poll(signal?: AbortSignal, draining = false): Promise<void> {
    if (this.journalFailure) throw this.journalFailure;
    const timeout = AbortSignal.timeout(5_000);
    const response = await fetch(this.url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.options.token}`,
        "x-symphony-node": this.options.nodeId,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        installationId: this.installationId,
        draining,
        antigravity: Boolean(this.options.antigravity),
        reports: [...this.entries.values()],
      }),
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(
        `Symphony master rejected the worker poll (HTTP ${response.status})`,
      );
    }
    const reply = nodePollResponse.parse(await response.json());
    signal?.throwIfAborted();
    let acknowledged = false;
    for (const id of reply.acknowledge) {
      if (this.entries.get(id)?.result)
        acknowledged = this.entries.delete(id) || acknowledged;
    }
    if (acknowledged) this.persist();
    const cancelled = new Set(reply.cancel);
    for (const id of cancelled) this.active.get(id)?.abort.abort();
    for (const { id, command } of reply.commands) {
      if (!this.entries.has(id)) this.start(id, command, cancelled.has(id));
    }
  }

  private persist(): void {
    const temporary = `${this.journalPath}.tmp`;
    try {
      writeFileSync(
        temporary,
        JSON.stringify({
          nodeId: this.options.nodeId,
          installationId: this.installationId,
          entries: [...this.entries.values()],
        }),
        { mode: 0o600, flush: true },
      );
      renameSync(temporary, this.journalPath);
    } catch (error) {
      this.journalFailure = error;
      throw error;
    }
  }

  private start(id: string, command: NodeCommand, cancelled: boolean) {
    const entry: Entry = { id, kind: command.kind };
    this.entries.set(id, entry);
    this.persist();
    const abort = new AbortController();
    if (cancelled) abort.abort();
    const finished = this.finish(entry, command, abort.signal)
      .catch((error) => {
        // A result that couldn't be journaled must not be reported or treated as successful.
        this.options.onError?.(error);
      })
      .finally(() => this.active.delete(id));
    this.active.set(id, { abort, finished });
  }

  private async finish(
    entry: Entry,
    command: NodeCommand,
    signal: AbortSignal,
  ) {
    try {
      const value = await this.execute(entry, command, signal);
      entry.result = { status: "completed", value };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      entry.result =
        error instanceof NodeInterruptedError
          ? { status: "interrupted", error: message }
          : {
              status: "failed",
              error: message,
              ...(error instanceof SharedAuthError
                ? { auth: error.service }
                : {}),
            };
    }
    this.persist();
  }

  private async execute(
    entry: Entry,
    command: NodeCommand,
    signal: AbortSignal,
  ) {
    if (signal.aborted) {
      const error = "Cancelled before starting on worker";
      if (command.kind === "run")
        return {
          threadId: command.input.threadId ?? "",
          outcome: "interrupted" as const,
          error,
        };
      throw new NodeInterruptedError(error);
    }
    const local = Object.hasOwn(this.options.repositories, command.repoId)
      ? this.options.repositories[command.repoId]
      : undefined;
    if (!local)
      throw new Error(
        `Repository ${command.repoId} has no checkout on node ${this.options.nodeId}`,
      );
    const git = new GitHub(
      {
        id: command.repoId,
        github: command.github,
        branch: command.branch,
        path: local.path,
        worktreeRoot:
          local.worktreeRoot ?? resolve(local.path, ".symphony/worktrees"),
        remote: local.remote ?? "origin",
      },
      undefined,
      command.kind === "merge" && command.ciInitialized
        ? (pr) =>
            pr.number === command.prNumber && pr.head === command.expectedHead
        : undefined,
    );
    if (command.kind === "merge") {
      await git.merge(command.prNumber, command.expectedHead);
      return null;
    }
    const issue = command.issueIdentifier?.toLowerCase();
    const workspace = issue
      ? {
          branch: `symphony/${issue}`,
          path: resolve(git.repo.worktreeRoot, issue),
        }
      : undefined;
    if (workspace && this.activeWorkspaces.has(workspace.path))
      throw new Error(
        `Workspace for ${command.issueIdentifier} already has an active operation`,
      );
    if (workspace) this.activeWorkspaces.add(workspace.path);
    try {
      if (command.kind === "worktree-status")
        return git.worktreeStatus(workspace!.path);
      if (command.kind === "prepare")
        return await git.prepare(command.issueIdentifier);
      if (command.kind === "cleanup") {
        await git.cleanup(workspace!, command.prNumber);
        return null;
      }
      if (workspace && !statSync(workspace.path).isDirectory())
        throw new Error(
          `Prepared workspace for ${command.issueIdentifier} is missing`,
        );
      const { paths, input } = command;
      const antigravity = input.provider === "antigravity";
      const runner = antigravity
        ? this.options.antigravity
        : this.options.codex;
      if (!runner)
        throw new Error(
          `Antigravity is unavailable on node ${this.options.nodeId}`,
        );
      const cwd = antigravity && workspace ? workspace.path : git.repo.path;
      const translate = (text: string) => {
        const replacements: [string, string][] = [
          [paths.repository, git.repo.path],
          [`${paths.repository}/AGENTS.md`, `${git.repo.path}/AGENTS.md`],
          [
            `${paths.repository}/WORKFLOW-OVERRIDE.md`,
            `${git.repo.path}/WORKFLOW-OVERRIDE.md`,
          ],
          [paths.workflow, this.options.workflow],
        ];
        if (paths.workspace && workspace)
          replacements.push([paths.workspace, workspace.path]);
        if (paths.executionSkill)
          replacements.push([paths.executionSkill, executionSkill.path]);
        for (const [source, target] of replacements)
          text = text.replaceAll(JSON.stringify(source), () =>
            JSON.stringify(target),
          );
        return text;
      };
      const run = await runner.run({
        ...input,
        ...(antigravity ? { workflowPath: this.options.workflow } : {}),
        cwd,
        prompt: translate(input.prompt),
        developerInstructions:
          input.developerInstructions === undefined
            ? undefined
            : translate(input.developerInstructions),
        writableRoots: !antigravity && workspace ? [workspace.path] : undefined,
        skills: paths.executionSkill ? [executionSkill] : undefined,
        signal,
        onThread: (id) => {
          entry.thread = {
            id,
            cwd,
            command: antigravity
              ? (this.options.antigravityCommand ?? "agy")
              : this.options.resumeCommand,
          };
          this.persist();
        },
      });
      if (
        !antigravity &&
        run.outcome === "failed" &&
        run.failure !== "auth" &&
        this.options.codex.failure
      )
        throw new NodeInterruptedError(
          `Codex on node ${this.options.nodeId} stopped; restart the worker to resume`,
        );
      return run;
    } finally {
      if (workspace) this.activeWorkspaces.delete(workspace.path);
    }
  }
}
