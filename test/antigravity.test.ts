import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { AntigravityRunner } from "../src/antigravity.js";
import type { RunInput } from "../src/codex.js";
import { SharedAuthError } from "../src/recovery.js";

const structured = {
  decision: "ready_to_merge",
  summary: "Reviewed current head",
  prNumber: 65,
  issueIds: null,
};

async function fixture(
  t: TestContext,
  options: {
    init?: false | Record<string, unknown>;
    events?: Record<string, unknown>[];
    result?: false | Record<string, unknown>;
    stderr?: string;
    code?: number;
    loginCode?: number;
    preflightStderr?: string;
    preflightCode?: number;
    preflightModel?: { id: string; effort: string };
    wait?: boolean;
  } = {},
) {
  const cwd = await mkdtemp(join(tmpdir(), "symphony-agy-test-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const command = join(cwd, "agy.mjs");
  const invocations = join(cwd, "arguments.ndjson");
  await writeFile(
    command,
    `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const options = ${JSON.stringify(options)};
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(invocations)}, JSON.stringify({ args, cwd: process.cwd() }) + "\\n");
if (args[0] === "login") {
  process.stderr.write("Synthetic account diagnostics are private\\n");
  process.exitCode = options.loginCode ?? 0;
} else if (args.includes("--print=/model")) {
  if (options.preflightStderr) process.stderr.write(options.preflightStderr + "\\n");
  const model = options.preflightModel ?? { id: args[args.indexOf("--model") + 1], effort: args[args.indexOf("--effort") + 1] };
  process.stdout.write(JSON.stringify({ status: "SUCCESS", num_turns: 0, command: { name: "model", data: model } }));
  process.exitCode = options.preflightCode ?? 0;
} else {
  const resumedAt = args.indexOf("--conversation");
  const id = resumedAt >= 0 ? args[resumedAt + 1] : "new-turn";
  const send = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
  if (options.wait) {
    const waiting = setInterval(() => {}, 500);
    process.on("SIGINT", () => setTimeout(() => clearInterval(waiting), 20));
  }
  const expanded = args.some((arg) => arg.startsWith("--print=/swarm ")) ? [{ name: "swarm", type: "skill" }] : [];
  if (options.init !== false) send({ event: "init", conversation_id: id, init: { model: args[args.indexOf("--model") + 1], tools: ["call_mcp_tool"], permission_mode: "request-review", expanded_commands: expanded }, ...options.init });
  for (const event of options.events ?? []) send(event);
  if (options.stderr) process.stderr.write(options.stderr + "\\n");
  if (!options.wait && options.result !== false) send({
    event: "result",
    result: { conversation_id: id, status: "SUCCESS", structured_output: ${JSON.stringify(structured)}, ...options.result },
  });
  process.exitCode = options.code ?? 0;
}
`,
    { mode: 0o700 },
  );
  const input: RunInput = {
    cwd,
    prompt: "Run DEV-123; $(ordinary ticket text)",
    model: "gemini-4-neon-high",
    reasoning: "high",
  };
  const runner = new AntigravityRunner(command, "official-linear");
  const calls = async (): Promise<{ args: string[]; cwd: string }[]> =>
    (await readFile(invocations, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  return { input, runner, calls };
}

test("pins the configured agy model, effort, workspace, conversation and invocation permissions", async (t) => {
  const { input, runner, calls } = await fixture(t, {
    events: [
      {
        event: "step_update",
        step_update: {
          step_type: "tool",
          state: "DONE",
          tool_name: "call_mcp_tool",
          tool_info: {
            parameters: {
              ServerName: "official-linear",
              ToolName: "save_issue",
            },
          },
        },
      },
    ],
  });
  const ids: string[] = [];
  const response = await runner.run({
    ...input,
    writableRoots: [input.cwd, "owned-worktree", "./owned-worktree"],
    threadId: "saved-conversation",
    developerInstructions: "Follow the workpad",
    skills: [{ name: "symphony-execute", path: "/skills/SKILL.md" }],
    onThread: (id) => ids.push(id),
  });
  assert.deepEqual(response, {
    threadId: "saved-conversation",
    outcome: "completed",
    result: {
      decision: "ready_to_merge",
      summary: "Reviewed current head",
      prNumber: 65,
    },
  });
  assert.deepEqual(ids, ["saved-conversation"]);
  const [probe, { args, cwd }] = await calls();
  assert.ok(probe.args.includes("--print=/model"));
  const after = (option: string) => args[args.indexOf(option) + 1];
  assert.equal(cwd, input.cwd);
  assert.equal(after("--model"), "gemini-4-neon-high");
  assert.equal(after("--effort"), "high");
  assert.equal(after("--output-format"), "stream-json");
  assert.equal(after("--mode"), "auto");
  assert.equal(after("--conversation"), "saved-conversation");
  assert.equal(after("--add-dir"), join(cwd, "owned-worktree"));
  assert.equal(args.filter((arg) => arg === "--add-dir").length, 1);
  assert.ok(args.includes("--sandbox"));
  assert.ok(args.includes("--no-server"));
  assert.ok(!args.includes("--continue"));
  assert.ok(!args.includes("--dangerously-skip-permissions"));
  const schema = JSON.parse(after("--json-schema"));
  assert.ok(schema.required.includes("decision"));
  const permissions: string[] = JSON.parse(after("--settings")).permissions
    .allow;
  for (const tool of [
    "get_issue",
    "save_comment",
    "save_issue",
    "RetrieveEntities",
    "PostComment",
    "UpdateIssue",
  ])
    assert.ok(permissions.includes(`mcp(official-linear/${tool})`));
  assert.ok(!permissions.some((permission) => permission.includes("*")));
  const prompt = args.find((arg) => arg.startsWith("--print="));
  assert.ok(prompt?.includes(input.prompt));
  assert.ok(prompt?.includes("Follow the workpad"));
  assert.ok(prompt?.includes("call_mcp_tool"));
  assert.ok(prompt?.includes("/skills/SKILL.md"));
});

const implementation = { model: "gemini-4-hydrogen-low", reasoning: "low" };

function toolResult(
  name: string,
  parameters: Record<string, unknown>,
  output: Record<string, unknown>,
) {
  return {
    event: "step_update",
    step_update: {
      step_type: "tool",
      state: "DONE",
      tool_name: name,
      tool_info: { parameters, output: JSON.stringify(output) },
    },
  };
}

const lead = { role: "execution" as const, implementation };

const add = (name: string, model = implementation.model) =>
  toolResult(
    "swarm",
    { action: "add", name, model: implementation.model },
    {
      status: "added",
      name,
      model,
      conversation_id: `${name}-conversation`,
    },
  );
const member = (
  name: string,
  lastPost: number,
  model = implementation.model,
) => ({
  name,
  role: "worker",
  model,
  killed: false,
  last_post_seq: lastPost,
});
const status = (...members: Record<string, unknown>[]) =>
  toolResult("swarm", { action: "status" }, { members });
const board = (...messages: Record<string, unknown>[]) =>
  toolResult("read_board", { since: 0, channel: "*" }, { messages });
const start = { seq: 1, agent: "coordinator", text: "Scope confirmed" };
const progress = [
  { seq: 3, agent: "parser", text: "Running checks" },
  { seq: 4, agent: "parser", text: "Checking parser output" },
];
const assignment = {
  seq: 3,
  agent: "parser",
  text: "@helper [symphony-assignment smoke] Check the parser",
};
const parserBrief = {
  seq: 2,
  agent: "coordinator",
  text: "@parser [symphony-assignment parse] Fix the parser",
};
const helperReport = {
  seq: 4,
  agent: "helper",
  text: "@parser [symphony-complete smoke 3] Smoke test passed",
};
const parserReport = {
  seq: 5,
  agent: "parser",
  text: "@coordinator [symphony-complete parse 2] Parser tests passed",
};
const testerBrief = {
  seq: 6,
  agent: "coordinator",
  text: "@tester [symphony-assignment verify] Verify the diff",
};
const testerReport = {
  seq: 7,
  agent: "tester",
  text: "@coordinator [symphony-complete verify 6] Expected behavior verified",
};

const completeRoster = status(
  member("parser", 5),
  member("helper", 4),
  member("tester", 7),
);
const completeBoard = board(
  start,
  parserBrief,
  assignment,
  helperReport,
  parserReport,
  testerBrief,
  testerReport,
);

test("runs without worker evidence or worker preflight when the Lead works alone", async (t) => {
  const { input, runner, calls } = await fixture(t);
  assert.equal(
    (
      await runner.run({
        ...input,
        ...lead,
        implementation: { model: "unavailable-model", reasoning: "bogus" },
      })
    ).outcome,
    "completed",
  );
  const [probe, dispatch] = await calls();
  assert.equal((await calls()).length, 2);
  assert.ok(probe.args.includes("--print=/model"));
  const prompt = dispatch.args.find((arg) => arg.startsWith("--print=/swarm "));
  assert.match(prompt ?? "", /worker model and reasoning are unavailable/);
  assert.ok(!dispatch.args.includes("--disable-slash-commands"));
});

test("accepts work assigned mid-run to several workers and a nested helper", async (t) => {
  const { input, runner, calls } = await fixture(t, {
    events: [
      toolResult("grep_search", {}, {}),
      add("parser"),
      add("tester"),
      completeBoard,
      completeRoster,
    ],
  });
  assert.equal((await runner.run({ ...input, ...lead })).outcome, "completed");
  const [, dispatch] = await calls();
  assert.match(
    dispatch.args.find((arg) => arg.startsWith("--print=/swarm ")) ?? "",
    /explicit model ID gemini-4-hydrogen-low/,
  );
});

test("resumes the same swarm with its existing assignments and reports", async (t) => {
  const { input, runner } = await fixture(t, {
    events: [completeRoster, completeBoard],
  });
  const result = await runner.run({
    ...input,
    ...lead,
    threadId: "saved-conversation",
  });
  assert.equal(result.outcome, "completed");
  assert.equal(result.threadId, "saved-conversation");
});

test("accepts a resumed Lead with a confirmed empty swarm", async (t) => {
  const { input, runner } = await fixture(t, {
    events: [
      toolResult(
        "swarm",
        { action: "status" },
        { status: "no swarm yet; add a worker to start one" },
      ),
    ],
  });
  assert.equal(
    (await runner.run({ ...input, ...lead, threadId: "saved-conversation" }))
      .outcome,
    "completed",
  );
});

test("retains evidence from an existing single-worker conversation", async (t) => {
  const { input, runner } = await fixture(t, {
    events: [
      status(member("implementation", 2)),
      board(start, {
        seq: 2,
        agent: "implementation",
        text: "@coordinator [symphony-implementation-complete] Verified",
      }),
    ],
  });
  assert.equal(
    (await runner.run({ ...input, ...lead, threadId: "saved-conversation" }))
      .outcome,
    "completed",
  );
});

test("rejects a saved conversation that skips swarm evidence", async (t) => {
  const { input, runner } = await fixture(t, {
    init: {
      init: {
        model: "gemini-4-neon-high",
        expanded_commands: [],
        permission_mode: "request-review",
      },
    },
  });
  const result = await runner.run({
    ...input,
    ...lead,
    threadId: "saved-conversation",
  });
  assert.equal(result.outcome, "failed");
  assert.match(result.error ?? "", /did not verify the swarm/);
});

test("rejects unfinished work, disguised or stale evidence, and model substitutions", async (t) => {
  for (const events of [
    [add("parser")],
    [add("parser"), status(member("parser", 5)), board(parserBrief)],
    [
      add("parser"),
      status(member("parser", 5)),
      board(start, parserBrief, ...progress, {
        ...parserReport,
        agent: "coordinator",
      }),
    ],
    [
      add("parser"),
      status(member("parser", 6)),
      board(start, parserBrief, ...progress, parserReport),
    ],
    [
      add("parser"),
      status({ ...member("parser", 5), last_post_seq: undefined }),
      board(start, parserBrief, ...progress, parserReport),
    ],
    [
      add("parser"),
      status({ ...member("parser", 5), killed: true }),
      board(start, parserBrief, ...progress, parserReport),
    ],
    [
      add("parser"),
      status(member("parser", 5)),
      board(start, parserBrief, ...progress, {
        ...parserReport,
        text: "@coordinator [symphony-complete parse 2]",
      }),
    ],
    [
      add("parser"),
      status(member("parser", 5, "gemini-4-hydrogen-medium")),
      board(start, parserBrief, ...progress, parserReport),
    ],
    [
      add("parser", "gemini-4-hydrogen-medium"),
      status(member("parser", 5)),
      board(start, parserBrief, ...progress, parserReport),
    ],
    [
      add("parser"),
      status(member("parser", 5), member("helper", 4)),
      board(start, parserBrief, assignment, progress[1], parserReport),
    ],
    [
      add("parser"),
      status(member("parser", 5)),
      board(
        start,
        parserBrief,
        { ...parserBrief, seq: 3 },
        progress[1],
        parserReport,
      ),
    ],
  ]) {
    const { input, runner } = await fixture(t, { events });
    const result = await runner.run({ ...input, ...lead });
    assert.equal(result.outcome, "failed");
    assert.match(result.error ?? "", /did not verify the swarm/);
  }
});

test("a resumed Lead must read every board page through the reported head", async (t) => {
  const firstPage = toolResult(
    "read_board",
    { since: 0, channel: "*" },
    { head: 5, messages: [start, parserBrief] },
  );
  const lastPage = toolResult(
    "read_board",
    { since: 2, channel: "*" },
    { head: 5, messages: [...progress, parserReport] },
  );
  const roster = status(member("parser", 5));
  for (const [events, expected] of [
    [[roster, firstPage, lastPage], "completed"],
    [[roster, board(parserBrief, ...progress, parserReport)], "failed"],
    [[roster, board(start, parserBrief, progress[1], parserReport)], "failed"],
    [
      [
        roster,
        toolResult(
          "read_board",
          { since: 0, channel: "*" },
          {
            head: 6,
            messages: [start, parserBrief, ...progress, parserReport],
          },
        ),
      ],
      "failed",
    ],
  ] as const) {
    const { input, runner } = await fixture(t, { events: [...events] });
    assert.equal(
      (await runner.run({ ...input, ...lead, threadId: "saved-conversation" }))
        .outcome,
      expected,
    );
  }
});

test("a delayed report from the same worker cannot verify a newer assignment", async (t) => {
  const retry = {
    seq: 6,
    agent: "coordinator",
    text: "@parser [symphony-reassign parse] Check the revised parser",
  };
  const posted = toolResult("post_message", { text: retry.text }, {});
  for (const completed of [false, true]) {
    const later = {
      ...parserReport,
      seq: 7,
      text: completed
        ? "@coordinator [symphony-complete parse 6] Verified revised parser"
        : parserReport.text,
    };
    const { input, runner } = await fixture(t, {
      events: [
        add("parser"),
        posted,
        status(member("parser", 7)),
        board(start, parserBrief, ...progress, parserReport, retry, later),
      ],
    });
    assert.equal(
      (await runner.run({ ...input, ...lead })).outcome,
      completed ? "completed" : "failed",
    );
  }
});

test("an uncertain reassignment cannot reuse an earlier completion without checking the board", async (t) => {
  const failed = toolResult(
    "post_message",
    { text: "@parser [symphony-reassign parse] Verify changes" },
    {},
  );
  failed.step_update.state = "ERROR";
  const roster = status(member("parser", 5));
  const history = [start, parserBrief, ...progress, parserReport];
  for (const rechecked of [false, true]) {
    const events = [add("parser"), roster, board(...history), failed, roster];
    if (rechecked)
      events.push(
        toolResult(
          "read_board",
          { channel: "*", since: 5 },
          { head: 5, messages: [] },
        ),
      );
    const { runner, input } = await fixture(t, { events });
    assert.equal(
      (await runner.run({ ...input, ...lead })).outcome,
      rechecked ? "completed" : "failed",
    );
  }
});

test("preserves an interrupted swarm conversation without accepting unfinished work", async (t) => {
  const { input, runner } = await fixture(t, {
    events: [add("parser")],
    result: { status: "INTERRUPTED" },
  });
  assert.deepEqual(await runner.run({ ...input, ...lead }), {
    threadId: "new-turn",
    outcome: "interrupted",
    error: "Antigravity interrupted the run",
  });
});

test("rejects model and effort substitutions before sending a prompt", async (t) => {
  for (const preflightModel of [
    { id: "gemini-4-neon-high", effort: "low" },
    { id: "gemini-4-hydrogen-high", effort: "high" },
  ]) {
    const { input, runner, calls } = await fixture(t, { preflightModel });
    const result = await runner.run({ ...input, ...lead });
    assert.equal(result.outcome, "failed");
    assert.match(
      result.error ?? "",
      /rejected the configured model or reasoning/,
    );
    assert.equal((await calls()).length, 1);
  }
});

test("gives the reviewer read-only Linear access and a GitHub COMMENT review command", async (t) => {
  const { input, runner, calls } = await fixture(t);
  assert.equal(
    (await runner.run({ ...input, role: "review" })).outcome,
    "completed",
  );
  const [, { args }] = await calls();
  const { allow, deny }: { allow: string[]; deny: string[] } = JSON.parse(
    args[args.indexOf("--settings") + 1],
  ).permissions;
  assert.ok(allow.includes("mcp(official-linear/get_issue)"));
  assert.ok(allow.includes("mcp(official-linear/RetrieveEntities)"));
  assert.ok(allow.includes("command(gh pr review)"));
  assert.ok(!allow.includes("command(gh pr)"));
  const prompt = args.find((arg) => arg.startsWith("--print="))!;
  assert.match(prompt, /gh pr review --comment NUMBER --repo/);
  assert.match(prompt, /Never use --approve .*--request-changes/);
  for (const tool of [
    "save_issue",
    "save_comment",
    "delete_comment",
    "PostComment",
    "EditComment",
    "CreateIssue",
    "UpdateIssue",
    "update_issue",
    "DeleteIssue",
    "ShareDocument",
    "UpdatePullRequestReviewFinding",
    "UpdateProject",
    "MergePullRequest",
    "RunAutomation",
  ]) {
    assert.ok(!allow.includes(`mcp(official-linear/${tool})`));
    assert.ok(deny.includes(`mcp(official-linear/${tool})`));
  }
});

test("captures new conversation IDs and cleans secrets from Lead text", async (t) => {
  const { input, runner, calls } = await fixture(t, {
    result: {
      response: "Handoff with Bearer fake-token and client_secret=fake-secret",
    },
  });
  const result = await runner.run({ ...input, outputFormat: "text" });
  assert.deepEqual(result, {
    threadId: "new-turn",
    outcome: "completed",
    text: "Handoff with Bearer [redacted] and client_secret=[redacted]",
  });
  const [, { args }] = await calls();
  assert.ok(!args.includes("--json-schema"));
  assert.ok(!args.includes("--conversation"));
});

test("requires both process success and a current, validated terminal result", async (t) => {
  for (const options of [
    { code: 2 },
    { result: false as const },
    { result: { status: "ERROR", error: "Private output token: fake-token" } },
    {
      result: { structured_output: null, response: JSON.stringify(structured) },
    },
    {
      result: {
        structured_output: { ...structured, decision: ["ready_to_merge"] },
      },
    },
    { result: { structured_output: { ...structured, prNumber: 0 } } },
    { result: { conversation_id: "unrelated-conversation" } },
    { result: { finished_reason: "print_timeout" } },
    { init: false as const },
    {
      stderr:
        "warning: --mode auto is not available for this account; continuing in the default mode.",
    },
    { init: { init: { permission_mode: "always-proceed" } } },
  ]) {
    const { input, runner } = await fixture(t, options);
    const response = await runner.run(input);
    assert.equal(response.outcome, "failed", response.error);
    assert.equal(response.result, undefined);
    assert.doesNotMatch(JSON.stringify(response), /fake-token/);
  }
});

test("a failed Linear read is diagnostic when the review delivers a valid result", async (t) => {
  for (const output of [
    'Could not fetch file "AGENTS.md": Not Found',
    "HTTP 401 Authentication required",
    "Invalid arguments: expected types",
    "HTTP 404",
    "HTTP 503",
  ]) {
    const { input, runner } = await fixture(t, {
      events: [
        {
          event: "step_update",
          step_update: {
            step_type: "tool",
            state: "ERROR",
            tool_name: "call_mcp_tool",
            tool_info: {
              parameters: {
                ServerName: "official-linear",
                ToolName: "GetPullRequestFile",
              },
              output,
            },
          },
        },
      ],
    });
    const response = await runner.run({ ...input, role: "review" });
    assert.equal(response.outcome, "completed");
    assert.equal(response.result?.decision, "ready_to_merge");
    assert.equal(response.failure, undefined);
    assert.equal(response.linearFailure?.tool, "GetPullRequestFile");
    if (output === "HTTP 503") assert.equal(response.linearFailure.status, 503);
  }
});

test("tool diagnostics cannot trigger fallback detection or override terminal errors", async (t) => {
  const events = [
    {
      event: "step_update",
      step_update: {
        step_type: "tool",
        state: "ERROR",
        tool_name: "mcp_official-linear_DescribeEntityTypes",
        tool_info: {
          output: "HTTP 401 invalid model selection. Auto mode unavailable",
        },
      },
    },
    toolResult(
      "mcp_official-linear_DescribeEntityTypes",
      { types: ["Issue"] },
      {},
    ),
  ];
  for (const [result, expected] of [
    [{ response: "SYMPHONY_REQUEST_REVIEW" }, "completed"],
    [{ status: "ERROR", error: "HTTP 503" }, "transient"],
    [{ status: "ERROR", error: "Authentication required" }, "auth"],
    [{ status: "INTERRUPTED" }, "interrupted"],
    [{ finished_reason: "print_timeout" }, "failed"],
  ] as const) {
    const { runner, input } = await fixture(t, {
      events,
      result,
      stderr: "unknown model",
    });
    const response = await runner.run({
      ...input,
      ...lead,
      outputFormat: "text",
    });
    assert.equal(response.failure ?? response.outcome, expected);
    if (expected === "completed")
      assert.equal(response.text, "SYMPHONY_REQUEST_REVIEW");
  }
});

test("failed swarm creation needs a fresh roster, not a successful retry of the same operation", async (t) => {
  const failed = add("parser");
  failed.step_update.state = "ERROR";
  for (const [events, expected] of [
    [[failed], "failed"],
    [[failed, status()], "completed"],
    [[failed, status(member("parser", 5))], "failed"],
  ] as const) {
    const { runner, input } = await fixture(t, { events: [...events] });
    const result = await runner.run({ ...input, ...lead });
    assert.equal(result.outcome, expected);
  }
});

test("Lead preserves only a terminal blocker after a failed Linear write or tool denial", async (t) => {
  const marker =
    "SYMPHONY_BLOCKED_HUMAN Which budget applies? Confirm before deployment.";
  const writeError = {
    event: "step_update",
    step_update: {
      step_type: "tool",
      state: "ERROR",
      tool_name: "call_mcp_tool",
      tool_info: {
        parameters: { ServerName: "official-linear", ToolName: "PostComment" },
        output: "HTTP 422",
      },
    },
  };
  for (const denied of [true, false]) {
    const { input, runner } = await fixture(t, {
      events: denied ? [] : [writeError],
      result: {
        response: "private notes\n" + marker,
        denied_actions: denied ? [{ action: "mcp" }] : [],
      },
    });
    const result = await runner.run({
      ...input,
      ...lead,
      outputFormat: "text",
    });
    assert.equal(result.outcome, "blocked");
    assert.equal(result.text, marker);
  }
  for (const result of [
    { response: "" },
    { response: marker, conversation_id: "other" },
    { response: marker, finished_reason: "print_timeout" },
  ]) {
    const { input, runner } = await fixture(t, {
      events: [writeError],
      result,
    });
    const response = await runner.run({
      ...input,
      ...lead,
      outputFormat: "text",
    });
    assert.equal(response.outcome, "failed");
    assert.equal(response.text, undefined);
  }
});

test("intermediate denials do not veto valid results or disclose details", async (t) => {
  for (const options of [
    {
      result: {
        denied_actions: [{ action: "mcp", display_name: "CallMcpTool" }],
      },
    },
    { stderr: "jetski: a tool was auto-denied. Details: fake-token" },
    {
      events: [
        {
          event: "step_update",
          step_update: {
            step_type: "tool",
            state: "ERROR",
            tool_name: "call_mcp_tool",
            tool_info: {
              parameters: {
                ServerName: "official-linear",
                ToolName: "save_issue",
              },
              output: "permission check failed for mcp (fake-token)",
            },
          },
        },
      ],
    },
  ]) {
    const { input, runner } = await fixture(t, options);
    const response = await runner.run(input);
    assert.equal(response.outcome, "completed");
    assert.equal(response.result?.decision, "ready_to_merge");
    assert.doesNotMatch(JSON.stringify(response), /fake-token/);
  }
});

test("classifies sign-in, temporary API errors, missing conversations and launch errors", async (t) => {
  for (const [error, failure] of [
    ["Authentication required. Bearer fake-token", "auth"],
    ["HTTP 503: fake-token", "transient"],
    ["Conversation old-conversation not found. fake-token", "missing-thread"],
    ["invalid model selection: fake-token", undefined],
  ] as const) {
    const { input, runner } = await fixture(t, {
      init: false,
      code: 1,
      loginCode: 1,
      result: { status: "ERROR", error, conversation_id: "" },
    });
    const response = await runner.run({
      ...input,
      threadId: "old-conversation",
    });
    assert.equal(response.outcome, "failed");
    assert.equal(response.threadId, "old-conversation");
    assert.equal(response.failure, failure);
    assert.doesNotMatch(JSON.stringify(response), /fake-token/);
    await assert.rejects(
      runner.checkAuth(),
      (error) =>
        error instanceof SharedAuthError && error.service === "Antigravity",
    );
  }

  const { input, runner, calls } = await fixture(t);
  await runner.checkAuth();
  assert.deepEqual((await calls())[0].args, ["login", "--status"]);
  const missing = new AntigravityRunner(
    join(input.cwd, "missing-agy"),
    "official-linear",
  );
  assert.match((await missing.run(input)).error ?? "", /Could not start/);
  await assert.rejects(missing.checkAuth(), /Could not check Antigravity/);
});

test("fails before submitting task context if Auto or Antigravity sign-in is unavailable", async (t) => {
  const fallback = await fixture(t, {
    preflightStderr:
      "warning: --mode auto is not available: AppArmor restricts unprivileged user namespaces; continuing in the default mode.",
  });
  const unavailable = await fallback.runner.run(fallback.input);
  assert.equal(unavailable.outcome, "failed");
  assert.match(unavailable.error ?? "", /Auto mode is unavailable/);
  assert.equal((await fallback.calls()).length, 1);
  assert.ok(
    !(await fallback.calls())[0].args.join(" ").includes(fallback.input.prompt),
  );

  const signedOut = await fixture(t, {
    preflightCode: 1,
    preflightStderr:
      "Authentication required. Private OAuth details: fake-token",
  });
  assert.equal((await signedOut.runner.run(signedOut.input)).failure, "auth");
  assert.equal((await signedOut.calls()).length, 1);
});

test("a resume cannot substitute a different conversation", async (t) => {
  const { runner, input } = await fixture(t, {
    init: { conversation_id: "new-conversation" },
  });
  const response = await runner.run({
    ...input,
    threadId: "saved-conversation",
    onThread: () => assert.fail("Unexpected conversation became active"),
  });
  assert.equal(response.outcome, "failed");
  assert.equal(response.threadId, "saved-conversation");
  assert.match(response.error ?? "", /requested conversation/);
});

test(
  "abort keeps the conversation ID and waits for the owned process to exit",
  { timeout: 5_000 },
  async (t) => {
    const { runner, input, calls } = await fixture(t, { wait: true });
    const controller = new AbortController();
    let markStarted!: (id: string) => void;
    const started = new Promise<string>((done) => {
      markStarted = done;
    });
    const pending = runner.run({
      ...input,
      threadId: "saved-conversation",
      onThread: markStarted,
      signal: controller.signal,
    });
    assert.equal(await Promise.race([started, pending]), "saved-conversation");
    const duplicate = await runner.run({
      ...input,
      threadId: "saved-conversation",
    });
    assert.match(duplicate.error ?? "", /already active/);
    controller.abort();
    assert.deepEqual(await pending, {
      threadId: "saved-conversation",
      outcome: "interrupted",
      error: "Run was aborted",
    });
    const skipped = await runner.run({ ...input, signal: controller.signal });
    assert.equal(skipped.outcome, "interrupted");
    assert.equal((await calls()).length, 2);
  },
);

test("a human decision from a read-only reviewer reaches the coordinator", async (t) => {
  const { runner, input } = await fixture(t, {
    result: {
      structured_output: {
        ...structured,
        decision: "blocked_human",
        summary: "May we publish? Resume after approval.",
      },
    },
  });
  const response = await runner.run({ ...input, role: "review" });
  assert.equal(response.result?.decision, "blocked");
  assert.equal(response.result?.humanDecision, true);
});

test("print timeout retains its terminal cause regardless of earlier denials", async (t) => {
  for (const denied_actions of [[], [{ action: "command" }]]) {
    const { runner, input } = await fixture(t, {
      result: {
        status: "ERROR",
        finished_reason: "print_timeout",
        denied_actions,
      },
    });
    const result = await runner.run({ ...input, role: "review" });
    assert.equal(result.outcome, "failed");
    assert.equal(result.failure, undefined);
    assert.match(result.error!, /timeout/);
  }
});

test("startup sign-in failure survives an empty terminal error without reclassifying active tool noise", async (t) => {
  for (const init of [false, {}] as const) {
    const { runner, input } = await fixture(t, {
      init,
      code: 1,
      stderr: "Authentication required",
      result: { status: "ERROR" },
    });
    const result = await runner.run(input);
    assert.equal(result.outcome, "failed");
    assert.equal(result.failure, init ? undefined : "auth");
  }
});

test("terminal review denial is distinct from a waiting human question", async (t) => {
  for (const [result, expected] of [
    [
      {
        status: "ERROR",
        denied_actions: [{ action: "command", display_name: "Bash" }],
      },
      "permission",
    ],
    [{ status: "WAITING" }, undefined],
    [
      {
        status: "WAITING",
        denied_actions: [{ action: "mcp", display_name: "CallMcpTool" }],
      },
      undefined,
    ],
  ] as const) {
    const { runner, input } = await fixture(t, { result });
    const response = await runner.run({ ...input, role: "review" });
    assert.equal(response.outcome, "blocked");
    assert.equal(response.failure, expected);
    assert.equal(response.threadId, "new-turn");
    assert.equal(response.result, undefined);
  }
});

test("review handoff after a verified post denies another gh pr review", async (t) => {
  const { runner, input, calls } = await fixture(t);
  await runner.run({
    ...input,
    role: "review",
    threadId: "saved",
    reviewPosted: true,
  });
  const [, { args }] = await calls();
  const { allow, deny } = JSON.parse(
    args[args.indexOf("--settings") + 1],
  ).permissions;
  assert.ok(!allow.includes("command(gh pr review)"));
  assert.ok(deny.includes("command(gh pr review)"));
  assert.ok(allow.includes("command(gh pr view)"));
  assert.ok(deny.includes("mcp(official-linear/save_issue)"));
});

test("review retries distinguish CLI confirmation diagnostics from file errors", async (t) => {
  const io = await fixture(t, {
    events: [
      {
        event: "step_update",
        step_update: {
          step_type: "tool",
          state: "ERROR",
          tool_name: "run_command",
          tool_info: { output: "gh: open review.md: permission denied" },
        },
      },
    ],
    result: { status: "ERROR", denied_actions: [] },
  });
  const failed = await io.runner.run({ ...io.input, role: "review" });
  assert.equal(failed.outcome, "failed");
  assert.equal(failed.failure, undefined);
  const cli = await fixture(t, {
    stderr: 'Print mode: soft-denying tool confirmation "Bash" at step 50',
    result: false,
  });
  const denied = await cli.runner.run({ ...cli.input, role: "review" });
  assert.equal(denied.outcome, "blocked");
  assert.equal(denied.failure, "permission");
});

test("Linear failures retain only recognized tool names and HTTP status", async (t) => {
  for (const tool of ["PostComment", "get_issue", "get_issue_fake-secret"]) {
    const { input, runner } = await fixture(t, {
      result: { status: "ERROR" },
      events: [
        {
          event: "step_update",
          step_update: {
            step_type: "tool",
            state: "ERROR",
            tool_name: "mcp_official-linear_" + tool,
            tool_info: {
              parameters: { body: "fake-secret" },
              output: "HTTP 422 /private/fake-secret",
            },
          },
        },
      ],
    });
    const result = await runner.run({ ...input, role: "review" });
    assert.equal(result.outcome, "failed");
    assert.deepEqual(
      result.linearFailure,
      tool.includes("secret") ? { status: 422 } : { tool, status: 422 },
    );
    assert.doesNotMatch(JSON.stringify(result), /fake-secret|private/);
  }
});
