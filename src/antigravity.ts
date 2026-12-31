import { blockedQuestion, renderPrompt } from "./prompts.js";
import {
  AgyOwner,
  agyLaunchAuthorization,
  spawnGatedAgy,
} from "./agy-owner.js";
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { prepareAgyPlanningWorkspace } from "./agy-workspace.js";
import {
  outputSchema,
  parseResult,
  type RunInput,
  type RunResult,
} from "./codex.js";
import { SharedAuthError } from "./recovery.js";

const execute = promisify(execFile);
export const postedReviewDecisions = [
  "ready_to_merge",
  "needs_changes",
  "needs_human",
  "blocked",
  "blocked_human",
] as const;
const reviewSchema = {
  ...outputSchema,
  properties: {
    ...outputSchema.properties,
    decision: {
      type: "string",
      enum: postedReviewDecisions,
    },
  },
};
const autoFlags = ["--no-server", "--mode", "auto", "--sandbox"];
const autoUnavailableDiagnostic =
  /(?:mode auto|auto mode).*(?:not available|unavailable|unsupported)/i;
const invalidModelDiagnostic =
  /invalid model selection|unknown model|unsupported (?:reasoning )?effort/i;
const autoUnavailableError =
  "Antigravity Auto mode is unavailable on this host";
const invalidModelError =
  "Antigravity rejected the configured model or reasoning effort";
const unverifiedImplementationError =
  "Antigravity did not verify the swarm's assignments, worker settings, and completion evidence";
// Match only fixed provider diagnostics. Never echo an arbitrary error.
export function antigravityFailureDetail(error?: string) {
  switch (error) {
    case invalidModelError:
    case "Antigravity requires a model slug in the model field":
    case "Antigravity requires a supported reasoning effort":
      return "Antigravity rejected the configured model or reasoning effort. Check the stage settings and supported models on this node.";
    case autoUnavailableError:
    case "Antigravity has an incompatible always-proceed permission policy":
      return "Antigravity Auto mode is unavailable or incompatible. Verify Auto mode and the terminal sandbox on this node.";
    case unverifiedImplementationError:
      return "Antigravity could not verify delegated work. Check the assignment and completion evidence in the saved session.";
    case "Could not start the configured Antigravity CLI":
    case "Could not start the configured Antigravity CLI or verify Auto mode":
    case "Could not start the configured Antigravity CLI or access its working directory":
      return "Antigravity startup failed. Check the CLI, workspace and Auto mode on this node.";
    case "Antigravity completed without a valid structured result":
    case "Antigravity completed without a final message":
    case "Antigravity did not return a result for the current conversation":
      return "Antigravity did not supply a valid handoff. Check the final response in the saved session.";
  }
}

const linearReads = [
  "ListIssues",
  "RetrieveEntities",
  "SearchEntities",
  "DescribeEntityTypes",
  "ListIssueLabels",
  "ListProjects",
  "ListTeams",
  "get_issue",
  "list_issues",
  "list_comments",
  "get_issue_status",
  "list_issue_statuses",
  "list_issue_labels",
  "get_document",
  "get_attachment",
  "get_project",
  "extract_images",
];
// Keep the hosted write catalog explicit. A server-wide deny would also block
// the reviewer's issue reads. Recheck these names when updating the MCP adapter.
const reviewDeniedLinearWrites = [
  "AddTeamMember",
  "BulkAddTeamMember",
  "BulkUpdateIssue",
  "CreateAttachmentFromUpload",
  "CreateAutomation",
  "CreateDocument",
  "CreateDocumentTemplate",
  "CreateFile",
  "CreateInitiativeLabel",
  "CreateIssue",
  "CreateIssueLabel",
  "CreateIssueTemplate",
  "CreateIssueView",
  "CreateProject",
  "CreateProjectLabel",
  "CreateProjectMilestone",
  "CreateProjectSlackChannel",
  "CreateProjectTemplate",
  "CreateProjectUpdate",
  "CreateProjectView",
  "CreateTeam",
  "CreateTeamResource",
  "CreateUserSkill",
  "CreateWorkspaceResource",
  "DeleteAttachment",
  "DeleteAutomation",
  "DeleteComment",
  "DeleteDocument",
  "DeleteDocumentTemplate",
  "DeleteInitiativeLabel",
  "DeleteIssue",
  "DeleteIssueLabel",
  "DeleteIssueView",
  "DeleteProject",
  "DeleteProjectLabel",
  "DeleteProjectMilestone",
  "DeleteProjectUpdate",
  "DeleteProjectUpdateDraft",
  "DeleteProjectView",
  "DeletePullRequestComment",
  "DeleteReviewCriterion",
  "DeleteTeamResource",
  "DeleteUserSkill",
  "DeleteWorkspaceResource",
  "EditAutomation",
  "EditComment",
  "EditPullRequestComment",
  "EnablePullRequestAutoMerge",
  "MergeInitiativeLabels",
  "MergeIssueLabels",
  "MergeProjectLabels",
  "MergePullRequest",
  "PinDocument",
  "PostComment",
  "PrepareFileUpload",
  "PromptCodingSession",
  "RemoveTeamMember",
  "RerunPullRequestReview",
  "ResolveComment",
  "RestoreDocument",
  "RestoreInitiativeLabel",
  "RestoreIssue",
  "RestoreIssueLabel",
  "RestoreProject",
  "RestoreProjectLabel",
  "RetireInitiativeLabel",
  "RetireIssueLabel",
  "RetireProjectLabel",
  "RetryPullRequestCheck",
  "RunAutomation",
  "SaveReviewCriterion",
  "SetReminder",
  "ShareDocument",
  "StopCodingSession",
  "SubmitPullRequestReview",
  "SubmitToolFeedback",
  "UpdateAttachment",
  "UpdateAutomation",
  "UpdateCycle",
  "UpdateDocument",
  "UpdateDocumentTemplate",
  "UpdateInboxNotification",
  "UpdateInitiativeLabel",
  "UpdateIssue",
  "UpdateIssueLabel",
  "UpdateIssueTemplate",
  "UpdateIssueView",
  "UpdateProject",
  "UpdateProjectLabel",
  "UpdateProjectMilestone",
  "UpdateProjectTemplate",
  "UpdateProjectUpdate",
  "UpdateProjectView",
  "UpdatePullRequest",
  "UpdatePullRequestReviewFinding",
  "UpdateRiskAssessment",
  "UpdateTeam",
  "UpdateTeamMemberRole",
  "UpdateTeamResource",
  "UpdateUserSkill",
  "UpdateWorkspaceResource",
  "UpsertProjectUpdateDraft",
  // Earlier Linear MCP tool names.
  "create_attachment",
  "create_attachment_from_upload",
  "create_issue_label",
  "create_issue",
  "create_comment",
  "delete_attachment",
  "delete_comment",
  "delete_diff_comment",
  "delete_home_resource",
  "delete_review_criterion",
  "delete_status_update",
  "mark_notification",
  "merge_diff",
  "prepare_attachment_upload",
  "prepare_file_upload",
  "request_linear_review",
  "resolve_diff_thread",
  "restore_issue_label",
  "restore_project_label",
  "retire_issue_label",
  "retire_project_label",
  "save_comment",
  "save_diff_comment",
  "save_document",
  "save_home_pin",
  "save_home_section",
  "save_issue",
  "save_issue_label",
  "save_milestone",
  "save_project",
  "save_project_label",
  "save_release",
  "save_release_note",
  "save_review_criterion",
  "save_status_update",
  "share_document",
  "share_issue",
  "submit_diff_review",
  "unshare_document",
  "unshare_issue",
  "update_diff",
  "update_diff_finding",
  "update_issue",
  "update_comment",
];
// The permissions lists are also the disclosure boundary for tool names.
// Recognizing a diagnostic must never add a tool to the permissions lists.
export function linearOperation(tool?: string) {
  if (!tool) return;
  if (linearReads.includes(tool) || tool === "GetPullRequestFile")
    return { tool, action: "read" };
  if (reviewDeniedLinearWrites.includes(tool)) return { tool, action: "write" };
}

const githubReview = "command(gh pr review)";
const githubReads = [
  "pr view",
  "pr diff",
  "pr checks",
  "pr list",
  "run view",
  "run list",
];
const authFailure =
  /\b(authentication (?:is )?(?:required|failed)|not (?:logged|signed) in|sign[- ]in (?:is )?required|unauthenticated|invalid_grant|(?:HTTP|status(?: code)?|code)[: =]+401)\b/i;
const missingConversation =
  /\b(?:conversation (?:not found|does not exist|no longer exists)|conversation\s+\S+\s+(?:not found|does not exist)|(?:could not|cannot) (?:find|load) (?:the )?conversation|no conversation (?:found|with))\b/i;
export const transientFailure =
  /\b(?:resource_exhausted|service unavailable|deadline_exceeded|server overloaded|rate limit(?:ed| exceeded)?|ECONNRESET|ETIMEDOUT|EAI_AGAIN|(?:HTTP|status(?: code)?|code)[: =]+(?:429|502|503|504))\b/i;
const deniedAction =
  /\b(?:soft[- ]den(?:ied|ying|ial)|auto[- ]den(?:ied|ying|ial)|permission check failed|permission (?:was )?denied|requires (?:interactive|human) approval)\b/i;
const identifier = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function string(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function jsonObject(value: unknown): Record<string, unknown> {
  try {
    return object(JSON.parse(string(value)));
  } catch {
    return {};
  }
}

function swarmModel(implementation: RunInput["implementation"]): string {
  if (!implementation) return "";
  const { model, reasoning } = implementation;
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(model) ||
    !/^(none|low|medium|high|xhigh|max)$/.test(reasoning)
  )
    return "";
  // Swarm has a model parameter, with reasoning encoded in the model ID.
  return model.endsWith(`-${reasoning}`) ? model : `${model}-${reasoning}`;
}

const swarmAssignment =
  /^@(\S+)\s+\[symphony-(assignment|reassign) (\S+)\]\s+\S/;
const swarmReport =
  /^@(\S+)\s+\[symphony-(complete|blocked) (\S+) (\d+)\]\s+\S/;
const noSwarm = "no swarm yet; add a worker to start one";

class SwarmEvidence {
  private readonly requestedWorkers = new Map<string, number | undefined>();
  private readonly failedAdds = new Set<string>();
  private readonly postedAssignments = new Set<string>();
  private readonly board = new Map<number, { agent: string; text: string }>();
  private boardHead = 0;
  private assignmentUnconfirmed = false;
  private roster?: Record<string, unknown>[];
  private rosterRequired = false;

  constructor(
    private readonly model: string,
    private readonly resuming: boolean,
  ) {
    this.rosterRequired = resuming;
  }

  observe(
    name: string,
    state: unknown,
    tool: Record<string, unknown>,
    conversationId: string,
  ) {
    if (state !== "DONE" && state !== "ERROR") return;
    const params = object(tool.parameters);
    if (state === "ERROR") {
      // Never use an error payload as evidence. A failed mutation may have
      // taken effect. Recheck membership and any uncertain assignment.
      const assignment =
        name === "post_message" && swarmAssignment.test(string(params.text));
      if (assignment) this.assignmentUnconfirmed = true;
      if (
        (name === "swarm" &&
          ["add", "kill", "model"].includes(string(params.action))) ||
        assignment
      ) {
        this.roster = undefined;
        this.rosterRequired = true;
      }
      return;
    }
    const output = jsonObject(tool.output);
    if (name === "swarm" && params.action === "add") {
      this.roster = undefined;
      this.rosterRequired = true;
      const worker = string(params.name);
      const group =
        Array.isArray(params.tasks) ||
        (typeof params.n === "number" && params.n > 1);
      const workerId = string(output.conversation_id);
      if (
        !identifier.test(worker) ||
        !this.model ||
        params.model !== this.model ||
        (!group &&
          (output.status !== "added" ||
            output.name !== worker ||
            output.model !== this.model ||
            !identifier.test(workerId) ||
            workerId === conversationId))
      ) {
        this.failedAdds.add(worker);
        return;
      }
      this.failedAdds.delete(worker);
      const count = Array.isArray(params.tasks)
        ? params.tasks.length
        : params.n;
      this.requestedWorkers.set(worker, group ? Number(count) : undefined);
    } else if (name === "swarm" && params.action === "status") {
      this.roster = Array.isArray(output.members)
        ? output.members.map(object)
        : output.status === noSwarm
          ? []
          : undefined;
    } else if (
      name === "swarm" &&
      (params.action === "kill" || params.action === "model")
    ) {
      this.roster = undefined;
      this.rosterRequired = true;
    } else if (name === "read_board" && Array.isArray(output.messages)) {
      this.rosterRequired = true;
      if (typeof output.head === "number") {
        if (
          params.channel === "*" &&
          Number.isSafeInteger(output.head) &&
          output.head >= this.boardHead
        )
          this.assignmentUnconfirmed = false;
        this.boardHead = Math.max(this.boardHead, output.head);
      }
      for (const message of output.messages.map(object)) {
        const seq = message.seq;
        if (typeof seq === "number" && Number.isSafeInteger(seq))
          this.board.set(seq, {
            agent: string(message.agent),
            text: string(message.text),
          });
      }
    } else if (
      name === "post_message" &&
      swarmAssignment.test(string(params.text))
    ) {
      // Require a subsequent roster after giving out another assignment.
      this.roster = undefined;
      this.rosterRequired = true;
      this.postedAssignments.add(string(params.text).trim());
    }
  }

  verified(): boolean {
    if (this.failedAdds.size || (this.rosterRequired && !this.roster))
      return false;
    const workers = new Map(
      this.roster
        ?.filter(({ role }) => role === "worker")
        .map((worker) => [string(worker.name), worker]),
    );
    for (const [base, count] of this.requestedWorkers) {
      if (count === undefined) {
        if (!workers.has(base)) return false;
      } else {
        const prefix = `${base}-`;
        const total = [...workers.keys()].filter((worker) => {
          if (!worker.startsWith(prefix)) return false;
          const suffix = worker.slice(prefix.length);
          const index = Number(suffix);
          return (
            String(index) === suffix &&
            Number.isSafeInteger(index) &&
            index >= 1 &&
            index <= count
          );
        }).length;
        if (total !== count || total === 0) return false;
      }
    }
    if (workers.size) {
      for (const { name, last_post_seq: lastPost } of this.roster ?? []) {
        if (
          lastPost !== undefined &&
          lastPost !== 0 &&
          (typeof lastPost !== "number" ||
            this.board.get(lastPost)?.agent !== name)
        )
          return false;
      }
    }
    // All channels share the same sequence. A later page alone can hide
    // unfinished assignments even if every worker's latest post is visible.
    if (this.assignmentUnconfirmed || this.boardHead > this.board.size)
      return false;
    const assignments = new Map<
      string,
      { from: string; worker: string; seq: number; done: boolean }
    >();
    const assigned = new Set<string>();
    const observedPosts = new Set<string>();
    for (let seq = 1; seq <= this.board.size; seq++) {
      const entry = this.board.get(seq);
      if (!entry) return false;
      const { agent, text } = entry;
      const assignment = text.match(swarmAssignment);
      if (assignment && (agent === "coordinator" || workers.has(agent))) {
        const [, worker, kind, task] = assignment;
        if (!workers.has(worker) || worker === agent) return false;
        const previous = assignments.get(task);
        if (kind === "assignment" ? previous : previous?.from !== agent)
          return false;
        assigned.add(worker);
        assignments.set(task, { from: agent, worker, seq, done: false });
        if (agent === "coordinator") observedPosts.add(text.trim());
      }
      const report = text.match(swarmReport);
      if (report) {
        const [, to, status, task, assignmentSeq] = report;
        const current = assignments.get(task);
        if (
          current?.worker === agent &&
          current.from === to &&
          current.seq === Number(assignmentSeq)
        )
          current.done = status === "complete";
      }
      // A conversation started before optional delegation can retain its
      // original single-worker report. New assignments use task IDs.
      if (
        this.resuming &&
        agent === "implementation" &&
        workers.get(agent)?.killed === false &&
        workers.get(agent)?.last_post_seq === seq &&
        /^@coordinator \[symphony-implementation-complete\]\s+\S/.test(text)
      )
        assigned.add(agent);
    }
    for (const [name, worker] of workers) {
      if (
        !this.model ||
        worker.model !== this.model ||
        !assigned.has(name) ||
        typeof worker.killed !== "boolean"
      )
        return false;
    }
    return (
      [...assignments.values()].every(({ done, worker }) => {
        const member = workers.get(worker);
        const lastPost = member?.last_post_seq;
        return (
          done &&
          member?.killed === false &&
          typeof lastPost === "number" &&
          lastPost > 0
        );
      }) &&
      [...this.postedAssignments].every((message) => observedPosts.has(message))
    );
  }
}

// Never return raw CLI errors, stderr or tool output. Also strip common
// credentials and signed links if the agent repeats them in its final answer.
function redact(text: string): string {
  return text
    .replace(
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
      "[redacted]",
    )
    .replace(
      /\b(?:gh[pousr]_|github_pat_|lin_api_|ya29\.|AIza)[\w.-]+/g,
      "[redacted]",
    )
    .replace(/\b(Bearer\s+)[\w~+./=-]+/gi, "$1[redacted]")
    .replace(
      /\b((?:access[_-]?token|refresh[_-]?token|client[_-]?secret|api[_-]?key|password)["']?\s*[:=]\s*["']?)[^"'\s&,}`]+/gi,
      "$1[redacted]",
    )
    .replace(
      /https?:\/\/[^\s<>"']+[?&](?:code|token|signature|x-amz-signature|x-goog-signature)=[^\s<>"']+/gi,
      "[redacted URL]",
    );
}

export class AntigravityRunner {
  private readonly active = new Set<string>();

  constructor(
    private readonly command: string,
    private readonly linearServer: string,
  ) {
    if (!/^[A-Za-z0-9_-]+$/.test(linearServer))
      throw new Error("Invalid Antigravity Linear MCP server name");
  }

  async checkAuth(): Promise<void> {
    try {
      await execute(this.command, ["login", "--status"], { timeout: 15_000 });
    } catch (error) {
      if (object(error).code === 1) throw new SharedAuthError("Antigravity");
      throw new Error(
        "Could not check Antigravity sign-in with agy login --status",
      );
    }
  }

  // A pinned Auto mode can fall back to the default even when agy exits 0.
  // /model is answered by the CLI with no model turn or conversation.
  async checkAuto(
    cwd: string,
    model: string,
    reasoning: string,
    signal?: AbortSignal,
  ): Promise<string> {
    let stdout: string;
    let stderr: string;
    let processFailed = false;
    try {
      ({ stdout, stderr } = await execute(
        this.command,
        [
          ...autoFlags,
          "--settings",
          JSON.stringify({ disableSlashCommands: false }),
          "--model",
          model,
          "--effort",
          reasoning,
          "--output-format",
          "json",
          "--print=/model",
        ],
        { cwd, signal, timeout: 30_000, killSignal: "SIGKILL" },
      ));
    } catch (error) {
      const diagnostic = object(error);
      stdout = string(diagnostic.stdout);
      stderr = string(diagnostic.stderr);
      processFailed = true;
    }
    const result = jsonObject(stdout);
    const diagnostic = `${stderr}\n${string(result.error)}`;
    if (authFailure.test(diagnostic)) throw new SharedAuthError("Antigravity");
    if (autoUnavailableDiagnostic.test(diagnostic))
      throw new Error(autoUnavailableError);
    if (invalidModelDiagnostic.test(diagnostic))
      throw new Error(invalidModelError);
    if (processFailed || result.status !== "SUCCESS" || result.num_turns !== 0)
      throw new Error(
        "Could not start the configured Antigravity CLI or verify Auto mode",
      );
    const command = object(result.command);
    const selection = object(command.data);
    const modelId = string(selection.id);
    if (
      command.name !== "model" ||
      (modelId !== model && modelId !== `${model}-${reasoning}`) ||
      selection.effort !== reasoning
    )
      throw new Error(invalidModelError);
    return modelId;
  }

  async run(input: RunInput): Promise<RunResult> {
    if (
      input.signal?.aborted ||
      (input.role !== "review" && input.role !== "merge")
    )
      return this.runInWorkspace(input);

    let workspace;
    try {
      workspace = await prepareAgyPlanningWorkspace(input.cwd);
    } catch {
      return {
        threadId: input.threadId ?? "",
        outcome: input.signal?.aborted ? "interrupted" : "failed",
        error: input.signal?.aborted
          ? "Run was aborted"
          : "Could not prepare an isolated Antigravity planning workspace",
      };
    }
    try {
      return await this.runInWorkspace(
        { ...input, cwd: workspace.cwd, writableRoots: undefined },
        workspace,
      );
    } finally {
      // Cleanup must not replace a result after an external handoff succeeded.
      await workspace.remove().catch(() => {});
    }
  }

  private async runInWorkspace(
    input: RunInput,
    planning?: Awaited<ReturnType<typeof prepareAgyPlanningWorkspace>>,
  ): Promise<RunResult> {
    let threadId = input.threadId ?? "";
    let linearFailure: RunResult["linearFailure"];
    const failureResult = (
      error: string,
      failure?: RunResult["failure"],
      outcome: RunResult["outcome"] = "failed",
    ): RunResult => ({
      threadId,
      outcome,
      error,
      ...(failure ? { failure } : {}),
      ...(linearFailure ? { linearFailure } : {}),
    });
    const interrupted = () =>
      failureResult("Run was aborted", undefined, "interrupted");
    if (input.signal?.aborted) return interrupted();
    if (input.threadId !== undefined && !identifier.test(input.threadId))
      return failureResult("Invalid Antigravity conversation ID");
    if (threadId && this.active.has(threadId))
      return failureResult(
        "An Antigravity run is already active on this conversation",
      );
    if (!input.model || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(input.model))
      return failureResult(
        "Antigravity requires a model slug in the model field",
      );
    if (
      !input.reasoning ||
      !/^(none|low|medium|high|xhigh|max)$/.test(input.reasoning)
    )
      return failureResult("Antigravity requires a supported reasoning effort");

    const cwd = resolve(input.cwd);
    let leadModel: string;
    try {
      leadModel = await this.checkAuto(
        cwd,
        input.model,
        input.reasoning,
        input.signal,
      );
    } catch (error) {
      if (input.signal?.aborted) return interrupted();
      const message =
        error instanceof Error
          ? error.message
          : "Could not verify Antigravity Auto mode";
      return failureResult(
        message,
        error instanceof SharedAuthError ? "auth" : undefined,
      );
    }
    const swarmEnabled = input.role === "execution";
    const workerModel = swarmModel(input.implementation);
    const swarm = swarmEnabled
      ? new SwarmEvidence(workerModel, Boolean(input.threadId))
      : undefined;
    if (input.signal?.aborted) return interrupted();
    if (threadId && this.active.has(threadId))
      return failureResult(
        "An Antigravity run is already active on this conversation",
      );
    const textOutput = input.outputFormat === "text";
    const reviewing = input.role === "review";
    const linearPermissions = (tools: string[]) =>
      tools.map((tool) => `mcp(${this.linearServer}/${tool})`);
    // Installed workflow and skill files can be symlinks outside the checkout.
    const instructions = new Set<string>();
    for (const file of [
      input.workflowPath,
      ...(input.skills ?? []).map((skill) => skill.path),
    ]) {
      if (!file) continue;
      instructions.add(file);
      try {
        instructions.add(realpathSync(file));
      } catch {
        // The agent reports a missing required instruction file as a blocker.
      }
    }
    const args = [
      ...autoFlags,
      ...(swarmEnabled ? [] : ["--disable-slash-commands"]),
      "--model",
      input.model,
      "--effort",
      input.reasoning,
      "--output-format",
      "stream-json",
      "--settings",
      JSON.stringify({
        ...(swarmEnabled ? { disableSlashCommands: false } : {}),
        ...(planning ? { allowNonWorkspaceAccess: false } : {}),
        permissions: {
          allow: [
            ...(planning?.allow ?? []),
            ...Array.from(instructions, (file) => `read_file(${file})`),
            ...linearPermissions(
              reviewing
                ? linearReads
                : [
                    ...linearReads,
                    "save_comment",
                    "save_issue",
                    "PostComment",
                    "EditComment",
                    "UpdateIssue",
                    "CreateIssue",
                  ],
            ),
            ...githubReads.map((operation) => `command(gh ${operation})`),
            ...(reviewing && !input.reviewPosted ? [githubReview] : []),
          ],
          ...(planning || reviewing
            ? {
                deny: [
                  ...(planning?.deny ?? []),
                  ...(reviewing && input.reviewPosted ? [githubReview] : []),
                  ...(reviewing
                    ? linearPermissions(reviewDeniedLinearWrites)
                    : []),
                ],
              }
            : {}),
        },
      }),
    ];
    for (const root of new Set(
      input.writableRoots?.map((root) => resolve(cwd, root)),
    )) {
      if (root !== cwd) args.push("--add-dir", root);
    }
    if (threadId) args.push("--conversation", threadId);
    if (!textOutput)
      args.push(
        "--json-schema",
        JSON.stringify(reviewing ? reviewSchema : outputSchema),
      );

    const prompt = [
      swarmEnabled
        ? renderPrompt("antigravity/swarm", {
            workerSettings: workerModel
              ? renderPrompt("antigravity/swarm-model", { workerModel })
              : renderPrompt("antigravity/swarm-model-unavailable"),
          })
        : undefined,
      input.developerInstructions,
      planning ? renderPrompt("antigravity/planning") : undefined,
      renderPrompt("antigravity/linear", { linearServer: this.linearServer }),
      reviewing && !input.reviewPosted
        ? renderPrompt("antigravity/review")
        : undefined,
      ...(input.skills?.map(({ name, path }) =>
        renderPrompt("antigravity/skill", { name, path }),
      ) ?? []),
      input.prompt,
    ]
      .filter(Boolean)
      .join("\n\n");
    args.push(`--print=${swarmEnabled ? "/swarm " : ""}${prompt}`);

    if (process.platform === "win32")
      return failureResult(
        "Antigravity CLI launch requires same-process exec support on this host",
      );
    const owner = new AgyOwner(this.command);
    let child;
    try {
      if (
        (input.jobId && !owner.claim("job:" + input.jobId)) ||
        (threadId && !owner.claim("thread:" + threadId))
      ) {
        owner.release();
        return failureResult(
          "An Antigravity process is still active for this job or conversation",
          "transient",
        );
      }
      child = spawnGatedAgy(this.command, args, cwd);
      if (child.pid) owner.track(child.pid);
    } catch {
      child?.stdin.destroy();
      child?.kill();
      owner.release();
      return failureResult("Could not start the configured Antigravity CLI");
    }

    const lines = createInterface({ input: child.stdout });
    const stderr = createInterface({ input: child.stderr });
    const completion = new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((done) => child.once("close", (code, signal) => done({ code, signal })));
    let spawnFailed = false;
    child.on("error", () => {
      spawnFailed = true;
    });

    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const sendSignal = (signal: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        // The child may have exited before we delivered the signal.
      }
    };
    const stop = () => {
      if (killTimer) return;
      sendSignal("SIGINT");
      killTimer = setTimeout(() => sendSignal("SIGKILL"), 2_000);
    };

    if (threadId) this.active.add(threadId);
    let initialized = false;
    let terminal: Record<string, unknown> | undefined;
    let protocolError: string | undefined;
    // Use stderr only as a fallback for a failed CLI without a terminal
    // explanation. Tool responses are untrusted and never classify the turn.
    let autoUnavailable = false;
    const confirmationDenied =
      /\b(?:soft-denying tool confirmation|tool (?:was )?auto-denied)\b/i;
    const classify = (message: string) => {
      if (authFailure.test(message)) return "auth";
      if (missingConversation.test(message)) return "missing-thread";
      if (invalidModelDiagnostic.test(message)) return "invalid-model";
      if (transientFailure.test(message)) return "transient";
      if (confirmationDenied.test(message)) return "approval";
      if (deniedAction.test(message)) return "permission";
    };
    let stderrFailure: ReturnType<typeof classify>;
    const rejectStream = (error: string) => {
      protocolError ??= error;
      stop();
    };

    stderr.on("line", (line) => {
      stderrFailure = classify(line) ?? stderrFailure;
      if (autoUnavailableDiagnostic.test(line)) {
        autoUnavailable = true;
        stop();
      }
    });
    lines.on("line", (line) => {
      if (!line.trim() || protocolError) return;
      let event;
      try {
        event = object(JSON.parse(line));
      } catch {
        rejectStream("Antigravity emitted invalid streaming JSON");
        return;
      }

      if (event.event === "init") {
        const id = string(event.conversation_id);
        if (
          initialized ||
          !identifier.test(id) ||
          (threadId && threadId !== id)
        ) {
          rejectStream("Antigravity did not start the requested conversation");
          return;
        }
        const init = object(event.init);
        if (init.permission_mode === "always-proceed") {
          rejectStream(
            "Antigravity has an incompatible always-proceed permission policy",
          );
          return;
        }
        if (swarmEnabled && init.model !== leadModel) {
          rejectStream(invalidModelError);
          return;
        }
        if (this.active.has(id) && threadId !== id) {
          rejectStream(
            "An Antigravity run is already active on this conversation",
          );
          return;
        }
        this.active.add(id);
        initialized = true;
        threadId = id;
        try {
          if (!owner.claim("thread:" + threadId) || !child.pid) {
            rejectStream(
              "An Antigravity run is already active on this conversation",
            );
            return;
          }
          input.onThread?.(threadId);
        } catch {
          rejectStream("Could not record the Antigravity conversation");
        }
      } else if (event.event === "step_update") {
        const step = object(event.step_update);
        if (step.step_type !== "tool") return;
        const tool = object(step.tool_info);
        const name = string(step.tool_name) || string(tool.name);
        if (initialized) swarm?.observe(name, step.state, tool, threadId);
        if (step.state !== "ERROR") return;
        const output = string(tool.output) || string(step.error);
        if (
          name.startsWith(`mcp_${this.linearServer}_`) ||
          (name === "call_mcp_tool" &&
            object(tool.parameters).ServerName === this.linearServer)
        ) {
          const operation = linearOperation(
            name === "call_mcp_tool"
              ? string(object(tool.parameters).ToolName)
              : name.slice(`mcp_${this.linearServer}_`.length),
          );
          const status = output.match(
            /\b(?:HTTP|status(?: code)?)[: =]+([45]\d\d)\b/i,
          )?.[1];
          // Keep one coherent failure, never the tool output or parameters.
          linearFailure ??= {
            ...(operation ? { tool: operation.tool } : {}),
            ...(status ? { status: Number(status) } : {}),
          };
        }
      } else if (event.event === "result") {
        if (terminal) {
          rejectStream("Antigravity returned multiple terminal results");
          return;
        }
        terminal = object(event.result);
      }
    });
    input.signal?.addEventListener("abort", stop, { once: true });
    child.stdin.on("error", () => {
      spawnFailed = true;
      stop();
    });
    if (input.signal?.aborted) stop();
    if (!input.signal?.aborted && child.pid)
      child.stdin.end(agyLaunchAuthorization);

    try {
      const { code, signal } = await completion;
      if (input.signal?.aborted) return interrupted();
      if (protocolError) return failureResult(protocolError);
      if (autoUnavailable) return failureResult(autoUnavailableError);
      if (spawnFailed)
        return failureResult(
          "Could not start the configured Antigravity CLI or access its working directory",
        );
      if (
        signal === "SIGINT" ||
        terminal?.status === "INTERRUPTED" ||
        terminal?.status === "CANCELED" ||
        terminal?.finished_reason === "interrupted"
      )
        return failureResult(
          "Antigravity interrupted the run",
          undefined,
          "interrupted",
        );

      if (terminal?.finished_reason === "print_timeout")
        return failureResult("Antigravity exceeded its print timeout");

      const terminalError = string(terminal?.error).trim();
      if (
        code !== 0 ||
        terminal?.status !== "SUCCESS" ||
        terminal.finished_reason === "error" ||
        terminalError
      ) {
        const cause = terminalError
          ? classify(terminalError)
          : !terminal || (!initialized && terminal.status === "ERROR")
            ? stderrFailure
            : undefined;
        if (cause === "auth")
          return failureResult(
            "Antigravity authentication required. Check agy sign-in and the configured Linear MCP connection.",
            "auth",
          );
        if (input.threadId && cause === "missing-thread")
          return failureResult(
            "The saved Antigravity conversation is missing",
            "missing-thread",
          );
        if (cause === "invalid-model") return failureResult(invalidModelError);
        if (cause === "transient")
          return failureResult(
            "Antigravity encountered a temporary service or connection failure",
            "transient",
          );
        // denied_actions is a history, not a terminal decision. Only use it
        // to recover a failed handoff. WAITING can be a new owner question.
        const approvalDenied =
          cause === "approval" ||
          (!terminalError &&
            terminal?.status === "ERROR" &&
            Array.isArray(terminal?.denied_actions) &&
            terminal.denied_actions.length > 0);
        if (
          approvalDenied ||
          terminal?.status === "WAITING" ||
          (!reviewing && cause === "permission")
        )
          return failureResult(
            "An Antigravity action requires permission or input. Check the host's agy tool permissions.",
            reviewing && approvalDenied ? "permission" : undefined,
            "blocked",
          );
        if (cause === "permission")
          return failureResult(
            "An Antigravity operation failed with a permission error",
          );
        return failureResult(
          `Antigravity did not complete successfully (process ${signal ?? code})`,
        );
      }
      if (!initialized || terminal.conversation_id !== threadId)
        return failureResult(
          "Antigravity did not return a result for the current conversation",
        );
      const response = textOutput ? redact(string(terminal.response)) : "";
      // An escalation is never delivery and may precede worker verification.
      const question = swarmEnabled && blockedQuestion(response);
      if (question)
        return {
          threadId,
          outcome: "blocked",
          text: "SYMPHONY_BLOCKED_HUMAN " + question,
        };
      if (swarm && !swarm.verified())
        return failureResult(unverifiedImplementationError);

      const diagnostics = linearFailure ? { linearFailure } : {};
      if (textOutput)
        return response.trim()
          ? { threadId, outcome: "completed", text: response, ...diagnostics }
          : failureResult("Antigravity completed without a final message");
      try {
        const value = object(terminal.structured_output);
        const humanDecision = reviewing && value.decision === "blocked_human";
        const result = parseResult(
          JSON.stringify(
            humanDecision ? { ...value, decision: "blocked" } : value,
          ),
        );
        if (!result.summary.trim()) throw new Error("Empty handoff");
        if (humanDecision) result.humanDecision = true;
        return {
          threadId,
          outcome: "completed",
          ...diagnostics,
          result: {
            ...result,
            summary: redact(result.summary),
            ...(result.issueIds
              ? { issueIds: result.issueIds.map(redact) }
              : {}),
          },
        };
      } catch {
        return failureResult(
          "Antigravity completed without a valid structured result",
        );
      }
    } finally {
      input.signal?.removeEventListener("abort", stop);
      clearTimeout(killTimer);
      if (threadId) this.active.delete(threadId);
      owner.release();
    }
  }
}
