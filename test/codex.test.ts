import assert from "node:assert/strict";
import { test } from "node:test";
import { CodexRunner, codexHumanInputError } from "../src/codex.js";

// A real child with the documented newline-delimited app-server protocol. It
// exercises process I/O and cancellation without inference or credential access.
const server = String.raw`
  const readline = require('node:readline');
  const config = JSON.parse(process.argv[1]);
  let next = 1;
  let experimentalApi = false;
  let approvalTurn;
  let earlyApprovalStart;
  const turns = new Map();
  const send = value => process.stdout.write(JSON.stringify(value) + '\n');
  const result = (message, value) => send({ id: message.id, result: value });
  const event = (method, params) => send({ method, params });
  const turnResponse = (message, turnId) => result(message, { turn: { id: turnId, status: 'inProgress', items: [] } });
  const value = (summary) => JSON.stringify({ decision: 'review', summary, handoff: null, prNumber: 7, issueIds: ['M-1'] });
  const done = (threadId, turnId, status = 'completed', text = value(threadId)) => {
    if (config.failedItems) {
      for (const type of ['commandExecution', 'fileChange', 'mcpToolCall']) {
        event('item/completed', { threadId, turnId, item: { id: type, type, status: 'failed' } });
      }
      event('error', { threadId, turnId, willRetry: true, error: { message: 'Upstream did not respond', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 503 } } } });
      event('error', { threadId, turnId, willRetry: false, error: { message: 'HTTP 401', codexErrorInfo: 'unauthorized' } });
    }
    event('item/completed', { threadId, turnId, item: { id: 'commentary', type: 'agentMessage', text: 'Working...', phase: 'commentary' } });
    event('item/agentMessage/delta', { threadId, turnId, itemId: 'final', delta: text.slice(0, 12) });
    event('item/agentMessage/delta', { threadId, turnId, itemId: 'final', delta: text.slice(12) });
    event('item/completed', { threadId, turnId, item: { id: 'final', type: 'agentMessage', text, phase: 'final_answer' } });
    event('turn/completed', { threadId, turn: { id: turnId, status, items: [], error: status === 'failed' ? config.turnError || { message: 'Inference failed' } : null } });
  };
  readline.createInterface({ input: process.stdin }).on('line', line => {
    const message = JSON.parse(line);
    event('mock/request', message);
    if (message.method === 'initialize') {
      experimentalApi = message.params.capabilities?.experimentalApi === true;
      if (!config.noInitialize) result(message, { userAgent: 'mock' });
    } else if (message.params?.approvalPolicy?.granular && (!experimentalApi || message.method === config.rejectCapability)) {
      send({ id: message.id, error: { code: -32600, message: 'askForApproval.granular requires experimentalApi capability' } });
    } else if (message.method === 'account/read') {
      result(message, { account: { type: config.accountType || 'chatgpt' }, requiresOpenaiAuth: true });
    } else if (message.method === 'mcpServerStatus/list') {
      result(message, message.params.cursor ? { data: [{ name: 'linear', authStatus: 'oAuth', tools: { get_issue: {}, list_issues: {} } }], nextCursor: null } : { data: [{ name: 'other', authStatus: 'notLoggedIn', tools: {} }], nextCursor: 'page-2' });
    } else if (message.method === 'thread/start' || message.method === 'thread/resume') {
      result(message, { thread: { id: message.params.threadId || 'thread-' + next++ }, approvalsReviewer: config.reviewer || 'auto_review' });
    } else if (message.method === 'thread/name/set') {
      result(message, {});
    } else if (message.method === 'thread/unsubscribe') {
      if (config.unsubscribeError) send({ id: message.id, error: { code: -32603, message: 'Release failed' } });
      else result(message, { status: 'unsubscribed' });
    } else if (message.method === 'turn/start') {
      const threadId = message.params.threadId;
      const turnId = 'turn-' + threadId;
      turns.set(threadId, turnId);
      const requestApproval = config.approval && !message.params.input[0].text.includes('safe');
      if (requestApproval && config.approvalBeforeStart) {
        earlyApprovalStart = message;
      } else {
        // Events can arrive before the response to turn/start.
        event('turn/started', { threadId, turn: { id: turnId, status: 'inProgress' } });
        turnResponse(message, turnId);
      }
      if (config.elicit) {
        if (turns.size === 2) send({id: 'elicit', method:'mcpServer/elicitation/request',
          params: config.elicit === 'scoped' ? {threadId,turnId} : {}});
      } else if (config.crash) process.exit(3);
      else if (requestApproval) {
        approvalTurn = [threadId, turnId];
        const params = config.unscoped ? {} : { threadId, turnId, itemId: 'exec' };
        send({ id: 'approval-1', method: config.approval, params: { ...params, reason: 'private diagnostic', ...config.approvalParams } });
      } else if (!config.wait) {
        if (config.earlyCompletion) done(threadId, turnId);
        else setTimeout(() => done(threadId, turnId, config.status || 'completed', config.text ?? (config.invalid ? '{"decision":"oops"}' : value(threadId))), threadId === 'thread-1' ? 15 : 1);
      }
    } else if (message.id === 'approval-1') {
      if (earlyApprovalStart) turnResponse(earlyApprovalStart, approvalTurn[1]);
      if (!config.waitAfterApproval) done(...approvalTurn, config.approvalOutcome);
    } else if (message.id === 'elicit') {
      for (const [id, turn] of turns) {
        if (config.failedItem && id === 'thread-2') {
          event('item/completed', {threadId:id,turnId:turn,item:{id:'tool',type:'mcpToolCall',status:'failed'}});
          done(id,turn,'completed','SYMPHONY_BLOCKED_MCP UpdateIssue');
        } else done(id, turn, config.failAfterCancel && id === 'thread-2' ? 'failed' : 'completed');
      }
    } else if (message.method === 'turn/interrupt') {
      result(message, {});
      setTimeout(() => event('turn/completed', { threadId: message.params.threadId, turn: { id: message.params.turnId, status: 'interrupted', items: [] } }), config.delayInterrupt || 0);
    }
  });
`;

function setup(config: Record<string, unknown> = {}, requestTimeoutMs = 2_000) {
  const events: Record<string, unknown>[] = [];
  const runner = new CodexRunner({
    command: process.execPath,
    args: ["-e", server, JSON.stringify(config)],
    requestTimeoutMs,
    onEvent: (event) => {
      events.push(event as Record<string, unknown>);
    },
  });
  const requests = () =>
    events
      .filter((event) => event.method === "mock/request")
      .map((event) => event.params as Record<string, unknown>);
  return { runner, events, requests };
}

test("preserves Unicode line and paragraph separators in app-server messages", async (t) => {
  const text = "Swift: before\u2028between\u2029after";
  const { runner } = setup({ text });
  t.after(() => runner.close());
  const result = await runner.run({
    cwd: "/tmp",
    prompt: "test",
    outputFormat: "text",
  });
  assert.equal(result.outcome, "completed", result.error);
  assert.equal(result.text, text);
});

test("initializes managed ChatGPT auth, streams separate concurrent threads, and resumes a thread", async (t) => {
  const { runner, events, requests } = setup();
  t.after(() => runner.close());
  const ids: string[] = [];
  const [a, b] = await Promise.all([
    runner.run({
      cwd: "/tmp/a",
      prompt: "first",
      title: "M-1 Lead",
      model: "my-model",
      reasoning: "xhigh",
      config: {
        "agents.enabled": true,
        "agents.default_subagent_model": "implementation-model",
        "agents.default_subagent_reasoning_effort": "high",
      },
      developerInstructions: "Use Linear",
      writableRoots: ["/tmp/repo/.git"],
      onThread: (id) => ids.push(id),
    }),
    runner.run({ cwd: "/tmp/b", prompt: "second" }),
  ]);
  assert.equal(a.outcome, "completed");
  assert.equal(b.outcome, "completed");
  assert.notEqual(a.threadId, b.threadId);
  assert.equal(a.result?.summary, a.threadId);
  assert.equal(b.result?.summary, b.threadId);
  assert.deepEqual(a.result, {
    decision: "review",
    summary: a.threadId,
    prNumber: 7,
    issueIds: ["M-1"],
  });
  assert.equal(ids[0], a.threadId);
  assert.ok(events.some((event) => event.method === "item/agentMessage/delta"));
  assert.deepEqual(
    requests()
      .filter((call) => call.method === "thread/unsubscribe")
      .map((call) => (call.params as Record<string, unknown>).threadId)
      .sort(),
    [a.threadId, b.threadId].sort(),
  );
  const calls = requests();
  assert.deepEqual(
    calls.slice(0, 3).map((call) => call.method),
    ["initialize", "initialized", "account/read"],
  );
  assert.equal(calls.filter((call) => call.method === "initialize").length, 1);
  const start = calls.find(
    (call) =>
      call.method === "turn/start" &&
      (call.params as Record<string, unknown>).threadId === a.threadId,
  )!;
  const params = start.params as Record<string, unknown>;
  assert.equal(params.model, "my-model");
  assert.equal(params.effort, "xhigh");

  assert.equal(params.approvalsReviewer, "auto_review");
  assert.deepEqual(params.sandboxPolicy, {
    type: "workspaceWrite",
    writableRoots: ["/tmp/a", "/tmp/repo/.git"],
    networkAccess: true,
    excludeTmpdirEnvVar: false,
    excludeSlashTmp: false,
  });
  assert.ok(params.outputSchema);
  const thread = calls.find((call) => call.method === "thread/start")!
    .params as Record<string, unknown>;
  assert.equal(thread.developerInstructions, "Use Linear");
  assert.deepEqual(thread.config, {
    "agents.enabled": true,
    "agents.default_subagent_model": "implementation-model",
    "agents.default_subagent_reasoning_effort": "high",
  });
  const resumed = await runner.run({
    threadId: a.threadId,
    title: "Should preserve user title",
    cwd: "/tmp/a",
    prompt: "continue",
    config: { "agents.enabled": false },
  });
  assert.equal(resumed.outcome, "completed");
  for (const call of requests().filter((call) =>
    ["thread/start", "thread/resume", "turn/start"].includes(
      String(call.method),
    ),
  )) {
    const policy = (call.params as Record<string, unknown>).approvalPolicy;
    assert.deepEqual(
      policy,
      {
        granular: {
          sandbox_approval: true,
          rules: true,
          skill_approval: true,
          request_permissions: true,
          mcp_elicitations: false,
        },
      },
      String(call.method),
    );
  }
  assert.equal(resumed.threadId, a.threadId);
  assert.equal(
    requests().filter(
      (call) =>
        call.method === "thread/unsubscribe" &&
        (call.params as Record<string, unknown>).threadId === a.threadId,
    ).length,
    2,
  );
  assert.deepEqual(
    (
      requests().find((call) => call.method === "thread/resume")!
        .params as Record<string, unknown>
    ).config,
    { "agents.enabled": false },
  );
  assert.ok(
    requests().some(
      (call) =>
        call.method === "thread/resume" &&
        (call.params as Record<string, unknown>).excludeTurns === true,
    ),
  );
  assert.deepEqual(
    requests()
      .filter((call) => call.method === "thread/name/set")
      .map((call) => call.params),
    [{ threadId: a.threadId, name: "M-1 Lead" }],
  );
});

test("handles events already queued when turn/start resolves", async (t) => {
  const { runner } = setup({ earlyCompletion: true });
  t.after(() => runner.close());
  assert.equal(
    (await runner.run({ cwd: "/tmp", prompt: "work" })).outcome,
    "completed",
  );
});

test("accepts prose for text runs while keeping default structured output validation", async (t) => {
  const text =
    "Implemented and verified the change. The workpad and PR contain the delivery evidence.";
  const { runner, requests } = setup({ text });
  t.after(() => runner.close());
  const prompt = "$symphony-execute Complete the approved issue.";
  const skill = {
    name: "symphony-execute",
    path: "/tmp/skills/symphony-execute/SKILL.md",
  };
  const [lead, structured] = await Promise.all([
    runner.run({
      cwd: "/tmp",
      prompt,
      outputFormat: "text",
      skills: [skill],
    }),
    runner.run({ cwd: "/tmp", prompt: "review" }),
  ]);
  assert.deepEqual(lead, {
    threadId: lead.threadId,
    outcome: "completed",
    text,
  });
  assert.equal(structured.outcome, "failed");
  const turns = requests().filter((call) => call.method === "turn/start");
  const params = (threadId: string) =>
    turns.find(
      (call) => (call.params as Record<string, unknown>).threadId === threadId,
    )!.params as Record<string, unknown>;
  assert.equal("outputSchema" in params(lead.threadId), false);
  assert.deepEqual(params(lead.threadId).input, [
    { type: "text", text: prompt },
    { type: "skill", ...skill },
  ]);
  assert.ok(params(structured.threadId).outputSchema);
});

test(
  "declines unattended tool approvals and lets the agent recover",
  { timeout: 10_000 },
  async (t) => {
    for (const [approval, result] of [
      ["item/commandExecution/requestApproval", { decision: "decline" }],
      ["item/fileChange/requestApproval", { decision: "decline" }],
      ["item/permissions/requestApproval", { permissions: {}, scope: "turn" }],
      ["item/tool/requestUserInput", { answers: {} }],
    ] as const) {
      const { runner, requests } = setup({
        approval,
        approvalParams: {
          isBlocking: true,
          questions: [{ id: "mcp_tool_call_approval_exec" }],
        },
      });
      t.after(() => runner.close());
      const [recovered, safe] = await Promise.all([
        runner.run({ cwd: "/tmp", prompt: "change" }),
        runner.run({ cwd: "/tmp", prompt: "safe" }),
      ]);
      assert.equal(recovered.outcome, "completed");
      assert.equal(recovered.result?.decision, "review");
      assert.equal(recovered.error, undefined);
      assert.equal(safe.outcome, "completed");
      assert.deepEqual(
        requests().find((call) => call.id === "approval-1")?.result,
        result,
      );
      assert.ok(!requests().some((call) => call.method === "turn/interrupt"));
    }
  },
);

test(
  "interrupts only the active turn with a genuine blocking question",
  { timeout: 10_000 },
  async (t) => {
    const { runner, requests } = setup({
      approval: "item/tool/requestUserInput",
      approvalBeforeStart: true,
      approvalParams: {
        isBlocking: true,
        questions: [{ id: "scope", question: "private question" }],
      },
      waitAfterApproval: true,
    });
    t.after(() => runner.close());
    const [blocked, safe] = await Promise.all([
      runner.run({ cwd: "/tmp", prompt: "change" }),
      runner.run({ cwd: "/tmp", prompt: "safe" }),
    ]);
    assert.equal(blocked.outcome, "blocked");
    assert.equal(blocked.error, codexHumanInputError);
    assert.doesNotMatch(blocked.error!, /private/);
    assert.equal(safe.outcome, "completed");
    assert.deepEqual(
      requests().find((call) => call.id === "approval-1")?.result,
      { answers: {} },
    );
    assert.deepEqual(
      requests()
        .filter((call) => call.method === "turn/interrupt")
        .map((call) => call.params),
      [{ threadId: blocked.threadId, turnId: `turn-${blocked.threadId}` }],
    );
  },
);

test(
  "unsupported unscoped callbacks do not interrupt active turns",
  { timeout: 10_000 },
  async (t) => {
    const { runner, requests } = setup({
      approval: "item/tool/call",
      unscoped: true,
    });
    t.after(() => runner.close());
    const results = await Promise.all([
      runner.run({ cwd: "/tmp", prompt: "change" }),
      runner.run({ cwd: "/tmp", prompt: "safe" }),
    ]);
    assert.ok(results.every((result) => result.outcome === "completed"));
    assert.deepEqual(
      requests().find((call) => call.id === "approval-1")?.error,
      {
        code: -32601,
        message: "Unattended client cannot answer this request",
      },
    );
    assert.ok(!requests().some((call) => call.method === "turn/interrupt"));
  },
);

test(
  "uses the terminal outcome after failed items, authentication notifications, and a declined tool call",
  { timeout: 10_000 },
  async (t) => {
    const complete = setup({ failedItems: true });
    const failed = setup({
      approval: "item/commandExecution/requestApproval",
      approvalOutcome: "failed",
      turnError: {
        message: "Service overloaded",
        codexErrorInfo: "serverOverloaded",
      },
    });
    t.after(() =>
      Promise.all([complete.runner.close(), failed.runner.close()]),
    );
    const [recovered, terminal] = await Promise.all(
      [complete, failed].map(({ runner }) =>
        runner.run({ cwd: "/tmp", prompt: "change" }),
      ),
    );
    assert.equal(recovered.outcome, "completed");
    assert.equal(recovered.failure, undefined);
    assert.equal(terminal.outcome, "failed");
    assert.equal(terminal.failure, "transient");
    assert.ok(
      !failed.requests().some((call) => call.method === "turn/interrupt"),
    );
  },
);

test("AbortSignal and shutdown interrupt active turns", async (t) => {
  const { runner, requests, events } = setup({
    wait: true,
    delayInterrupt: 15,
  });
  t.after(() => runner.close());
  const abort = new AbortController();
  const first = runner.run({
    cwd: "/tmp",
    prompt: "wait",
    signal: abort.signal,
  });
  // Wait for observable turn readiness, not a wall-clock guess.
  await until(() => requests().some((call) => call.method === "turn/start"));
  abort.abort();
  assert.equal((await first).outcome, "interrupted");
  assert.ok(events.some((event) => event.method === "turn/completed"));
  assert.equal(requests().at(-1)?.method, "thread/unsubscribe");
  const second = runner.run({ cwd: "/tmp", prompt: "wait again" });
  await until(
    () =>
      requests().filter((call) => call.method === "turn/start").length === 2,
  );
  await runner.close();
  assert.equal((await second).outcome, "interrupted");
  assert.equal(
    requests().filter((call) => call.method === "turn/interrupt").length,
    2,
  );
});

test("rejects malformed structured output and preserves a failed turn status", async (t) => {
  const invalid = setup({ invalid: true });
  const failed = setup({ status: "failed" });
  t.after(() => Promise.all([invalid.runner.close(), failed.runner.close()]));
  const [badResult, badTurn] = await Promise.all([
    invalid.runner.run({ cwd: "/tmp", prompt: "work" }),
    failed.runner.run({ cwd: "/tmp", prompt: "work" }),
  ]);
  assert.equal(badResult.outcome, "failed");
  assert.match(badResult.error!, /invalid structured result/);
  assert.equal(badTurn.outcome, "failed");
  assert.equal(badTurn.error, "Inference failed");
  for (const mock of [invalid, failed])
    assert.equal(mock.requests().at(-1)?.method, "thread/unsubscribe");
});

test("releases a thread when cancelled before a turn starts", async (t) => {
  const { runner, requests } = setup();
  t.after(() => runner.close());
  const abort = new AbortController();
  const result = await runner.run({
    cwd: "/tmp",
    prompt: "work",
    signal: abort.signal,
    onThread: () => abort.abort(),
  });
  assert.equal(result.outcome, "interrupted");
  assert.equal(requests().at(-1)?.method, "thread/unsubscribe");
  assert.ok(!requests().some((call) => call.method === "turn/start"));
});

test("a rejected duplicate run does not release the active thread", async (t) => {
  const { runner, requests } = setup({ wait: true });
  t.after(() => runner.close());
  const abort = new AbortController();
  const first = runner.run({
    cwd: "/tmp",
    prompt: "work",
    signal: abort.signal,
  });
  await until(() => requests().some((call) => call.method === "turn/start"));
  const duplicate = await runner.run({
    threadId: "thread-1",
    cwd: "/tmp",
    prompt: "duplicate",
  });
  assert.equal(duplicate.outcome, "failed");
  assert.match(duplicate.error!, /already active/);
  assert.ok(!requests().some((call) => call.method === "thread/unsubscribe"));
  abort.abort();
  assert.equal((await first).outcome, "interrupted");
  assert.equal(requests().at(-1)?.method, "thread/unsubscribe");
});

test("release failure preserves the completed result and stops further dispatch", async (t) => {
  const { runner } = setup({ unsubscribeError: true });
  t.after(() => runner.close());
  assert.equal(
    (await runner.run({ cwd: "/tmp", prompt: "work" })).outcome,
    "completed",
  );
  assert.match(
    runner.failure!,
    /Could not release Codex thread.*Release failed/,
  );
  assert.equal(
    (await runner.run({ cwd: "/tmp", prompt: "more" })).outcome,
    "failed",
  );
});

test("RPC requests time out and process exit fails active work", async (t) => {
  const timeout = setup({ noInitialize: true }, 100);
  const crashed = setup({ crash: true });
  t.after(() => Promise.all([timeout.runner.close(), crashed.runner.close()]));
  const [noReply, exited] = await Promise.all([
    timeout.runner.run({ cwd: "/tmp", prompt: "work" }),
    crashed.runner.run({ cwd: "/tmp", prompt: "work" }),
  ]);
  assert.equal(noReply.outcome, "failed");
  assert.match(noReply.error!, /initialize timed out/);
  assert.equal(exited.outcome, "failed");
  assert.match(exited.error!, /exited \(3\)/);
  assert.equal(crashed.runner.failure, exited.error);
});

test("requires existing ChatGPT sign-in without initiating login", async (t) => {
  const { runner, requests } = setup({ accountType: "apiKey" });
  t.after(() => runner.close());
  const result = await runner.run({ cwd: "/tmp", prompt: "work" });
  assert.equal(result.outcome, "failed");
  assert.match(result.error!, /ChatGPT sign-in is required/);
  assert.ok(!requests().some((call) => call.method === "turn/start"));
});

test("recognizes revoked OAuth credentials and reloads the connection without replacing the thread", async (t) => {
  const { runner, requests } = setup({
    status: "failed",
    turnError: {
      message:
        "Your access token could not be refreshed because your refresh token was revoked. Please sign out and sign in again.",
      codexErrorInfo: "other",
    },
  });
  t.after(() => runner.close());
  const failed = await runner.run({ cwd: "/tmp", prompt: "work" });
  assert.equal(failed.failure, "auth");
  await runner.reloadAuthentication();
  const retried = await runner.run({
    cwd: "/tmp",
    prompt: "retry",
    threadId: failed.threadId,
  });
  assert.equal(retried.threadId, failed.threadId);
  assert.equal(
    requests().filter((call) => call.method === "initialize").length,
    2,
  );
  assert.equal(
    requests().filter((call) => call.method === "thread/start").length,
    1,
  );
  assert.equal(
    requests().filter((call) => call.method === "thread/resume").length,
    1,
  );
});

test("returns paginated MCP connection metadata without credentials or tool schemas", async (t) => {
  const { runner, requests } = setup();
  t.after(() => runner.close());
  assert.deepEqual(await runner.mcpStatus(), [
    { name: "other", authStatus: "notLoggedIn", toolCount: 0 },
    { name: "linear", authStatus: "oAuth", toolCount: 2 },
  ]);
  assert.equal(
    requests().filter((call) => call.method === "mcpServerStatus/list").length,
    2,
  );
});

test("fails explicitly when automatic approval review is unavailable", async (t) => {
  const { runner, requests } = setup({ reviewer: "user" });
  t.after(() => runner.close());
  const result = await runner.run({ cwd: "/tmp", prompt: "work" });
  assert.equal(result.outcome, "failed");
  assert.match(result.error!, /automatic approval review is unavailable/);
  assert.ok(!requests().some((call) => call.method === "turn/start"));
  assert.equal(requests().at(-1)?.method, "thread/unsubscribe");
});

async function until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Mock turn did not start");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test(
  "MCP cancellation leaves both turns live and respects subsequent failures",
  { timeout: 10000 },
  async (t) => {
    for (const elicit of ["scoped", "unscoped"]) {
      const { runner, requests } = setup({
        elicit,
        failAfterCancel: elicit === "scoped",
      });
      t.after(() => runner.close());
      const results = await Promise.all(
        ["one", "two"].map((prompt) => runner.run({ cwd: "/tmp", prompt })),
      );
      assert.deepEqual(
        requests()
          .filter((call) => call.id === "elicit")
          .map((call) => call.result),
        [{ action: "cancel", content: null, _meta: null }],
      );
      assert.ok(!requests().some((call) => call.method === "turn/interrupt"));
      assert.deepEqual(
        results.map((r) => r.outcome).sort(),
        elicit === "scoped"
          ? ["completed", "failed"]
          : ["completed", "completed"],
      );
    }
  },
);

test("reports the Codex operation rejected for missing capability", async (t) => {
  for (const rejectCapability of [
    "thread/start",
    "thread/resume",
    "turn/start",
  ]) {
    const { runner } = setup({ rejectCapability });
    t.after(() => runner.close());
    const response = await runner.run({
      cwd: "/tmp",
      prompt: "work",
      threadId: rejectCapability === "thread/resume" ? "saved" : undefined,
    });
    assert.equal(response.outcome, "failed");
    assert.equal(response.capabilityFailure, rejectCapability);
  }
});

test("a failed MCP item can still deliver the technical handoff on a completed turn", async (t) => {
  const { runner } = setup({ elicit: "scoped", failedItem: true });
  t.after(() => runner.close());
  const results = await Promise.all(
    ["first", "second"].map((prompt) =>
      runner.run({ cwd: "/tmp", prompt, outputFormat: "text" }),
    ),
  );
  assert.ok(results.every((r) => r.outcome === "completed"));
  assert.equal(
    results.find((r) => r.threadId === "thread-2")?.text,
    "SYMPHONY_BLOCKED_MCP UpdateIssue",
  );
});
