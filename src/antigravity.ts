import { execFile, spawn } from "node:child_process";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import {
  outputSchema,
  parseResult,
  type RunInput,
  type RunResult,
} from "./codex.js";
import { SharedAuthError } from "./recovery.js";

const execute = promisify(execFile);
const autoFlags = ["--no-server", "--mode", "auto", "--sandbox"];
const autoUnavailableDiagnostic =
  /(?:mode auto|auto mode).*(?:not available|unavailable|unsupported)/i;
const invalidModelDiagnostic =
  /invalid model selection|unknown model|unsupported (?:reasoning )?effort/i;
const autoUnavailableError =
  "Antigravity Auto mode is unavailable on this host";
const invalidModelError =
  "Antigravity rejected the configured model or reasoning effort";
const linearReads = [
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
const reviewDeniedLinearWrites = [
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
const transientFailure =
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
  ): Promise<void> {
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
    let result: Record<string, unknown>;
    try {
      result = object(JSON.parse(stdout));
    } catch {
      result = {};
    }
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
  }

  async run(input: RunInput): Promise<RunResult> {
    let threadId = input.threadId ?? "";
    const failureResult = (
      error: string,
      failure?: RunResult["failure"],
      outcome: RunResult["outcome"] = "failed",
    ): RunResult => ({
      threadId,
      outcome,
      error,
      ...(failure ? { failure } : {}),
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
    try {
      await this.checkAuto(cwd, input.model, input.reasoning, input.signal);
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
    const implementation = input.direct ? undefined : input.implementation;
    if (
      implementation &&
      (implementation.model !== input.model ||
        implementation.reasoning !== input.reasoning)
    ) {
      try {
        await this.checkAuto(
          cwd,
          implementation.model,
          implementation.reasoning,
          input.signal,
        );
      } catch (error) {
        if (input.signal?.aborted) return interrupted();
        if (error instanceof SharedAuthError)
          return failureResult(error.message, "auth");
        return failureResult(
          error instanceof Error
            ? `Could not verify the Antigravity Implementation model and reasoning: ${error.message}`
            : "Could not verify the Antigravity Implementation model and reasoning",
        );
      }
    }
    if (input.signal?.aborted) return interrupted();
    if (threadId && this.active.has(threadId))
      return failureResult(
        "An Antigravity run is already active on this conversation",
      );
    const textOutput = input.outputFormat === "text";
    const reviewing = input.role === "review";
    const linearPermissions = (tools: string[]) =>
      tools.map((tool) => `mcp(${this.linearServer}/${tool})`);
    const args = [
      ...autoFlags,
      "--disable-slash-commands",
      "--model",
      input.model,
      "--effort",
      input.reasoning,
      "--output-format",
      "stream-json",
      "--settings",
      JSON.stringify({
        permissions: {
          allow: [
            ...linearPermissions(
              reviewing
                ? linearReads
                : [...linearReads, "save_comment", "save_issue"],
            ),
            ...githubReads.map((operation) => `command(gh ${operation})`),
            ...(reviewing ? ["command(gh pr review --comment)"] : []),
          ],
          ...(reviewing
            ? { deny: linearPermissions(reviewDeniedLinearWrites) }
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
    if (!textOutput) args.push("--json-schema", JSON.stringify(outputSchema));

    const prompt = [
      input.developerInstructions,
      `Use the configured official Linear MCP server named ${this.linearServer}. For lazy-loaded tools, use call_mcp_tool with that ServerName and the documented ToolName and Arguments. If an MCP response points to a saved output file, read it before acting. Follow the supplied workflow and permission boundaries.`,
      reviewing
        ? "Use Linear for read-only context. Publish the review through GitHub. For a COMMENT review use gh pr review --comment with the pull request argument after --comment."
        : undefined,
      ...(input.skills?.map(
        ({ name, path }) => `Read and apply the ${name} skill at ${path}.`,
      ) ?? []),
      input.prompt,
    ]
      .filter(Boolean)
      .join("\n\n");
    args.push(`--print=${prompt}`);

    const detached = process.platform !== "win32";
    let child;
    try {
      child = spawn(this.command, args, {
        cwd,
        detached,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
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
        if (detached) process.kill(-child.pid, signal);
        else child.kill(signal);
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
    let permissionDenied = false;
    let toolFailed = false;
    let authenticationRequired = false;
    let conversationMissing = false;
    let transient = false;
    let invalidModel = false;
    let autoUnavailable = false;
    const diagnose = (diagnostic: string) => {
      authenticationRequired ||= authFailure.test(diagnostic);
      conversationMissing ||= missingConversation.test(diagnostic);
      transient ||= transientFailure.test(diagnostic);
      permissionDenied ||= deniedAction.test(diagnostic);
      invalidModel ||= invalidModelDiagnostic.test(diagnostic);
      autoUnavailable ||= autoUnavailableDiagnostic.test(diagnostic);
    };
    const rejectStream = (error: string) => {
      protocolError ??= error;
      stop();
    };

    stderr.on("line", (line) => {
      diagnose(line);
      if (autoUnavailable) stop();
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
          input.onThread?.(threadId);
        } catch {
          rejectStream("Could not record the Antigravity conversation");
        }
      } else if (event.event === "step_update") {
        const step = object(event.step_update);
        if (step.step_type !== "tool" || step.state !== "ERROR") return;
        const tool = object(step.tool_info);
        const output = string(tool.output) || string(step.error);
        if (deniedAction.test(output)) permissionDenied = true;
        const name = string(step.tool_name) || string(tool.name);
        if (
          name.startsWith(`mcp_${this.linearServer}_`) ||
          (name === "call_mcp_tool" &&
            object(tool.parameters).ServerName === this.linearServer)
        ) {
          diagnose(output);
          toolFailed = true;
        }
      } else if (event.event === "result") {
        if (terminal) {
          rejectStream("Antigravity returned multiple terminal results");
          return;
        }
        terminal = object(event.result);
        diagnose(string(terminal.error));
      }
    });
    input.signal?.addEventListener("abort", stop, { once: true });
    if (input.signal?.aborted) stop();

    try {
      const { code, signal } = await completion;
      if (input.signal?.aborted) return interrupted();
      if (authenticationRequired)
        return failureResult(
          "Antigravity authentication required. Check agy sign-in and the configured Linear MCP connection.",
          "auth",
        );
      if (input.threadId && conversationMissing)
        return failureResult(
          "The saved Antigravity conversation is missing",
          "missing-thread",
        );
      if (protocolError) return failureResult(protocolError);
      if (autoUnavailable) return failureResult(autoUnavailableError);
      if (
        permissionDenied ||
        (Array.isArray(terminal?.denied_actions) &&
          terminal.denied_actions.length > 0) ||
        terminal?.status === "WAITING"
      )
        return failureResult(
          "An Antigravity action requires permission or input. Check the host's agy tool permissions.",
          undefined,
          "blocked",
        );
      if (spawnFailed)
        return failureResult(
          "Could not start the configured Antigravity CLI or access its working directory",
        );
      if (invalidModel) return failureResult(invalidModelError);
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
      if (
        transient &&
        (toolFailed ||
          code !== 0 ||
          terminal?.status !== "SUCCESS" ||
          terminal.finished_reason === "error")
      )
        return failureResult(
          "Antigravity encountered a temporary service or connection failure",
          "transient",
        );
      if (toolFailed)
        return failureResult(
          "An official Linear MCP tool call failed during the Antigravity run",
        );
      if (
        code !== 0 ||
        terminal?.status !== "SUCCESS" ||
        terminal.finished_reason === "error" ||
        terminal.finished_reason === "print_timeout"
      )
        return failureResult(
          `Antigravity did not complete successfully (process ${signal ?? code})`,
        );
      if (!initialized || terminal.conversation_id !== threadId)
        return failureResult(
          "Antigravity did not return a result for the current conversation",
        );

      if (textOutput) {
        const response = string(terminal.response);
        return response.trim()
          ? { threadId, outcome: "completed", text: redact(response) }
          : failureResult("Antigravity completed without a final message");
      }
      try {
        const result = parseResult(JSON.stringify(terminal.structured_output));
        return {
          threadId,
          outcome: "completed",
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
    }
  }
}
