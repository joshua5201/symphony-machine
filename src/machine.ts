import { randomUUID } from "node:crypto";
import retry from "retry";
import type { Config, Repo } from "./config.js";
import { reviewDescription, reviewFingerprint } from "./review-description.js";
import { gitConfig, stageRoute, legacyStageRoute } from "./config.js";
import {
  GitHub,
  prChecksReady,
  type PrCiInitialized,
  type PrInfo,
  type PrReview,
  type TargetHealth,
} from "./github.js";
import {
  antigravityFailureDetail,
  linearOperation,
  postedReviewDecisions,
  type AntigravityRunner,
  transientFailure,
} from "./antigravity.js";
import {
  codexHumanInputError,
  CodexRunner,
  type RunInput,
  type RunResult,
} from "./codex.js";
import type { LinearClient, LinearIssue } from "./linear.js";
import { Store, type AuthHold, type Job } from "./store.js";
import { newSessionLabel, SharedAuthError } from "./recovery.js";
import {
  NodeCommandError,
  NodeInterruptedError,
  NodeUnavailableError,
  type NodeTransport,
} from "./node-transport.js";
import { maintenanceDirections } from "./maintenance.js";
import { targetKey, targetProjects, targetStateId } from "./targets.js";
import type { DashboardSnapshot, DashboardTicket } from "./dashboard.js";
import {
  blockedQuestion,
  contract,
  renderPrompt,
  executionPrompt,
  executionSkill,
  maintenancePrompt,
  reviewPrompt,
} from "./prompts.js";

type CiObservation = {
  sha: string;
  firstSeenAt: number;
};
type MergeCandidate = {
  repoId?: string;
  issueId: string;
  identifier: string;
  pr: number;
  head: string;
};
type MergeGroup = {
  id: string;
  jobId: string;
  candidates: MergeCandidate[];
  order?: string[];
  attempt?: { id: string; issueId: string; previousSha: string; node: string };
};
type MergeObservation = {
  groupId: string;
  previousSha?: string;
  healthySha?: string;
  healthySince?: number;
};
type Repair = {
  repoId: string;
  issueId: string;
  sha: string;
};
type Sync = {
  id: string;
  issueId: string;
  state?: string;
  labels?: string[];
  addLabels?: string[];
  removeLabels?: string[];
  fromStates?: string[];
  comment?: string;
  question?: string;
};
class JobFailure extends Error {
  // Only fixed coordinator messages may be copied to a ticket verbatim.
  static handoff(detail: string) {
    return new JobFailure(detail, undefined, detail + ".");
  }

  constructor(
    message: string,
    readonly kind?: RunResult["failure"],
    readonly detail?: string,
  ) {
    super(message);
  }
}

class NodeAuthError extends Error {
  constructor(
    readonly node: string,
    readonly error: SharedAuthError,
  ) {
    super(`${node}: ${error.message}`);
  }
}

// Never forward raw CLI errors, tool arguments or server-provided reasons to Linear.
function failureDetail(response: RunResult): string | undefined {
  const known = antigravityFailureDetail(response.error);
  if (known) return known;
  if (response.outcome === "blocked" && response.error === codexHumanInputError)
    return codexHumanInputError;
  if (response.linearFailure) {
    const { tool, status } = response.linearFailure;
    const operation = linearOperation(tool);
    const action = operation
      ? `${operation.action} (${operation.tool})`
      : "operation unknown";
    const cause = status ? `HTTP ${status}` : "underlying cause unknown";
    return `Linear MCP call failed: ${action}, ${cause}. Check the operation and Linear connection on this node.`;
  }
  if (
    response.capabilityFailure ||
    response.error ===
      "askForApproval.granular requires experimentalApi capability"
  )
    return `Codex ${response.capabilityFailure ?? "operation (unknown)"} failed: granular approvals require experimentalApi. Verify this node is running the updated client and restart it after draining work.`;
  if (
    /^item\/(?:commandExecution|fileChange|permissions)\/requestApproval requires human input/.test(
      response.error ?? "",
    )
  )
    return "Codex canceled an approval request. Check the required permissions on this node before retrying.";
  if (
    response.error === "An Antigravity operation failed with a permission error"
  )
    return "Antigravity reported a permission error. Check the node's tool permissions.";
  if (response.outcome === "blocked" && !response.failure)
    return "The session was blocked without a decision request. Check the node's tool permissions and session diagnostics. The exact cause is unknown.";
}

function agentFailure(response: RunResult, fallback: string): Error {
  if (response.failure === "auth") return new SharedAuthError("Codex");
  return new JobFailure(
    response.error ?? fallback,
    response.failure,
    failureDetail(response),
  );
}
const requestReview = "SYMPHONY_REQUEST_REVIEW";
const maxReviewPermissionRetries = 2;
function hasPostedReview(
  reviews: PrReview[],
  head: string,
  attempt: string | undefined,
  decision: string,
) {
  const marker = `[symphony-review ${attempt} ${decision}]`;
  return (
    !!attempt &&
    reviews.some(
      (review) =>
        review.commitId === head &&
        review.state === "COMMENTED" &&
        review.body.includes(marker),
    )
  );
}
export type Log = (event: string, details?: unknown) => void;
// These arguments are displayed for manual copying, never executed by the runner.
const shellArgument = (value: string) =>
  /^[A-Za-z0-9_./:@=-]+$/.test(value)
    ? value
    : "'" + value.replaceAll("'", "'\"'\"'") + "'";
export class Machine {
  private active = new Map<
    string,
    {
      job: Job;
      abort: AbortController;
      promise: Promise<void>;
      issue?: LinearIssue;
      startedAt: string;
    }
  >();
  private dashboardState = new Map<
    string,
    {
      issues: Map<string, LinearIssue>;
      updatedAt: string | null;
      stale: boolean;
    }
  >();
  private next = new Map<string, number>();
  private backoffs = new Map<string, { failures: number; until: number }>();
  private pauseStates = new Map<string, boolean>();
  private flushing?: Promise<void>;
  private stopping = false;
  constructor(
    public config: Config,
    private store: Store,
    private linear: LinearClient,
    private runner: CodexRunner,
    private log: Log,
    private githubFactory = (r: Repo, prCiInitialized?: PrCiInitialized) =>
      new GitHub(gitConfig(r), undefined, prCiInitialized),
    private nodeTransport?: Pick<
      NodeTransport,
      "status" | "dispatch" | "acknowledge" | "cancel" | "hasCommand"
    >,
    private agy?: Pick<AntigravityRunner, "run" | "checkAuth">,
  ) {}
  private github(r: Repo) {
    const delay = r.pr_ci_init_delay_seconds;
    if (delay === undefined) return this.githubFactory(r);
    return this.githubFactory(r, (pr, requestedAt) => {
      const key = `pr_ci_observation:${r.id}:${pr.number}`;
      const observation = this.store.get<CiObservation>(key);
      if (observation?.sha !== pr.head) {
        this.store.set(key, { sha: pr.head, firstSeenAt: Date.now() });
        return false;
      }
      // A read started before the deadline cannot clear the gate.
      return requestedAt >= observation.firstSeenAt + delay * 1000;
    });
  }
  private get localNode() {
    return this.config.master?.slug ?? "local";
  }
  private assignedNode(r: Repo, role: Job["role"]) {
    if (role === "maintenance") return this.localNode;
    return r.nodes?.[role === "execution" ? "lead" : role] ?? this.localNode;
  }
  private jobNode(r: Repo, role: Job["role"], job?: Job) {
    // Jobs created before node routing keep their local sessions and worktrees.
    return (
      job?.node ??
      (job?.threadId || job?.workerThreadId || job?.workspace
        ? this.localNode
        : this.assignedNode(r, role))
    );
  }
  private nodeReady(node: string) {
    return (
      node === this.localNode ||
      this.nodeTransport?.status(node).online === true
    );
  }
  private hasNodeOperation(
    job: Job,
    kind?: NonNullable<Job["nodeOperation"]>["kind"],
  ) {
    return !!(
      job.node &&
      job.nodeOperation &&
      (!kind || job.nodeOperation.kind === kind) &&
      this.nodeTransport?.hasCommand(job.node, job.nodeOperation.id)
    );
  }
  private hasPendingAgentRun(issueId: string) {
    return this.store
      .jobs()
      .some(
        (job) =>
          job.issueId === issueId &&
          (this.hasNodeOperation(job, "run") ||
            this.hasNodeOperation(job, "prepare")),
      );
  }
  private saveAgentResult(job: Job, write?: () => void) {
    const operationId = job.nodeOperation?.id;
    job.nodeOperation = undefined;
    job.pendingRoute = undefined;
    if (write) {
      this.store.transaction(() => {
        write();
        this.store.save(job);
      });
    } else this.store.save(job);
    if (job.node && operationId)
      this.nodeTransport?.acknowledge(job.node, operationId);
  }
  private async dispatchJob<T>(
    r: Repo,
    job: Job,
    kind: NonNullable<Job["nodeOperation"]>["kind"],
    dispatch: (node: string, id: string) => Promise<T>,
  ): Promise<T> {
    const node = this.jobNode(r, job.role, job);
    if (!this.nodeTransport || !this.nodeReady(node))
      throw new NodeUnavailableError(`Node ${node} is unavailable`);
    const operation = job.nodeOperation ?? { id: randomUUID(), kind };
    if (operation.kind !== kind)
      throw new Error(
        `Unresolved ${operation.kind} operation for ${job.identifier}`,
      );
    job.node = node;
    job.nodeOperation = operation;
    this.store.save(job);
    try {
      return await dispatch(node, operation.id);
    } catch (error) {
      if (error instanceof SharedAuthError)
        throw new NodeAuthError(node, error);
      throw error;
    }
  }
  private nodeRepository(r: Repo) {
    return { repoId: r.id, github: r.github, branch: r.branch };
  }
  private async runAgent(
    r: Repo,
    job: Job,
    input: RunInput,
    labels: string[] = [],
  ): Promise<RunResult> {
    const stage = job.role === "execution" ? "lead" : job.role;
    if (stage === "maintenance") throw new Error("Maintenance runs on Codex");
    // A disconnected worker owns the original command, even if labels changed.
    const pending = this.hasNodeOperation(job, "run");
    const defaults = pending
      ? (job.pendingRoute ?? legacyStageRoute(this.config, stage))
      : input.threadId
        ? (job.route ?? legacyStageRoute(this.config, stage))
        : stageRoute(this.config, r, stage);
    const { unavailableImplementation, ...route } = stageRoute(
      this.config,
      r,
      stage,
      pending ? [] : labels,
      defaults,
    );
    // A preflight failure has no thread callback. Attribute the attempt to
    // its real provider without replacing an older resumable conversation.
    if (!job.threadId) job.route = defaults;
    const saveThread = input.onThread;
    input = {
      ...input,
      ...route,
      ...(route.provider === "antigravity" ? { jobId: job.id } : {}),
      role: stage === "lead" ? "execution" : stage,
      onThread: (id) => {
        job.route = defaults;
        saveThread?.(id);
      },
    };
    if (stage !== "lead" && route.provider === "antigravity") {
      input.prompt +=
        "\n" + renderPrompt("antigravity/github", { github: r.github });
    }
    if (
      stage === "review" &&
      route.provider === "antigravity" &&
      !input.reviewPosted
    ) {
      // Reconnecting to a worker retrieves its existing command unchanged.
      if (!pending) {
        if (!job.head) throw new Error("Missing Antigravity review head");
        const head = job.head;
        const override = await this.github(r)
          .workflowOverride(head)
          .catch((error) => {
            if (
              !(error instanceof SharedAuthError) &&
              transientFailure.test(String(error))
            )
              throw new JobFailure(
                "Temporary GitHub workflow override lookup failure",
                "transient",
                "Check access to the GitHub workflow override at the reviewed head.",
              );
            throw error;
          });
        input.prompt +=
          "\n" +
          (override === undefined
            ? renderPrompt("antigravity/override-absent", { head })
            : renderPrompt("antigravity/override-present", {
                head,
                contents: JSON.stringify(override),
              }));
      }
      input.prompt += "\n" + renderPrompt("antigravity/review-handoff");
    }
    if (stage === "review" && !input.reviewPosted) {
      input.prompt +=
        "\n" +
        renderPrompt("review-marker", {
          attempt: job.reviewAttempt,
        });
    }
    if (stage === "lead") {
      if (unavailableImplementation) {
        input.developerInstructions +=
          "\n" +
          renderPrompt("implementation-unavailable", {
            reason: unavailableImplementation.reason,
          });
      }
      if (!pending) {
        // Only the completed CLI stream can establish whether workers were used.
        job.awaitingWorkerProof = route.provider === "antigravity";
        if (job.awaitingWorkerProof) this.store.save(job);
      }
      if (route.provider === "codex") {
        input.config = { "agents.enabled": true };
        if (route.implementation) {
          input.config["agents.default_subagent_model"] =
            route.implementation.model;
          input.config["agents.default_subagent_reasoning_effort"] =
            route.implementation.reasoning;
        }
      } else {
        input.prompt +=
          "\n" + renderPrompt("antigravity/lead-handoff", { requestReview });
      }
    }
    const local = this.jobNode(r, job.role, job) === this.localNode;
    if (local) {
      if (route.provider === "codex") return this.runner.run(input);
      if (!this.agy) throw new Error("Antigravity runner unavailable");
      input.workflowPath = this.config.codex.workflow;
      const result = await this.agy.run(
        job.workspace
          ? { ...input, cwd: job.workspace.path, writableRoots: undefined }
          : input,
      );
      if (result.failure === "auth") throw new SharedAuthError("Antigravity");
      return result;
    }
    job.pendingRoute = defaults;
    const { cwd, signal, onThread, skills, writableRoots, ...remoteInput } =
      input;
    const result = await this.dispatchJob(r, job, "run", (node, id) =>
      this.nodeTransport!.dispatch(
        node,
        id,
        {
          ...this.nodeRepository(r),
          kind: "run",
          ...(job.role === "execution"
            ? { issueIdentifier: job.identifier }
            : {}),
          input: remoteInput,
          paths: {
            repository: cwd,
            workflow: this.config.codex.workflow,
            workspace: writableRoots?.[0],
            executionSkill: skills?.find(
              (skill) => skill.name === executionSkill.name,
            )?.path,
          },
        },
        {
          signal,
          onThread: (threadId, nodeCwd, command) => {
            job.nodeCwd = nodeCwd;
            job.nodeCommand = command;
            job.nodeCodexCommand = undefined;
            onThread?.(threadId);
          },
        },
      ),
    );
    if (result.failure === "auth")
      throw new NodeAuthError(
        job.node!,
        new SharedAuthError(
          route.provider === "antigravity" ? "Antigravity" : "Codex",
        ),
      );
    return result;
  }
  private async mergeOnNode(
    r: Repo,
    id: string,
    prNumber: number,
    expectedHead: string,
    ciInitialized: boolean,
  ) {
    const node = this.assignedNode(r, "merge");
    if (node === this.localNode)
      return this.github(r).merge(prNumber, expectedHead);
    if (!this.nodeTransport)
      throw new NodeUnavailableError(`Node ${node} is unavailable`);
    return this.dispatchMerge(node, r, id, prNumber, expectedHead, {
      ciInitialized,
    });
  }
  private async recoverMergeOnNode(
    r: Repo,
    id: string,
    prNumber: number,
    expectedHead: string,
    node = this.assignedNode(r, "merge"),
  ) {
    if (!this.nodeTransport?.hasCommand(node, id)) return false;
    await this.dispatchMerge(node, r, id, prNumber, expectedHead, {
      existingOnly: true,
    });
    return true;
  }
  private async dispatchMerge(
    node: string,
    r: Repo,
    id: string,
    prNumber: number,
    expectedHead: string,
    options: { ciInitialized?: boolean; existingOnly?: boolean },
  ) {
    try {
      await this.nodeTransport!.dispatch(
        node,
        id,
        {
          ...this.nodeRepository(r),
          kind: "merge",
          prNumber,
          expectedHead,
          ...(options.ciInitialized ? { ciInitialized: true } : {}),
        },
        { existingOnly: options.existingOnly },
      );
    } catch (error) {
      if (error instanceof SharedAuthError)
        throw new NodeAuthError(node, error);
      throw error;
    }
  }
  private acknowledgeNodeOperation(
    r: Repo,
    role: Job["role"],
    id: string,
    node = this.assignedNode(r, role),
  ) {
    this.nodeTransport?.acknowledge(node, id);
  }
  reload(c: Config) {
    const repositorySettings = (config: Config) =>
      config.repositories.map(({ concurrency, ...settings }) => settings);
    if (
      c.data_dir !== this.config.data_dir ||
      JSON.stringify(c.master) !== JSON.stringify(this.config.master) ||
      JSON.stringify(c.dashboard) !== JSON.stringify(this.config.dashboard) ||
      JSON.stringify(c.antigravity) !==
        JSON.stringify(this.config.antigravity) ||
      JSON.stringify(c.codex) !== JSON.stringify(this.config.codex) ||
      JSON.stringify(c.linear) !== JSON.stringify(this.config.linear) ||
      JSON.stringify(repositorySettings(c)) !==
        JSON.stringify(repositorySettings(this.config))
    )
      throw new Error(
        "Runtime/repository changes require restart; polling/merge/concurrency/maintenance settings can reload",
      );
    if (
      c.merge.group_interval_minutes !==
      this.config.merge.group_interval_minutes
    ) {
      const scopes = new Set(
        c.repositories.map((r) => targetStateId(c, r, this.store)),
      );
      for (const scope of scopes) {
        const next = this.store.get<number>(`merge_next:${scope}`);
        if (next !== undefined)
          this.store.set(
            `merge_next:${scope}`,
            next +
              (c.merge.group_interval_minutes -
                this.config.merge.group_interval_minutes) *
                60000,
          );
      }
    }
    if (
      c.maintenance.interval_hours !== this.config.maintenance.interval_hours
    ) {
      for (const r of c.repositories) {
        const next = this.store.get<number>(`maintenance_next:${r.id}`);
        if (next !== undefined)
          this.store.set(
            `maintenance_next:${r.id}`,
            next +
              (c.maintenance.interval_hours -
                this.config.maintenance.interval_hours) *
                3600000,
          );
      }
    }
    this.config = c;
    this.next.clear();
  }
  get activeCount() {
    return this.active.size;
  }
  private stageStatus(r: Repo, role: Job["role"]) {
    const slug = this.assignedNode(r, role);
    return { slug, online: this.nodeReady(slug) };
  }
  dashboard(): DashboardSnapshot {
    const jobs = this.store.jobs();
    const globalAuth = this.authHold("all");
    return {
      updatedAt: new Date().toISOString(),
      paused: !!globalAuth || this.store.get<boolean>("pause:all") === true,
      auth: globalAuth,
      activeAgents: this.activeCount,
      maintenancePaused: this.store.maintenancePaused,
      activeMaintenanceAgents: [...this.active.values()].filter(
        (a) => a.job.role === "maintenance",
      ).length,
      stopping: this.stopping,
      projects: this.config.repositories.map((r) => ({
        id: r.id,
        name: r.id,
        repository: r.github,
        nodes: this.config.master
          ? {
              lead: this.stageStatus(r, "execution"),
              review: this.stageStatus(r, "review"),
              merge: this.stageStatus(r, "merge"),
            }
          : undefined,
        paused:
          !!this.authHold(r.id) ||
          this.store.get<boolean>(`pause:${r.id}`) === true,
        auth: this.authHold(r.id),
        effectivePaused: this.paused(r.id),
        activeAgents: [...this.active.values()].filter(
          (a) => a.job.repo === r.id,
        ).length,
        ticketsUpdatedAt: this.dashboardState.get(r.id)?.updatedAt ?? null,
        ticketsStale: this.dashboardState.get(r.id)?.stale ?? true,
        tickets: this.dashboardTickets(r, jobs),
        maintenance: jobs
          .filter((j) => j.repo === r.id && j.role === "maintenance")
          .reverse()
          .map((j) => ({
            id: j.id,
            theme:
              maintenanceDirections.find(
                (d) => d.id === j.maintenance?.direction,
              )?.focus ?? "General maintenance",
            status: j.status,
            summary: j.summary ?? null,
            startedAt: j.startedAt,
            updatedAt: j.updatedAt,
            from: j.maintenance?.from ?? null,
            to: j.maintenance?.to ?? null,
          })),
      })),
    };
  }
  private resumeCommand(r: Repo, job: Job, threadId: string) {
    const remote = job.node && job.node !== this.localNode;
    if (remote && !job.nodeCwd) return null;
    const agy = job.route?.provider === "antigravity";
    const command = remote
      ? (job.nodeCommand ?? job.nodeCodexCommand ?? (agy ? "agy" : "codex"))
      : agy
        ? (this.config.antigravity?.command ?? "agy")
        : this.config.codex.command;
    const workspace =
      job.workspace && !this.store.get(`cleaned:${job.id}`)
        ? job.workspace.path
        : undefined;
    if (agy) {
      if (job.workspace && !workspace) return null;
      const cwd = job.nodeCwd ?? workspace ?? r.path;
      return `cd -- ${shellArgument(cwd)} && ${shellArgument(command)} --conversation ${shellArgument(threadId)}`;
    }
    return [
      command,
      "resume",
      threadId,
      "--cd",
      job.nodeCwd ?? r.path,
      ...(workspace ? ["--add-dir", workspace] : []),
    ]
      .map(shellArgument)
      .join(" ");
  }
  private dashboardTickets(r: Repo, jobs: Job[]): DashboardTicket[] {
    const history = jobs.filter(
      (j) => j.repo === r.id && (j.role === "execution" || j.role === "review"),
    );
    const cached = this.dashboardState.get(r.id)?.issues;
    const identities = new Map(
      [...(cached?.values() ?? [])].flatMap(
        (issue) =>
          [
            [issue.id, issue.id],
            [issue.identifier, issue.id],
          ] as [string, string][],
      ),
    );
    const ids = new Set([
      ...(cached?.keys() ?? []),
      ...history.map((j) => identities.get(j.issueId) ?? j.issueId),
      ...jobs
        .filter((j) => j.repo === r.id)
        .flatMap((j) => j.createdIssueIds ?? [])
        .map((id) => identities.get(id) ?? id),
    ]);
    const latestTime = (ticket: DashboardTicket) =>
      Date.parse(
        (ticket.column === "done" ? ticket.completedAt : null) ??
          ticket.updatedAt ??
          "",
      ) || 0;
    const columns = [
      "todo",
      "in_progress",
      "ready_to_merge",
      "review",
      "blocked",
      "done",
    ] as const;
    const tickets: DashboardTicket[] = [];
    for (const id of ids) {
      const active = [...this.active.values()].find(
        (a) =>
          a.job.repo === r.id &&
          (identities.get(a.job.issueId) ?? a.job.issueId) === id &&
          a.issue,
      );
      const issue = cached?.get(id) ?? active?.issue;
      const state = issue?.state ?? null;
      const column = columns.find((key) => r.states[key] === state);
      if (!column) continue;
      const previous = history
        .filter((j) => (identities.get(j.issueId) ?? j.issueId) === id)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
      const agent = active?.job ?? previous;
      const blockedAt =
        issue?.stateHistory
          ?.filter((entry) => entry.state === r.states.blocked)
          .map((entry) => entry.startedAt)
          .sort()
          .at(-1) ?? null;
      tickets.push({
        id,
        identifier: issue?.identifier ?? previous?.identifier ?? id,
        title: issue?.title ?? previous?.identifier ?? id,
        url: issue?.url ?? "",
        role:
          agent?.role === "execution" || agent?.role === "review"
            ? agent.role
            : null,
        agentStatus: active
          ? "running"
          : agent?.status === "running"
            ? "waiting"
            : (agent?.status ?? null),
        resumeNode:
          agent?.node && agent.node !== this.localNode ? agent.node : null,
        provider: agent
          ? ((agent.pendingRoute ?? agent.route)?.provider ?? "codex")
          : undefined,
        resumeCommand:
          agent && agent.threadId
            ? this.resumeCommand(r, agent, agent.threadId)
            : null,
        column,
        state,
        needsHumanReview:
          issue?.labels.includes(this.config.linear.needs_human_label) ?? false,
        noAutoPickupLabel: issue?.labels.includes(
          this.config.linear.no_auto_pickup_label,
        )
          ? this.config.linear.no_auto_pickup_label
          : null,
        startedAt:
          active?.startedAt ?? issue?.startedAt ?? previous?.startedAt ?? null,
        updatedAt: issue?.updatedAt ?? null,
        completedAt: issue?.completedAt ?? null,
        blockedAt,
      });
    }
    return tickets.sort((a, b) => latestTime(b) - latestTime(a));
  }
  private async pollDashboard(r: Repo) {
    const previous = this.dashboardState.get(r.id);
    try {
      const todo = await this.linear.listIssues({
        team: r.team,
        project: r.project,
        state: r.states.todo,
      });
      const issues = new Map(todo.map((issue) => [issue.id, issue]));
      const ids = new Set(
        this.store
          .jobs()
          .filter((j) => j.repo === r.id)
          .flatMap((j) => [
            ...(j.role === "execution" || j.role === "review"
              ? [j.issueId]
              : []),
            ...(j.createdIssueIds ?? []),
          ]),
      );
      for (const id of ids) {
        if (
          issues.has(id) ||
          [...issues.values()].some((issue) => issue.identifier === id)
        )
          continue;
        const issue = await this.linear.getIssue(id);
        issues.set(issue.id, issue);
      }
      this.dashboardState.set(r.id, {
        issues,
        updatedAt: new Date().toISOString(),
        stale: false,
      });
      return true;
    } catch (error) {
      this.dashboardState.set(r.id, {
        issues: previous?.issues ?? new Map(),
        updatedAt: previous?.updatedAt ?? null,
        stale: true,
      });
      this.log("dashboard_poll_error", { repo: r.id, error: String(error) });
      if (error instanceof SharedAuthError) this.holdForAuth(error, r.id);
      return false;
    }
  }
  stop(force = false) {
    this.stopping = true;
    if (force) for (const a of this.active.values()) a.abort.abort();
  }
  get busy(): boolean {
    return this.active.size > 0 || this.flushing !== undefined;
  }
  setPaused(repo: string, paused: boolean, maintenanceOnly = false) {
    if (repo !== "all" && !this.config.repositories.some((r) => r.id === repo))
      throw new Error(`Unknown repository ${repo}`);
    this.store.setPaused(repo, paused, maintenanceOnly);
    this.applyPause();
    this.log("pause_changed", { repo, paused, maintenanceOnly });
  }
  private applyPause() {
    for (const r of this.config.repositories) {
      const paused = this.paused(r.id);
      if (this.pauseStates.get(r.id) !== paused) {
        this.pauseStates.set(r.id, paused);
        // Resume on the next poll while retaining external-service backoffs.
        if (!paused) {
          for (const key of this.next.keys())
            if (key.startsWith(`${r.id}:`)) this.next.delete(key);
          this.next.delete(`dashboard:${r.id}`);
        }
      }
    }
    const maintenancePaused = this.store.maintenancePaused;
    for (const a of this.active.values())
      if (
        this.store.get<boolean>("pause:all") ||
        this.store.get<boolean>(`pause:${a.job.repo}`) ||
        (maintenancePaused && a.job.role === "maintenance")
      )
        a.abort.abort();
    if (this.nodeTransport) {
      for (const job of this.store.jobs())
        if (
          job.node &&
          job.nodeOperation?.kind === "run" &&
          (this.store.get<boolean>("pause:all") ||
            this.store.get<boolean>(`pause:${job.repo}`))
        )
          this.nodeTransport.cancel(job.node, job.nodeOperation.id);
    }
  }
  async drain() {
    await Promise.allSettled([...this.active.values()].map((a) => a.promise));
    await this.flush();
  }
  recover() {
    this.recoverSharedTargets();
    for (const j of this.store.jobs())
      if (j.status === "running") {
        j.status = "waiting";
        if (j.role === "review" && !j.nodeOperation && !j.reviewRetry)
          j.fingerprint = undefined;
        this.store.save(j);
      }
    this.log("recovered", { jobs: this.store.jobs().length });
  }
  private recoverSharedTargets() {
    for (const r of this.config.repositories) {
      const projects = targetProjects(this.config, r);
      if (projects.length < 2 || projects[0] !== r) continue;
      const scope = targetKey(r);
      const marker = `target_initialized:${scope}`;
      if (this.store.get(marker)) continue;
      const previous =
        projects.find((p) => this.store.get(`merge_observation:${p.id}`)) ??
        projects.find((p) => this.store.get(`merge_group:${p.id}`)) ??
        projects.find((p) => this.store.get(`merge_repair_group:${p.id}`)) ??
        projects.find((p) => this.store.get(`health:${p.id}`));
      this.store.transaction(() => {
        if (previous) {
          for (const prefix of [
            "health",
            "target_ci_observation",
            "merge_next",
            "merge_group",
            "merge_repair_group",
            "merge_observation",
          ]) {
            const value = this.store.get(`${prefix}:${previous.id}`);
            const key = `${prefix}:${scope}`;
            if (value !== undefined && this.store.get(key) === undefined)
              this.store.set(key, value);
          }
        }
        this.store.set(marker, true);
      });
    }
  }
  private count(role: Job["role"], repo: string) {
    return [...this.active.values()].filter(
      (a) => a.job.role === role && a.job.repo === repo,
    ).length;
  }
  private countDispatched(role: Job["role"], repo: string) {
    // A detached waiter can leave a live turn on the worker.
    return (
      this.count(role, repo) +
      this.store
        .jobs()
        .filter(
          (job) =>
            job.repo === repo &&
            job.role === role &&
            !this.active.has(job.id) &&
            (this.hasNodeOperation(job, "prepare") ||
              this.hasNodeOperation(job, "run")),
        ).length
    );
  }
  private due(key: string, seconds: number, now: number) {
    if (!this.retryReady(key, now)) return false;
    if (now < (this.next.get(key) ?? 0)) return false;
    this.next.set(key, now + seconds * 1000);
    return true;
  }
  private retryReady(key: string, now: number) {
    return now >= (this.backoffs.get(key)?.until ?? 0);
  }
  private backoff(key: string, seconds: number, now: number) {
    const failures = (this.backoffs.get(key)?.failures ?? 0) + 1;
    const retryInMs = retry.createTimeout(failures, {
      factor: 2,
      minTimeout: seconds * 1000,
      maxTimeout: Math.max(seconds * 1000, 15 * 60 * 1000),
      randomize: true,
    });
    const until = now + retryInMs;
    this.backoffs.set(key, { failures, until });
    return { failures, retryInMs, retryAt: new Date(until).toISOString() };
  }
  private paused(repo: string) {
    return (
      !!this.authHold("all") ||
      !!this.authHold(repo) ||
      this.store.get<boolean>("pause:all") === true ||
      this.store.get<boolean>(`pause:${repo}`) === true
    );
  }
  private authHold(scope: string) {
    return this.store.get<AuthHold | null>(`auth:${scope}`) ?? undefined;
  }
  private holdForAuth(error: SharedAuthError, repo?: string, node?: string) {
    const scope =
      (error.service === "GitHub" || error.service === "Antigravity") && repo
        ? repo
        : "all";
    if (this.authHold(scope)) return;
    this.store.set(`auth:${scope}`, { service: error.service, node });
    this.log("auth_required", { repo: scope, service: error.service });
  }
  private async resumeAuth(scope: string, repo?: Repo) {
    const hold = this.authHold(scope);
    if (!hold?.resumeRequested || this.stopping) return;
    if (hold.service === "Codex" && this.activeCount) return;
    try {
      switch (hold.service) {
        case "Linear":
          await this.linear.reconnect();
          break;
        case "Codex":
          await this.runner.reloadAuthentication();
          break;
        case "Antigravity":
          // Remote login is local to that node. Its next run verifies Resume.
          if (!hold.node) {
            if (!this.agy) throw new Error("Antigravity runner unavailable");
            await this.agy.checkAuth();
          }
          break;
        case "GitHub":
          await this.github(repo!).masterHealth();
          break;
      }
      this.store.set(`auth:${scope}`, null);
      if (scope === "all") this.backoffs.delete("outbox");
      const scopes = repo ? [repo] : this.config.repositories;
      for (const r of scopes) {
        this.backoffs.delete(`repo:${r.id}`);
        this.backoffs.delete(`dashboard:${r.id}`);
        for (const key of this.next.keys())
          if (key.startsWith(`${r.id}:`) || key === `dashboard:${r.id}`)
            this.next.delete(key);
      }
      this.log("auth_resumed", { repo: scope, service: hold.service });
    } catch {
      this.store.set(`auth:${scope}`, {
        service: hold.service,
        node: hold.node,
      });
      this.log("auth_resume_failed", { repo: scope, service: hold.service });
    }
  }
  private dispatchStopped(repo: string) {
    return this.stopping || this.paused(repo);
  }
  private skipIssue(issue: LinearIssue, ready = false) {
    return (
      (!ready && issue.labels.includes(this.config.linear.needs_human_label)) ||
      issue.labels.includes(this.config.linear.no_auto_pickup_label)
    );
  }
  private job(repo: string, issueId: string, role: Job["role"]) {
    return this.store
      .jobs()
      .find((j) => j.repo === repo && j.issueId === issueId && j.role === role);
  }
  private create(
    r: Repo,
    issue: Pick<LinearIssue, "id" | "identifier">,
    role: Job["role"],
  ): Job {
    const now = new Date().toISOString();
    return {
      id: randomUUID(),
      repo: r.id,
      issueId: issue.id,
      identifier: issue.identifier,
      role,
      status: "waiting",
      startedAt: now,
      updatedAt: now,
    };
  }
  private sync(change: Omit<Sync, "id">) {
    const pending = this.store.get<Sync[]>("outbox") ?? [];
    pending.push({ id: randomUUID(), ...change });
    this.store.set("outbox", pending);
  }
  flush() {
    this.flushing ??= this.flushOutbox().finally(() => {
      this.flushing = undefined;
    });
    return this.flushing;
  }
  private async flushOutbox() {
    if (this.authHold("all")?.service === "Linear") return;
    let pending = this.store.get<Sync[]>("outbox") ?? [];
    while (pending.length) {
      const item = pending[0];
      // A Lead can post the question before its state/label write fails.
      // Recheck on comment-only retries too, in case the acknowledgement was lost.
      let posted = false;
      const question = item.question;
      const current =
        item.fromStates || question
          ? await this.linear.getIssue(
              item.issueId,
              question
                ? (body) => {
                    if (
                      body.trim() === question ||
                      body.trim() === item.comment
                    )
                      posted = true;
                  }
                : undefined,
            )
          : undefined;
      if (
        !item.fromStates ||
        (current && item.fromStates.includes(current.state))
      ) {
        if (item.state || item.labels || item.addLabels || item.removeLabels)
          await this.linear.updateIssue(item.issueId, {
            state: item.state,
            labels: item.labels,
            ...(item.addLabels ? { addLabels: item.addLabels } : {}),
            ...(item.removeLabels ? { removeLabels: item.removeLabels } : {}),
          });
        // Persist the comment-only remainder after applying an issue transition.
        if (item.fromStates && item.comment) {
          this.store.set(
            "outbox",
            (this.store.get<Sync[]>("outbox") ?? []).map((change) =>
              change.id === item.id
                ? {
                    id: item.id,
                    issueId: item.issueId,
                    comment: item.comment,
                    question,
                  }
                : change,
            ),
          );
        }
        if (item.comment && !posted)
          await this.linear.comment(item.issueId, item.comment);
      }
      pending = (this.store.get<Sync[]>("outbox") ?? []).filter(
        (x) => x.id !== item.id,
      );
      this.store.set("outbox", pending);
    }
  }
  async tick(now = Date.now()) {
    // CLI pause flags must interrupt active turns even during sync cooldowns.
    this.applyPause();
    await this.resumeAuth("all");
    const started = Date.now();
    const completedAt = () => now + Date.now() - started;
    if (!this.retryReady("outbox", now)) return;
    try {
      await this.flush();
      this.backoffs.delete("outbox");
    } catch (error) {
      if (error instanceof SharedAuthError) {
        this.holdForAuth(error);
        return;
      }
      this.log("sync_error", {
        error: String(error),
        ...this.backoff(
          "outbox",
          this.config.polling.linear_seconds,
          completedAt(),
        ),
      });
      return;
    }
    if (this.stopping) return;
    const polledTargets = new Set<string>();
    for (const r of this.config.repositories) {
      if (!this.paused("all")) await this.resumeAuth(r.id, r);
      const repositoryPoll = `repo:${r.id}`;
      const scope = targetStateId(this.config, r, this.store);
      const pollsTarget =
        !polledTargets.has(scope) &&
        targetProjects(this.config, r).find(
          (project) => !this.paused(project.id),
        )?.id === r.id;
      if (!this.paused(r.id) && this.retryReady(repositoryPoll, now)) {
        if (pollsTarget) polledTargets.add(scope);
        let interval = this.config.polling.linear_seconds;
        try {
          if (
            pollsTarget &&
            this.due(
              `${scope}:health`,
              this.config.polling.master_ci_seconds,
              now,
            )
          ) {
            interval = this.config.polling.master_ci_seconds;
            await this.health(r);
          }
          if (
            this.due(`${r.id}:github`, this.config.polling.github_seconds, now)
          ) {
            interval = this.config.polling.github_seconds;
            await this.cleanup(r);
            if (pollsTarget) await this.merge(r, completedAt());
          }
          if (
            this.due(`${r.id}:review`, this.config.polling.review_seconds, now)
          ) {
            interval = this.config.polling.review_seconds;
            await this.reviews(r, completedAt());
          }
          if (
            this.due(`${r.id}:linear`, this.config.polling.linear_seconds, now)
          ) {
            interval = this.config.polling.linear_seconds;
            await this.executions(r, completedAt());
          }
          interval = this.config.polling.linear_seconds;
          await this.maintenance(r, now);
          this.backoffs.delete(repositoryPoll);
        } catch (error) {
          if (error instanceof SharedAuthError) {
            this.holdForAuth(error, r.id);
            continue;
          }
          // A failed poll must remain a gate on subsequent ticks, even when
          // the failed lane's original deadline has not arrived yet.
          for (const key of this.next.keys())
            if (key.startsWith(`${r.id}:`)) this.next.delete(key);
          if (pollsTarget) this.next.delete(`${scope}:health`);
          const snapshot = this.dashboardState.get(r.id);
          if (snapshot) snapshot.stale = true;
          this.log("poll_error", {
            repo: r.id,
            error: String(error),
            ...this.backoff(repositoryPoll, interval, completedAt()),
          });
        }
      }
      if (
        this.config.dashboard.enabled &&
        !this.paused(r.id) &&
        this.retryReady(repositoryPoll, now) &&
        this.due(
          `dashboard:${r.id}`,
          this.config.polling.dashboard_seconds,
          now,
        )
      ) {
        const key = `dashboard:${r.id}`;
        if (await this.pollDashboard(r)) this.backoffs.delete(key);
        else
          this.log("dashboard_poll_backoff", {
            repo: r.id,
            ...this.backoff(
              key,
              this.config.polling.dashboard_seconds,
              completedAt(),
            ),
          });
      }
    }
  }
  private launch(
    j: Job,
    fn: (signal: AbortSignal) => Promise<void>,
    issue?: LinearIssue,
  ) {
    if (this.dispatchStopped(j.repo) || this.active.has(j.id)) return;
    j.status = "running";
    this.store.save(j);
    const abort = new AbortController();
    const promise = Promise.resolve()
      .then(() => fn(abort.signal))
      .catch((error) => {
        j.summary = String(error);
        if (error instanceof SharedAuthError) this.holdForAuth(error, j.repo);
        if (
          error instanceof NodeAuthError &&
          error.error.service === "Antigravity"
        )
          this.holdForAuth(error.error, j.repo, error.node);
        const interruptedNode =
          error instanceof NodeInterruptedError ||
          error instanceof NodeAuthError;
        const terminalNodeOperation =
          interruptedNode ||
          error instanceof NodeCommandError ||
          (j.nodeOperation?.kind === "run" && error instanceof JobFailure);
        const save = () =>
          terminalNodeOperation ? this.saveAgentResult(j) : this.store.save(j);
        if (
          abort.signal.aborted ||
          ((!j.node || j.node === this.localNode) && this.runner.failure) ||
          error instanceof SharedAuthError ||
          error instanceof NodeUnavailableError ||
          interruptedNode ||
          (!terminalNodeOperation && this.hasNodeOperation(j))
        ) {
          j.status = "waiting";
          save();
        } else if (issue && (j.role === "execution" || j.role === "review")) {
          const r = this.config.repositories.find(
            (repo) => repo.id === j.repo,
          )!;
          const failure = error instanceof JobFailure ? error : undefined;
          if (
            failure?.kind === "transient" &&
            j.transientRetryAt === undefined
          ) {
            const interval =
              j.role === "execution"
                ? this.config.polling.linear_seconds
                : this.config.polling.review_seconds;
            j.transientRetryAt = Date.now() + interval * 1000;
            j.status = "waiting";
            save();
          } else {
            this.blockJob(r, j, failure);
          }
        } else {
          j.status = "failed";
          save();
        }
        this.log("job_error", {
          job: j.id,
          issue: j.identifier,
          error: String(error),
        });
      })
      .finally(() => {
        this.active.delete(j.id);
        this.log("job_finished", {
          job: j.id,
          issue: j.identifier,
          role: j.role,
          status: j.status,
        });
      });
    this.active.set(j.id, {
      job: j,
      abort,
      promise,
      issue,
      startedAt: new Date().toISOString(),
    });
    this.log("job_started", { job: j.id, issue: j.identifier, role: j.role });
  }
  private blockJob(r: Repo, j: Job, failure?: JobFailure, question?: string) {
    const review = j.role === "review";
    const provider =
      j.route?.provider === "antigravity" ? "Antigravity" : "Codex";
    const phase = review ? "Independent review" : "Execution";
    const queue = review ? r.states.review : r.states.todo;
    const node = this.jobNode(r, j.role, j);
    const kind = failure?.kind;
    const needsHuman =
      !!question ||
      kind === "permission" ||
      failure?.detail === codexHumanInputError;
    let reason = question ?? failure?.detail;
    if (kind === "missing-thread")
      reason = `The saved ${provider} session could not be loaded. Add \`${newSessionLabel}\` to start a fresh session.`;
    if (kind === "transient")
      reason = `The service or connection failed again after one retry. ${reason ?? "Check connectivity on this node."}`;
    if (kind === "permission") {
      const attempts =
        (j.reviewRetry?.denials ?? 0) > maxReviewPermissionRetries
          ? "denied tool approval again after two retries"
          : "denied tool approval without a resumable conversation";
      reason = `The Antigravity session was ${attempts}. ${failure?.detail ? failure.detail + " " : ""}Check the saved session and resolve the permission before clearing \`${this.config.linear.needs_human_label}\`.`;
    }
    reason ??=
      "Operation and cause unknown. Check the runner diagnostics and saved session on this node.";
    const pr = j.prNumber
      ? ` PR: https://github.com/${r.github}/pull/${j.prNumber}.`
      : "";
    const reviewCheck =
      review && pr
        ? " Check any posted review against the current PR head and its decision before resuming. A stopped run does not grant approval."
        : "";
    j.status = "blocked";
    j.transientRetryAt = undefined;
    this.saveAgentResult(j, () => {
      this.sync({
        issueId: j.issueId,
        state: r.states.blocked,
        fromStates: question
          ? [queue, r.states.in_progress, r.states.blocked]
          : review
            ? [queue]
            : j.awaitingWorkerProof
              ? [queue, r.states.in_progress, r.states.review]
              : [queue, r.states.in_progress],
        addLabels: needsHuman
          ? [this.config.linear.needs_human_label]
          : undefined,
        question,
        comment: `${phase} stopped. ${node} / ${provider}. ${reason}${pr}${reviewCheck} When resolved, move this issue to **${queue}** to continue.`,
      });
    });
  }
  private pendingTicketRecovery(issueId: string) {
    return this.store
      .get<Sync[]>("outbox")
      ?.some(
        (change) =>
          change.issueId === issueId &&
          (change.fromStates || change.removeLabels?.includes(newSessionLabel)),
      );
  }
  private runTicket(r: Repo, j: Job, issue: LinearIssue, input: RunInput) {
    const fresh = issue.labels.includes(newSessionLabel);
    return this.runAgent(
      r,
      j,
      {
        ...input,
        threadId: fresh ? undefined : j.threadId,
        onThread: (id) => {
          const changed = j.threadId !== id;
          j.threadId = id;
          this.store.transaction(() => {
            this.store.save(j);
            if (fresh && changed)
              this.sync({ issueId: issue.id, removeLabels: [newSessionLabel] });
          });
        },
      },
      issue.labels,
    );
  }
  private async includePendingRemoteIssues(
    r: Repo,
    role: Job["role"],
    issues: LinearIssue[],
  ) {
    // A worker may have advanced Linear before its result reaches the master.
    const pending = this.store
      .jobs()
      .filter(
        (job) =>
          job.repo === r.id &&
          job.role === role &&
          !this.active.has(job.id) &&
          (this.hasNodeOperation(job, "run") ||
            this.hasNodeOperation(job, "prepare")) &&
          this.nodeReady(this.jobNode(r, role, job)),
      );
    const included = new Set(issues.map((issue) => issue.id));
    for (const job of pending)
      if (!included.has(job.issueId))
        issues.push(await this.linear.getIssue(job.issueId));
  }
  async dependenciesReady(issue: LinearIssue, r: Repo): Promise<boolean> {
    for (const dep of issue.blockedBy) {
      const full = await this.linear.getIssue(dep.id);
      if (!full.prUrls.length) {
        const linked = this.store
          .jobs()
          .find(
            (j) =>
              j.issueId === full.id && j.role === "execution" && j.prNumber,
          );
        if (linked) {
          const target = this.config.repositories.find(
            (x) => x.id === linked.repo,
          );
          if (!target || full.state !== target.states.done) return false;
          const pr = await this.github(target).pr(linked.prNumber!);
          if (pr.state !== "MERGED" || pr.base !== target.branch) return false;
          continue;
        }
        if (full.state !== r.states.done) return false;
        if (!full.description.includes("[No PR required]")) return false;
        continue;
      }
      for (const url of full.prUrls) {
        const match = url.match(
          /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/,
        );
        if (!match) return false;
        const matches = this.config.repositories.filter(
          (x) => x.github.toLowerCase() === match[1].toLowerCase(),
        );
        // The new MCP returns project UUIDs even for slug-configured repositories.
        const mapped =
          matches.length > 1 && full.projectId
            ? await Promise.all(
                matches.map(async (x) => ({
                  repo: x,
                  id: await this.linear.projectId(x),
                })),
              )
            : [];
        const target =
          matches.length === 1
            ? matches[0]
            : (mapped.find((x) => x.id === full.projectId)?.repo ??
              matches.find((x) => this.job(x.id, full.id, "execution")) ??
              (matches.every(
                (x) =>
                  x.branch === matches[0].branch &&
                  x.states.done === matches[0].states.done,
              )
                ? matches[0]
                : undefined));
        if (!target || full.state !== target.states.done) return false;
        const pr = await this.github(target).pr(Number(match[2]));
        if (pr.state !== "MERGED" || pr.base !== target.branch) return false;
      }
    }
    return true;
  }
  private async executions(r: Repo, now: number) {
    if (this.dispatchStopped(r.id)) return;
    const c = this.config;
    let issues = await this.linear.listIssues({
      team: r.team,
      project: r.project,
      state: r.states.todo,
    });
    if (
      this.store
        .jobs()
        .some(
          (j) =>
            j.repo === r.id && j.role === "execution" && j.status === "waiting",
        )
    )
      issues.push(
        ...(await this.linear.listIssues({
          team: r.team,
          project: r.project,
          state: r.states.in_progress,
        })),
      );
    await this.includePendingRemoteIssues(r, "execution", issues);
    issues.sort(
      (a, b) =>
        Number(b.title.startsWith("[CI repair]")) -
          Number(a.title.startsWith("[CI repair]")) ||
        Number(a.title.startsWith("[Maintenance]")) -
          Number(b.title.startsWith("[Maintenance]")),
    );
    for (const issue of issues) {
      if (this.dispatchStopped(r.id)) break;
      const old = this.job(r.id, issue.id, "execution");
      if (old && this.active.has(old.id)) continue;
      const recovering =
        old?.status === "waiting" && issue.state === r.states.in_progress;
      const canStart =
        (issue.state === r.states.todo || recovering) &&
        !this.skipIssue(issue) &&
        !this.pendingTicketRecovery(issue.id);
      const pending =
        old &&
        (this.hasNodeOperation(old, "prepare") ||
          this.hasNodeOperation(old, "run"));
      if (!this.nodeReady(this.jobNode(r, "execution", old))) continue;
      if (!pending) {
        if (!canStart) continue;
        if (
          this.countDispatched("execution", r.id) >=
          r.concurrency.execution_tickets
        )
          continue;
        if (old?.transientRetryAt && now < old.transientRetryAt) continue;
        if (old?.status === "failed" && old.fingerprint === issue.updatedAt)
          continue;
        if (old?.workspace && this.store.get(`cleaned:${old.id}`)) continue;
        if (!(await this.dependenciesReady(issue, r))) continue;
      }
      const j = old ?? this.create(r, issue, "execution");
      if (!pending) j.fingerprint = issue.updatedAt;
      this.launch(
        j,
        async (signal) => {
          const git = this.github(r);
          if (!j.workspace) {
            signal.throwIfAborted();
            if (this.jobNode(r, "execution", j) === this.localNode) {
              j.workspace = await git.prepare(issue.identifier);
            } else {
              j.workspace = await this.dispatchJob(
                r,
                j,
                "prepare",
                (node, id) =>
                  this.nodeTransport!.dispatch(node, id, {
                    ...this.nodeRepository(r),
                    kind: "prepare",
                    issueIdentifier: issue.identifier,
                  }),
              );
              this.saveAgentResult(j);
            }
          }
          if (!canStart && !this.hasNodeOperation(j, "run")) {
            j.status = "waiting";
            this.store.save(j);
            return;
          }
          this.store.save(j);
          const response = await this.runTicket(r, j, issue, {
            title: `${issue.identifier} · Lead`,
            cwd: r.path,
            writableRoots: [j.workspace.path],
            outputFormat: "text",
            skills: [executionSkill],
            developerInstructions: renderPrompt("execution-instructions"),
            prompt: executionPrompt(c, r, issue, j),
            signal,
          });
          if (response.outcome === "interrupted") {
            j.status = "waiting";
            this.saveAgentResult(j);
            return;
          }
          const question =
            response.outcome === "completed" || response.outcome === "blocked"
              ? blockedQuestion(response.text)
              : undefined;
          if (question) {
            j.summary = question;
            j.awaitingWorkerProof = false;
            this.blockJob(r, j, undefined, question);
            return;
          }
          if (response.outcome !== "completed")
            throw agentFailure(response, `Agent ${response.outcome}`);
          // A turn may complete normally after a required MCP operation failed.
          // Only the Lead knows whether it recovered or is simply waiting on CI.
          const toolBlock = response.text
            ?.trim()
            .split(/\r?\n/)
            .at(-1)
            ?.match(/^SYMPHONY_BLOCKED_MCP(?: (\S+))?$/);
          if (toolBlock) {
            const operation = linearOperation(toolBlock[1]);
            const action = operation
              ? `Linear MCP ${operation.action} (${operation.tool})`
              : "MCP operation (unknown)";
            throw JobFailure.handoff(
              `Required ${action} failed and remains unresolved. Check tool access on this node before retrying`,
            );
          }
          const latest = await this.linear.getIssue(issue.id);
          const pr = await git.findPr(j.workspace.branch);
          if (pr && pr.branch === j.workspace.branch && pr.base === r.branch)
            j.prNumber = pr.number;
          if (
            j.awaitingWorkerProof &&
            latest.state === r.states.in_progress &&
            !this.skipIssue(latest) &&
            response.text?.trim().split(/\r?\n/).at(-1) === requestReview
          ) {
            if (
              !pr ||
              pr.branch !== j.workspace.branch ||
              pr.base !== r.branch ||
              pr.state !== "OPEN" ||
              pr.draft ||
              !prChecksReady(pr)
            )
              throw JobFailure.handoff(
                "Antigravity delivery requires an open, verified PR on the ticket branch",
              );
            j.awaitingWorkerProof = false;
            j.status = "done";
            j.summary = response.text;
            j.transientRetryAt = undefined;
            this.saveAgentResult(j, () =>
              this.sync({
                issueId: issue.id,
                fromStates: [r.states.in_progress],
                state: r.states.review,
              }),
            );
            return;
          }
          j.awaitingWorkerProof = false;
          j.summary = response.text;
          j.fingerprint = latest.updatedAt;
          j.transientRetryAt = undefined;
          j.status =
            latest.state === r.states.review ||
            latest.state === r.states.ready_to_merge ||
            latest.state === r.states.done
              ? "done"
              : latest.state === r.states.blocked ||
                  latest.labels.includes(c.linear.needs_human_label)
                ? "blocked"
                : latest.state === r.states.in_progress
                  ? "waiting"
                  : "blocked";
          if (latest.state === r.states.todo && !this.skipIssue(latest)) {
            this.blockJob(
              r,
              j,
              JobFailure.handoff(
                "The Lead finished without advancing the ticket from Todo",
              ),
            );
            return;
          }
          this.saveAgentResult(j);
        },
        issue,
      );
    }
  }
  private async leadWorktreeStatus(r: Repo, job: Job) {
    const node = this.jobNode(r, "execution", job);
    if (node === this.localNode)
      return this.githubFactory(r).worktreeStatus(job.workspace!.path);
    if (!this.nodeTransport || !this.nodeReady(node)) return;
    const key = `review_worktree_check:${job.id}`;
    const id = this.store.get<string>(key) ?? randomUUID();
    this.store.set(key, id);
    try {
      const status = await this.nodeTransport.dispatch(node, id, {
        ...this.nodeRepository(r),
        kind: "worktree-status",
        issueIdentifier: job.identifier,
      });
      this.store.set(key, null);
      this.nodeTransport.acknowledge(node, id);
      return status;
    } catch (error) {
      if (error instanceof NodeUnavailableError) return;
      this.store.set(key, null);
      this.nodeTransport.acknowledge(node, id);
      throw error;
    }
  }
  private reviewNumber(r: Repo, issue: LinearIssue, execution?: Job) {
    const own = issue.prUrls
      .map((url) =>
        url.match(
          new RegExp(
            `^https://github\\.com/${r.github.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/pull/(\\d+)`,
          ),
        ),
      )
      .find(Boolean);
    return execution?.prNumber ?? (own ? Number(own[1]) : undefined);
  }
  private async reviews(r: Repo, now: number) {
    if (this.dispatchStopped(r.id)) return;
    const issues = await this.linear.listIssues({
      team: r.team,
      project: r.project,
      state: r.states.review,
    });
    await this.includePendingRemoteIssues(r, "review", issues);
    for (const issue of issues) {
      const old = this.job(r.id, issue.id, "review");
      if (old && this.active.has(old.id)) continue;
      if (old?.fingerprint)
        old.fingerprint = reviewFingerprint(old.fingerprint);
      const pending = old && this.hasNodeOperation(old, "run");
      if (
        !pending &&
        this.countDispatched("review", r.id) +
          this.countDispatched("merge", r.id) >=
          r.concurrency.reviews
      )
        continue;
      const execution = this.job(r.id, issue.id, "execution");
      if (
        !pending &&
        (issue.state !== r.states.review ||
          this.skipIssue(issue) ||
          this.pendingTicketRecovery(issue.id) ||
          (execution &&
            (this.active.has(execution.id) ||
              this.hasNodeOperation(execution, "prepare") ||
              this.hasNodeOperation(execution, "run"))))
      )
        continue;
      // A Lead may have written Linear before the CLI failed or the launcher
      // crashed. Only a verified completion can admit this Antigravity delivery.
      if (!pending && execution?.awaitingWorkerProof) {
        this.sync({
          issueId: issue.id,
          fromStates: [r.states.review],
          state: r.states.blocked,
          comment: `The Antigravity Lead did not complete delivery verification. Return the ticket to ${r.states.todo} to resume the Lead before independent review.`,
        });
        continue;
      }
      const number = pending
        ? old.prNumber
        : this.reviewNumber(r, issue, execution);
      if (!number) {
        if (execution?.workspace)
          this.sync({
            issueId: issue.id,
            fromStates: [r.states.review],
            state: r.states.todo,
            comment:
              "No delivery PR found. Push the ticket branch and link its PR before requesting review.",
          });
        continue;
      }
      const git = this.github(r);
      const j = old ?? this.create(r, issue, "review");
      let inconsistentReview = false;
      if (!pending) {
        if (old?.transientRetryAt && now < old.transientRetryAt) continue;
        const pr = await git.pr(number);
        if (pr.state !== "OPEN" || pr.base !== r.branch || pr.draft) continue;
        const context = await git.reviewContext(number);
        const descriptionKey = reviewDescription(issue.description);
        const fingerprint = JSON.stringify([
          pr.head,
          issue.title,
          descriptionKey,
          issue.labels.filter((label) => label !== newSessionLabel),
          context.fingerprint,
        ]);
        if (
          old?.fingerprint === fingerprint &&
          old.status !== "blocked" &&
          old.status !== "waiting"
        )
          continue;
        if (execution?.workspace) {
          const status = await this.leadWorktreeStatus(r, execution);
          if (!status) continue;
          if (
            !status.clean ||
            status.head !== pr.head ||
            pr.branch !== execution.workspace.branch
          ) {
            this.sync({
              issueId: issue.id,
              fromStates: [r.states.review],
              state: r.states.todo,
              comment: `Delivery check for PR #${number}: Lead worktree ${status.clean ? "clean" : "has uncommitted changes"}, local HEAD ${status.head}; PR branch ${pr.branch} at ${pr.head}. Commit and push intended changes to ${execution.workspace.branch}, then verify CI before requesting review.`,
            });
            continue;
          }
        }
        if (!prChecksReady(pr)) {
          if (pr.checks === "failure")
            this.sync({
              issueId: issue.id,
              state: r.states.todo,
              comment: `PR #${number} CI failed on ${pr.head}; Lead must repair the failure within the existing contract before independent review.`,
            });
          // Pending/missing CI is polled by code, not an agent-level blocker.
          continue;
        }
        const [, previousTitle, previousDescription] =
          j.reviewRetry && j.fingerprint
            ? (JSON.parse(j.fingerprint) as string[])
            : [];
        if (
          (j.status === "waiting" || j.status === "blocked") &&
          j.reviewRetry &&
          j.reviewAttempt &&
          j.prNumber === number &&
          j.head === pr.head &&
          previousTitle === issue.title &&
          previousDescription === descriptionKey &&
          !issue.labels.includes(newSessionLabel)
        ) {
          // An owner requeue renews the budget, not the publication identity.
          if (j.status === "blocked") j.reviewRetry.denials = 0;
          const prefix = `[symphony-review ${j.reviewAttempt} `;
          const attemptReviews = context.reviews.filter((review) =>
            review.body.includes(prefix),
          );
          const [posted, conflict] = postedReviewDecisions.filter((decision) =>
            hasPostedReview(attemptReviews, pr.head, j.reviewAttempt, decision),
          );
          inconsistentReview = !!(
            conflict ||
            (!posted && attemptReviews.length) ||
            (j.reviewRetry.postedDecision &&
              j.reviewRetry.postedDecision !== posted)
          );
          j.reviewRetry.postedDecision ??= posted;
        } else {
          j.reviewAttempt = randomUUID();
          j.reviewRetry = undefined;
        }
        j.fingerprint = fingerprint;
        j.prNumber = number;
        j.head = pr.head;
      }
      if (!this.nodeReady(this.jobNode(r, "review", j))) continue;
      const [head, title, description] = JSON.parse(j.fingerprint!) as [
        string,
        string,
        string,
      ];
      const deliveryChanged = (current: PrInfo, latestIssue: LinearIssue) =>
        current.state !== "OPEN" ||
        current.base !== r.branch ||
        current.draft ||
        !prChecksReady(current) ||
        current.head !== head ||
        reviewDescription(latestIssue.description) !== description ||
        latestIssue.title !== title ||
        latestIssue.state !== r.states.review ||
        this.skipIssue(latestIssue) ||
        (j.reviewRetry &&
          this.reviewNumber(
            r,
            latestIssue,
            this.job(r.id, issue.id, "execution"),
          ) !== number);
      this.launch(
        j,
        async (signal) => {
          if ((j.reviewRetry?.denials ?? 0) > maxReviewPermissionRetries)
            throw new JobFailure(
              "Antigravity review permission retries exhausted",
              "permission",
            );
          if (inconsistentReview)
            throw JobFailure.handoff(
              "GitHub COMMENT review evidence changed or conflicts for the current attempt",
            );
          const common = contract(this.config, r);
          const postedDecision = j.reviewRetry?.postedDecision;
          const prompt = [
            postedDecision
              ? undefined
              : reviewPrompt(common, issue, number, head, j.reviewedHead),
            j.reviewRetry
              ? renderPrompt("antigravity/retry", {
                  identifier: issue.identifier,
                  pr: number,
                  head,
                  attempt: j.reviewAttempt,
                  decision: postedDecision ?? "none",
                })
              : undefined,
          ]
            .filter(Boolean)
            .join("\n");
          const response = await this.runTicket(r, j, issue, {
            title: `${issue.identifier} · Review`,
            cwd: r.path,
            developerInstructions: common,
            prompt,
            ...(postedDecision ? { reviewPosted: true } : {}),
            signal,
          });
          if (response.outcome === "interrupted") {
            j.status = "waiting";
            if (!j.reviewRetry) j.fingerprint = undefined;
            this.saveAgentResult(j);
            return;
          }
          if (
            response.outcome === "blocked" &&
            response.failure === "permission" &&
            j.route?.provider === "antigravity" &&
            j.threadId &&
            j.threadId === response.threadId
          ) {
            const retained = (j.reviewRetry ??= { denials: 0 });
            if (++retained.denials > maxReviewPermissionRetries) {
              let current: PrInfo;
              let latest: LinearIssue;
              try {
                current = await git.pr(number);
                latest = await this.linear.getIssue(issue.id);
              } catch (error) {
                // Let the next successful poll validate the exhausted attempt.
                j.status = "waiting";
                this.saveAgentResult(j);
                if (error instanceof SharedAuthError) throw error;
                return;
              }
              // An obsolete denial must not block the replacement delivery.
              if (
                deliveryChanged(current, latest) ||
                latest.labels.includes(newSessionLabel)
              ) {
                j.status = "waiting";
                this.saveAgentResult(j);
                return;
              }
              throw new JobFailure(
                response.error ?? "Tool approval denied",
                "permission",
                failureDetail(response),
              );
            }
            j.status = "waiting";
            j.summary = response.error;
            this.saveAgentResult(j);
            return;
          }
          if (response.outcome !== "completed" || !response.result)
            throw agentFailure(response, `Review ${response.outcome}`);
          const result = response.result;
          if (
            (result.prNumber !== undefined ||
              j.route?.provider === "antigravity") &&
            result.prNumber !== number
          )
            throw JobFailure.handoff(
              "Reviewer did not return the assigned PR number",
            );
          j.transientRetryAt = undefined;
          j.summary = result.summary;
          j.status = "done";
          const current = await git.pr(number);
          const reviewedContext = await git.reviewContext(number);
          const latestIssue = await this.linear.getIssue(issue.id);
          if (deliveryChanged(current, latestIssue)) {
            j.fingerprint = undefined;
            this.saveAgentResult(j);
            return;
          }
          const decision =
            result.decision === "blocked" && result.humanDecision
              ? "blocked_human"
              : result.decision;
          if (postedDecision && decision !== postedDecision)
            throw JobFailure.handoff(
              "Reviewer result conflicts with the posted GitHub COMMENT review decision",
            );
          if (
            (result.decision !== "blocked" || postedDecision) &&
            !hasPostedReview(
              reviewedContext.reviews,
              head,
              j.reviewAttempt,
              decision,
            )
          )
            throw JobFailure.handoff(
              "Missing GitHub COMMENT review for the current attempt, decision and PR head",
            );
          j.reviewRetry = undefined;
          if (result.decision !== "blocked") j.reviewedHead = head;
          j.fingerprint = JSON.stringify([
            current.head,
            latestIssue.title,
            description,
            latestIssue.labels.filter((label) => label !== newSessionLabel),
            reviewedContext.fingerprint,
          ]);
          if (result.decision === "ready_to_merge") {
            this.sync({ issueId: issue.id, state: r.states.ready_to_merge });
            await this.flush();
          } else if (result.decision === "needs_human")
            this.sync({
              issueId: issue.id,
              addLabels: [this.config.linear.needs_human_label],
              comment: result.summary,
            });
          else if (result.decision === "needs_changes") {
            j.fingerprint = undefined;
            this.sync({
              issueId: issue.id,
              state: r.states.todo,
              comment: result.summary,
            });
          } else if (result.decision === "blocked") {
            j.fingerprint = undefined;
            this.sync({
              issueId: issue.id,
              state: r.states.blocked,
              addLabels: result.humanDecision
                ? [this.config.linear.needs_human_label]
                : undefined,
              comment: result.summary,
            });
          } else
            throw new JobFailure(`Invalid review decision: ${result.decision}`);
          this.saveAgentResult(j);
        },
        issue,
      );
    }
  }
  private async refreshTargetHealth(r: Repo, git = this.github(r)) {
    const scope = targetStateId(this.config, r, this.store);
    const sha = await git.targetCommit();
    const now = Date.now();
    const key = `target_ci_observation:${scope}`;
    let observation = this.store.get<CiObservation>(key);
    if (observation?.sha !== sha) {
      observation = { sha, firstSeenAt: now };
      this.store.set(key, observation);
    }
    const delay = r.target_ci_init_delay_seconds ?? 900;
    const initialized = now >= observation.firstSeenAt + delay * 1000;
    const health = await git.masterHealth({ sha, checkSkip: initialized });
    if (!initialized) {
      // Only a successful query started after the grace period can establish missing CI.
      delete health.missingRuns;
      if (
        r.target_ci_init_delay_seconds !== undefined &&
        health.status === "success"
      )
        health.status = "pending";
    }
    this.store.set(`health:${scope}`, health);
    return health;
  }
  private async health(r: Repo) {
    const scope = targetStateId(this.config, r, this.store);
    const projects = targetProjects(this.config, r);
    const h = await this.refreshTargetHealth(r);
    if (h.status !== "failure") return;
    const key = `incident:${scope}:${h.sha}`;
    const previous = this.store.get<string | Repair>(key);
    if (previous) {
      this.store.set(`repair:${scope}`, previous);
      return;
    }
    const title = (name: string) => `[CI repair] ${name} ${h.sha.slice(0, 12)}`;
    const sharedTitle = title(`${r.github.toLowerCase()}:${r.branch}`);
    let repair: Repair | undefined;
    let identifier: string | undefined;
    for (const project of projects) {
      const legacy = this.store.get<string>(`incident:${project.id}:${h.sha}`);
      if (typeof legacy === "string") {
        repair = { issueId: legacy, repoId: project.id, sha: h.sha };
        break;
      }
      const existing = (
        await this.linear.listIssues({
          team: project.team,
          project: project.project,
        })
      ).find((i) => i.title === title(project.id) || i.title === sharedTitle);
      if (existing) {
        repair = { issueId: existing.id, repoId: project.id, sha: h.sha };
        identifier = existing.identifier;
        break;
      }
    }
    if (!repair) {
      const project =
        projects.find((p) => p.auto_merge && !this.dispatchStopped(p.id)) ?? r;
      const issue = await this.linear.createIssue({
        team: project.team,
        project: project.project,
        title: projects.length === 1 ? title(project.id) : sharedTitle,
        state: project.states.todo,
        description: `The configured required CI failed on ${r.branch} commit ${h.sha}. ${h.url ?? ""}\nDiagnose logs using gh; restore the existing contract without broadening scope. If the test stage failed and the repository provides a test-only recovery path, use it. Verify the original failure is resolved before handing off or closing the repair. Reuse bounded CI retries only for evidenced transient failure. No automatic revert, deployment, or credential changes. Escalate decisions requiring the owner. Acceptance: required checks pass on the current target. If no PR is needed, use the shared workflow's CI repair completion conditions. This ticket is authorized as a master-CI repair. New commits may supersede this failure: recheck current target before changing code.`,
      });
      repair = { issueId: issue.id, repoId: project.id, sha: h.sha };
      identifier = issue.identifier;
    }
    this.store.transaction(() => {
      this.store.set(key, repair);
      this.store.set(`repair:${scope}`, repair);
    });
    this.log("master_ci_failed", {
      repo: repair.repoId,
      sha: h.sha,
      issue: identifier ?? repair.issueId,
    });
  }
  private currentRepair(r: Repo, health: TargetHealth): Repair | undefined {
    const scope = targetStateId(this.config, r, this.store);
    const repair = this.store.get<Repair | string>(`repair:${scope}`);
    if (typeof repair === "string")
      return { repoId: r.id, issueId: repair, sha: health.sha };
    return repair?.sha === health.sha ? repair : undefined;
  }
  private async merge(r: Repo, now = Date.now()) {
    if (this.dispatchStopped(r.id)) return;
    const projects = targetProjects(this.config, r);
    const eligible = projects.filter(
      (project) => project.auto_merge && !this.dispatchStopped(project.id),
    );
    if (!eligible.length) return;
    const scope = targetStateId(this.config, r, this.store);
    const health = this.store.get<TargetHealth>(`health:${scope}`);
    if (!health) return;
    const interval = this.config.merge.group_interval_minutes * 60000;
    const next = this.store.get<number>(`merge_next:${scope}`) ?? now;
    const scheduled = now >= next;
    if (scheduled)
      this.store.set(
        `merge_next:${scope}`,
        next + (Math.floor((now - next) / interval) + 1) * interval,
      );

    const key = `merge_group:${scope}`;
    const repairKey = `merge_repair_group:${scope}`;
    let group = this.store.get<MergeGroup | null>(key);
    let repairGroup = this.store.get<MergeGroup | null>(repairKey);
    // Advancing the schedule above skips busy boundaries without a catch-up run.
    if (projects.some((project) => this.count("merge", project.id))) return;

    // A dispatched operation remains the only merge until GitHub or its
    // worker confirms what happened, including while a repair is Ready.
    if (repairGroup?.attempt || group?.attempt) {
      await this.processMergeGroup(
        r,
        repairGroup?.attempt ? repairKey : key,
        repairGroup?.attempt ? repairGroup : group!,
        now,
      );
      return;
    }
    for (const [groupKey, planned] of [
      [key, group],
      [repairKey, repairGroup],
    ] as const) {
      if (!planned || planned.order !== undefined) continue;
      const { jobId } = planned;
      const planner = this.store.jobs().find((job) => job.id === jobId)!;
      if (this.hasNodeOperation(planner, "run")) {
        await this.processMergeGroup(r, groupKey, planned, now);
        return;
      }
    }

    if (health.missingRuns !== undefined) {
      const candidates = await this.readyMergeCandidates(eligible);
      if (candidates.length) {
        // Recheck the current target before reporting cached poll evidence to Linear.
        const latest = await this.refreshTargetHealth(r);
        if (latest.sha === health.sha && latest.missingRuns !== undefined)
          for (const candidate of candidates) {
            const project = eligible.find((p) => p.id === candidate.repoId)!;
            if (!this.dispatchStopped(project.id))
              await this.blockMissingTargetCi(
                project,
                candidate.issueId,
                latest.sha,
                latest.missingRuns,
              );
          }
      }
      return;
    }

    if (health.status === "failure" && !repairGroup) {
      const repair = this.currentRepair(r, health);
      const repairId = repair?.issueId;
      const project = eligible.find((p) => p.id === repair?.repoId);
      if (repairId && group?.order?.includes(repairId)) {
        await this.processMergeGroup(r, key, group, now, repairId);
        return;
      }
      const repairPlanning =
        group?.order === undefined &&
        group?.candidates.some((candidate) => candidate.issueId === repairId);
      if (repairId && project && !repairPlanning) {
        const candidates = await this.mergeCandidates(project, [
          await this.linear.getIssue(repairId),
        ]);
        if (candidates.length)
          repairGroup = this.createMergeGroup(project, repairKey, candidates);
      }
    }
    // Repair is an exception to admission timing, never to planning/review/checks.
    if (repairGroup) {
      await this.processMergeGroup(r, repairKey, repairGroup, now);
      return;
    }
    if (group) {
      await this.processMergeGroup(r, key, group, now);
      return;
    }
    if (!scheduled) return;
    const candidates = await this.readyMergeCandidates(eligible);
    if (!candidates.length) return;
    const repairId = this.currentRepair(r, health)?.issueId;
    candidates.sort(
      (a, b) =>
        Number(b.issueId === repairId) - Number(a.issueId === repairId) ||
        a.identifier.localeCompare(b.identifier),
    );
    group = this.createMergeGroup(eligible[0], key, candidates);
    await this.processMergeGroup(r, key, group, now);
  }
  private async readyMergeCandidates(projects: Repo[]) {
    const candidates: MergeCandidate[] = [];
    for (const project of projects) {
      if (this.dispatchStopped(project.id)) continue;
      const ready = await this.linear.listIssues({
        team: project.team,
        project: project.project,
        state: project.states.ready_to_merge,
      });
      candidates.push(...(await this.mergeCandidates(project, ready)));
    }
    return candidates;
  }
  private async blockMissingTargetCi(
    r: Repo,
    id: string,
    sha: string,
    missing: string[],
  ) {
    const reason = "原因代碼：`TARGET_CI_MISSING`";
    const commit = `目標 commit：\`${sha}\``;
    let alreadyReported = false;
    const issue = await this.linear.getIssue(id, (body) => {
      if (body.includes(reason) && body.includes(commit))
        alreadyReported = true;
    });
    if (issue.state !== r.states.ready_to_merge || this.skipIssue(issue, true))
      return;
    if (!alreadyReported) {
      const result = missing.length
        ? `缺少 workflow：${missing.join(", ")}`
        : "0 runs";
      await this.linear.comment(
        id,
        [
          "**Symphony 自動合併已阻塞**",
          "",
          reason,
          `目標分支：\`${r.branch}\``,
          commit,
          `GitHub 查詢結果：\`${result}\``,
          "Commit skip 指令：`無`",
          "",
          `CI 啟動寬限期已過。Runner 已成功查詢 GitHub，仍缺少目標分支的 CI 紀錄。請確認該 commit 的 CI 觸發設定；解除阻塞後，將本票移回 \`${r.states.ready_to_merge}\`。`,
        ].join("\n"),
      );
    }
    await this.linear.updateIssue(id, { state: r.states.blocked });
    this.log("merge_blocked_missing_target_ci", {
      repo: r.id,
      issue: issue.identifier,
      sha,
    });
  }
  private createMergeGroup(r: Repo, key: string, candidates: MergeCandidate[]) {
    const job = this.create(
      r,
      { id: `merge:${r.id}`, identifier: `merge:${r.id}` },
      "merge",
    );
    this.store.save(job);
    const group: MergeGroup = { id: job.id, jobId: job.id, candidates };
    this.store.set(key, group);
    this.log("merge_group_created", {
      repo: r.id,
      group: group.id,
      issues: candidates.map((candidate) => candidate.identifier),
      repair: key.startsWith("merge_repair_group:"),
    });
    return group;
  }
  private returnMergeToLead(r: Repo, issue: LinearIssue, comment: string) {
    this.sync({
      issueId: issue.id,
      state: r.states.todo,
      removeLabels: [this.config.linear.needs_human_label],
      comment,
    });
  }
  private async mergeCandidates(r: Repo, issues: LinearIssue[]) {
    const candidates: MergeCandidate[] = [];
    for (const issue of issues) {
      if (
        issue.state !== r.states.ready_to_merge ||
        this.skipIssue(issue, true) ||
        this.hasPendingAgentRun(issue.id) ||
        [...this.active.values()].some((a) => a.job.issueId === issue.id)
      )
        continue;
      const execution = this.job(r.id, issue.id, "execution");
      const linked = issue.prUrls
        .map((url) => {
          const match = url.match(
            /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)(?:[/?#]|$)/,
          );
          return match?.[1].toLowerCase() === r.github.toLowerCase()
            ? Number(match[2])
            : undefined;
        })
        .find(Boolean);
      const number = execution?.prNumber ?? linked;
      if (!number) continue;
      const pr = await this.github(r).pr(number);
      if (pr.base !== r.branch) continue;
      if (pr.state === "MERGED") {
        await this.merged(r, issue, pr);
        continue;
      }
      if (pr.state !== "OPEN" || pr.draft) continue;
      if (pr.mergeable === "CONFLICTING" || pr.checks === "failure") {
        this.returnMergeToLead(
          r,
          issue,
          pr.mergeable === "CONFLICTING"
            ? `PR #${number} conflicts with ${r.branch}. Lead must resolve conflicts in the existing branch/PR and verify affected changes before returning to ${r.states.review}.`
            : `PR #${number} CI failed on ${pr.head}; Lead must inspect and repair the failure in the existing branch/PR.`,
        );
        continue;
      }
      if (pr.mergeable !== "MERGEABLE" || !prChecksReady(pr)) continue;
      if (!(await this.dependenciesReady(issue, r))) continue;
      candidates.push({
        repoId: r.id,
        issueId: issue.id,
        identifier: issue.identifier,
        pr: number,
        head: pr.head,
      });
    }
    return candidates;
  }
  private async observeMerge(r: Repo, now: number) {
    const scope = targetStateId(this.config, r, this.store);
    const key = `merge_observation:${scope}`;
    const observation = this.store.get<MergeObservation | null>(key);
    if (!observation) return true;
    let health = this.store.get<TargetHealth>(`health:${scope}`)!;
    // Recheck live facts when the observation window expires, including the last PR.
    if (
      observation.healthySince !== undefined &&
      now >=
        observation.healthySince + this.config.merge.cooldown_minutes * 60000
    ) {
      health = await this.refreshTargetHealth(r);
    }
    if (
      health.status !== "success" ||
      !health.sha ||
      health.sha === observation.previousSha
    ) {
      delete observation.healthySha;
      delete observation.healthySince;
      this.store.set(key, observation);
      return false;
    }
    if (observation.healthySha !== health.sha) {
      observation.healthySha = health.sha;
      observation.healthySince = now;
      this.store.set(key, observation);
      this.log("merge_cooldown_started", { repo: r.id, sha: health.sha });
    }
    if (
      now <
      observation.healthySince! + this.config.merge.cooldown_minutes * 60000
    )
      return false;
    this.store.set(key, null);
    return true;
  }
  private async processMergeGroup(
    r: Repo,
    key: string,
    group: MergeGroup,
    now: number,
    repairOnly?: string,
  ) {
    const scope = targetStateId(this.config, r, this.store);
    const projects = targetProjects(this.config, r);
    const j = this.store.jobs().find((job) => job.id === group.jobId)!;
    if (group.order === undefined) {
      const planner = projects.find((project) => project.id === j.repo);
      if (!planner || !planner.auto_merge) {
        this.store.set(key, null);
        return;
      }
      if (
        this.dispatchStopped(planner.id) ||
        !this.nodeReady(this.jobNode(planner, "merge", j)) ||
        (!this.hasNodeOperation(j, "run") &&
          this.countDispatched("merge", planner.id) +
            this.countDispatched("review", planner.id) >=
            planner.concurrency.reviews)
      )
        return;
      const projectStates = projects
        .filter((project) =>
          group.candidates.some(
            (candidate) => (candidate.repoId ?? j.repo) === project.id,
          ),
        )
        .map(({ id, team, project, states }) => ({
          id,
          team,
          project,
          states,
        }));
      this.launch(j, async (signal) => {
        const common = contract(this.config, planner);
        const response = await this.runAgent(planner, j, {
          threadId: j.threadId,
          cwd: planner.path,
          title: `${planner.id} · Merge planning`,
          developerInstructions: common,
          prompt: renderPrompt("merge-planning", {
            common,
            group: group.id,
            needsHuman: this.config.linear.needs_human_label,
            projectStates: JSON.stringify(projectStates),
            candidates: JSON.stringify(group.candidates),
          }),
          signal,
          onThread: (id) => {
            j.threadId = id;
            this.store.save(j);
          },
        });
        if (response.outcome === "interrupted") {
          j.status = "waiting";
          this.saveAgentResult(j);
          return;
        }
        if (
          response.outcome !== "completed" ||
          response.result?.decision !== "done"
        )
          throw agentFailure(
            response,
            response.result?.summary ?? "Merge planning failed",
          );
        if (j.route?.provider === "antigravity" && !response.result.issueIds)
          throw new JobFailure("Missing Antigravity merge order");
        const order = response.result.issueIds ?? [];
        if (
          new Set(order).size !== order.length ||
          order.some(
            (id) =>
              !group.candidates.some((candidate) => candidate.issueId === id),
          )
        )
          throw new JobFailure(
            "Merge planner returned unknown or duplicate candidates",
          );
        group.order = order;
        j.status = "done";
        j.summary = response.result.summary;
        this.saveAgentResult(j, () => this.store.set(key, group));
      });
      return;
    }
    const finish = () => {
      this.store.set(key, null);
      this.log("merge_group_finished", { repo: r.id, group: group.id });
    };
    const ownsObservation = () =>
      this.store.get<MergeObservation | null>(`merge_observation:${scope}`)
        ?.groupId === group.id;
    if (!group.order.length && !ownsObservation()) {
      finish();
      return;
    }
    const health = this.store.get<TargetHealth>(`health:${scope}`)!;
    const repairId = this.currentRepair(r, health)?.issueId;
    const repair =
      health.status === "failure" && group.order.includes(repairId ?? "");
    if (!group.attempt && !repair && !(await this.observeMerge(r, now))) return;
    const only = group.attempt?.issueId ?? repairOnly;
    const order = only ? group.order.filter((id) => id === only) : group.order;
    const consume = (id: string) => {
      group.order = group.order!.filter((candidate) => candidate !== id);
      this.store.set(key, group);
    };
    for (const id of [...order]) {
      const d = group.candidates.find((candidate) => candidate.issueId === id)!;
      const project = projects.find(
        (candidate) => candidate.id === (d.repoId ?? j.repo),
      );
      if (!project) {
        if (group.attempt)
          throw new Error(
            `The project with pending merge for ${d.identifier} is no longer configured`,
          );
        consume(id);
        continue;
      }
      if (
        !group.attempt &&
        (this.hasPendingAgentRun(id) ||
          [...this.active.values()].some((a) => a.job.issueId === id))
      )
        return;
      const issue = await this.linear.getIssue(id);
      const git = this.github(project);
      let pr = await git.pr(d.pr);
      if (group.attempt && pr.state !== "MERGED") {
        let recovered: boolean;
        try {
          recovered = await this.recoverMergeOnNode(
            project,
            group.attempt.id,
            d.pr,
            d.head,
            group.attempt.node,
          );
        } catch (error) {
          if (error instanceof NodeUnavailableError) return;
          this.clearFailedMergeAttempt(project, key, group, error);
          throw error;
        }
        if (recovered) {
          pr = await git.pr(d.pr);
          if (pr.state !== "MERGED")
            throw new Error("Merge command returned without confirmed merge");
        } else {
          delete group.attempt;
          this.store.set(key, group);
          return;
        }
      }
      if (pr.base !== project.branch || pr.state === "CLOSED" || pr.draft) {
        if (group.attempt)
          throw new Error(
            "Pending merge no longer targets the configured integration branch",
          );
        consume(id);
        continue;
      }
      if (pr.state === "MERGED") {
        const latest = await this.refreshTargetHealth(project, git);
        await this.recordGroupMerge(
          project,
          scope,
          key,
          group,
          issue,
          pr,
          latest,
        );
        return;
      }
      if (
        !project.auto_merge ||
        issue.state !== project.states.ready_to_merge ||
        this.skipIssue(issue, true)
      ) {
        consume(id);
        continue;
      }
      if (
        this.dispatchStopped(project.id) ||
        !this.nodeReady(this.assignedNode(project, "merge"))
      )
        return;
      if (pr.head !== d.head) {
        this.returnMergeToLead(
          project,
          issue,
          `PR #${d.pr} head changed after merge planning started. Lead must verify affected changes at ${pr.head} and return to ${project.states.review}.`,
        );
        consume(id);
        continue;
      }
      if (pr.mergeable === "CONFLICTING" || pr.checks === "failure") {
        this.returnMergeToLead(
          project,
          issue,
          pr.mergeable === "CONFLICTING"
            ? `PR #${d.pr} conflicts with ${project.branch}. Lead must resolve conflicts in the existing branch/PR and verify affected changes before returning to ${project.states.review}.`
            : `PR #${d.pr} CI failed on ${pr.head}; Lead must inspect and repair the failure in the existing branch/PR.`,
        );
        consume(id);
        continue;
      }
      if (pr.mergeable !== "MERGEABLE" || !prChecksReady(pr)) return;
      if (!(await this.dependenciesReady(issue, project))) return;
      const isRepair = id === repairId;
      const current = this.store.get<TargetHealth>(`health:${scope}`)!;
      if (
        current.status !== "success" &&
        !(current.status === "failure" && isRepair)
      )
        return;
      const latest = await this.refreshTargetHealth(project, git);
      if (
        latest.status !== "success" &&
        !(latest.status === "failure" && isRepair)
      )
        return;
      if (latest.sha !== current.sha) return;
      if (this.dispatchStopped(project.id)) return;
      group.attempt = {
        id: randomUUID(),
        issueId: id,
        previousSha: latest.sha,
        node: this.assignedNode(project, "merge"),
      };
      this.store.set(key, group);
      try {
        await this.mergeOnNode(
          project,
          group.attempt.id,
          d.pr,
          d.head,
          pr.checks === "none",
        );
      } catch (error) {
        if (error instanceof NodeUnavailableError) return;
        this.clearFailedMergeAttempt(project, key, group, error);
        throw error;
      }
      const merged = await git.pr(d.pr);
      if (merged.state !== "MERGED")
        throw new Error("Merge command returned without confirmed merge");
      await this.recordGroupMerge(project, scope, key, group, issue, merged, {
        sha: "",
        status: "pending",
      });
      return;
    }
    if (
      !group.order.length &&
      (!ownsObservation() || (await this.observeMerge(r, now)))
    )
      finish();
  }
  private clearFailedMergeAttempt(
    project: Repo,
    key: string,
    group: MergeGroup,
    error: unknown,
  ) {
    const { id, node } = group.attempt!;
    if (
      node !== this.localNode &&
      !(
        error instanceof NodeInterruptedError ||
        error instanceof NodeCommandError ||
        error instanceof NodeAuthError
      )
    )
      return;
    delete group.attempt;
    this.store.set(key, group);
    this.acknowledgeNodeOperation(project, "merge", id, node);
  }
  private async recordGroupMerge(
    project: Repo,
    scope: string,
    key: string,
    group: MergeGroup,
    issue: LinearIssue,
    pr: PrInfo,
    health: TargetHealth,
  ) {
    const attempt = group.attempt;
    await this.merged(project, issue, pr);
    this.store.transaction(() => {
      this.store.set(`health:${scope}`, health);
      this.store.set(`merge_observation:${scope}`, {
        groupId: group.id,
        previousSha: attempt?.previousSha,
      });
      delete group.attempt;
      group.order = group.order!.filter((id) => id !== issue.id);
      this.store.set(key, group);
    });
    if (attempt)
      this.acknowledgeNodeOperation(project, "merge", attempt.id, attempt.node);
  }
  private async merged(r: Repo, issue: LinearIssue, pr: PrInfo) {
    if (pr.state !== "MERGED" || pr.base !== r.branch)
      throw new Error(
        "Merged PR does not target the configured integration branch",
      );

    const j = this.job(r.id, issue.id, "execution");
    if (j?.workspace) {
      j.prNumber = pr.number;
      this.store.save(j);
      this.store.set(`cleanup:${j.id}`, true);
    }
    this.log("merged", { repo: r.id, issue: issue.identifier, pr: pr.number });
  }
  private async cleanup(r: Repo) {
    for (const j of this.store
      .jobs()
      .filter(
        (j) => j.repo === r.id && j.role === "execution" && j.workspace,
      )) {
      if (this.dispatchStopped(r.id)) return;
      if (
        this.hasPendingAgentRun(j.issueId) ||
        [...this.active.values()].some((a) => a.job.issueId === j.issueId)
      )
        continue;
      if (this.store.get(`cleaned:${j.id}`)) continue;
      const node = this.jobNode(r, "execution", j);
      if (!this.nodeReady(node)) continue;
      const git = this.github(r);
      const pr = j.prNumber
        ? await git.pr(j.prNumber)
        : await git.findPr(j.workspace!.branch);
      if (
        !pr ||
        pr.state !== "MERGED" ||
        pr.base !== r.branch ||
        pr.branch !== j.workspace!.branch
      )
        continue;
      if (!this.store.get(`cleanup:${j.id}`)) {
        const issue = await this.linear.getIssue(j.issueId);
        await this.merged(r, issue, pr);
      }
      try {
        if (this.dispatchStopped(r.id)) return;
        if (node === this.localNode) {
          await git.cleanup(j.workspace!, pr.number);
          this.store.set(`cleaned:${j.id}`, true);
        } else {
          j.prNumber = pr.number;
          await this.dispatchJob(r, j, "cleanup", (assigned, id) =>
            this.nodeTransport!.dispatch(assigned, id, {
              ...this.nodeRepository(r),
              kind: "cleanup",
              issueIdentifier: j.identifier,
              prNumber: pr.number,
            }),
          );
          this.saveAgentResult(j, () =>
            this.store.set(`cleaned:${j.id}`, true),
          );
        }
        this.log("cleaned", { issue: j.identifier });
      } catch (error) {
        if (error instanceof SharedAuthError) throw error;
        if (
          error instanceof NodeCommandError ||
          error instanceof NodeInterruptedError ||
          error instanceof NodeAuthError
        )
          this.saveAgentResult(j);
        const text = String(error);
        if (
          !(
            error instanceof NodeUnavailableError ||
            error instanceof NodeInterruptedError ||
            error instanceof NodeAuthError
          ) &&
          this.store.get(`cleanup_error:${j.id}`) !== text
        ) {
          this.sync({
            issueId: j.issueId,
            comment: `Merged work was preserved because cleanup could not finish: ${text}. The machine will retry.`,
          });
          this.store.set(`cleanup_error:${j.id}`, text);
        }
        this.log("cleanup_pending", { issue: j.identifier, error: text });
      }
    }
  }
  private async maintenance(r: Repo, now: number) {
    const c = this.config;
    if (
      this.dispatchStopped(r.id) ||
      this.store.maintenancePaused ||
      !c.maintenance.enabled ||
      this.count("maintenance", r.id) >= r.concurrency.maintenance_scans
    )
      return;
    if (
      c.maintenance.idle_only &&
      (this.countDispatched("execution", r.id) >=
        r.concurrency.execution_tickets ||
        this.countDispatched("review", r.id) +
          this.countDispatched("merge", r.id) >
          0)
    )
      return;
    if (
      [...this.active.values()].some(
        (a) => a.job.repo === r.id && a.job.role === "maintenance",
      )
    )
      return;
    const history = this.store
      .jobs()
      .filter((j) => j.repo === r.id && j.role === "maintenance");
    const pending = history.find((j) => j.status === "waiting");
    if (
      !pending &&
      now < (this.store.get<number>(`maintenance_next:${r.id}`) ?? 0)
    )
      return;
    const j =
      pending ??
      this.create(
        r,
        { id: `maintenance:${r.id}`, identifier: `maintenance:${r.id}` },
        "maintenance",
      );
    this.store.set(
      `maintenance_next:${r.id}`,
      now + c.maintenance.interval_hours * 3600000,
    );
    this.launch(j, async (signal) => {
      if (!j.maintenance) {
        const previous = history.findLast((job) => job.maintenance);
        const index = maintenanceDirections.findIndex(
          (d) => d.id === previous?.maintenance?.direction,
        );
        const direction =
          maintenanceDirections[(index + 1) % maintenanceDirections.length].id;
        const from = history.findLast(
          (job) =>
            job.status === "done" && job.maintenance?.direction === direction,
        )?.maintenance?.to;
        const to = await this.github(r).targetCommit();
        j.maintenance = { direction, from, to };
        this.store.save(j);
      }
      signal.throwIfAborted();
      const scan = j.maintenance;
      if (scan.from === scan.to) {
        j.status = "done";
        j.summary = `No new commits for ${scan.direction} at ${scan.to}; skipped agent.`;
        this.store.save(j);
        this.log("maintenance_skipped", { repo: r.id, ...scan });
        return;
      }
      const common = contract(c, r);
      const result = await this.runner.run({
        threadId: j.threadId,
        cwd: r.path,
        title: `${r.id} · Maintenance · ${scan.direction}`,
        developerInstructions: common,
        prompt: maintenancePrompt(common, c, r, scan),
        ...c.codex.maintenance,
        signal,
        onThread: (id) => {
          j.threadId = id;
          this.store.save(j);
        },
      });
      if (result.outcome === "interrupted") {
        j.status = "waiting";
        this.store.save(j);
        this.log("job_interrupted", { job: j.id, issue: j.identifier });
        return;
      }
      const created = result.result?.issueIds?.filter((id) => id.trim()) ?? [];
      if (
        result.outcome !== "completed" ||
        !result.result ||
        (result.result.decision !== "done" && created.length === 0)
      )
        throw agentFailure(
          result,
          result.result?.summary ?? "Maintenance failed",
        );
      j.status = "done";
      j.summary = result.result.summary;
      j.createdIssueIds = created;
      this.store.save(j);
    });
  }
}
