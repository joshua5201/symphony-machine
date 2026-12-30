import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import type { RunResult } from "../src/codex.js";
import {
  nodePollPath,
  nodePollResponse,
  NodeTransport,
  NodeUnavailableError,
  type NodeCommand,
} from "../src/node-transport.js";
import { NodeWorker } from "../src/node-worker.js";
import { SharedAuthError } from "../src/recovery.js";

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "symphony-node-")));
  const path = join(root, "state.sqlite");
  const repository = join(root, "worker checkout");
  mkdirSync(repository);
  const workerOptions = {
    nodeId: "worker",
    token: "worker-test-key",
    dataDir: join(root, "journal"),
    repositories: { repo: { path: repository } },
    workflow: join(root, "worker workflow.md"),
    resumeCommand: "/worker/bin/codex",
  };
  const transports: NodeTransport[] = [];
  const createTransport = (port = 0) => {
    const transport = new NodeTransport({
      path,
      port,
      nodes: [
        { id: "worker", token: workerOptions.token, repositories: ["repo"] },
      ],
    });
    transports.push(transport);
    return transport;
  };
  const master = createTransport();
  t.after(async () => {
    await Promise.all(transports.map((transport) => transport.close()));
    rmSync(root, { recursive: true, force: true });
  });
  const command = {
    kind: "run",
    repoId: "repo",
    github: "example/repo",
    branch: "master",
    input: {
      prompt: 'Read "/master/WORKFLOW.md" and "/master/repo/AGENTS.md".',
    },
    paths: { repository: "/master/repo", workflow: "/master/WORKFLOW.md" },
  } satisfies NodeCommand;
  return { root, master, workerOptions, command, repository, createTransport };
}

test("authenticated worker delivers a turn completed while the master was unavailable exactly once", async (t) => {
  const { root, master, workerOptions, command, repository, createTransport } =
    fixture(t);
  const { port } = await master.start();
  const masterUrl = `http://127.0.0.1:${port}`;
  let runs = 0;
  let finish!: (result: RunResult) => void;
  const turn = new Promise<RunResult>((resolve) => {
    finish = resolve;
  });
  const codex: ConstructorParameters<typeof NodeWorker>[0]["codex"] = {
    failure: undefined,
    run(input) {
      runs++;
      assert.equal(input.cwd, repository);
      assert.equal(
        input.prompt,
        `Read ${JSON.stringify(workerOptions.workflow)} and ${JSON.stringify(join(repository, "AGENTS.md"))}.`,
      );
      input.onThread?.("thread-1");
      return turn;
    },
  };
  const options = { ...workerOptions, codex, masterUrl };
  const unauthorized = new NodeWorker({
    ...options,
    token: "wrong-key",
    dataDir: join(root, "other-journal"),
  });
  await assert.rejects(unauthorized.pollOnce(), /HTTP 401/);
  assert.equal(master.status("worker").online, false);

  const worker = new NodeWorker(options);
  await worker.pollOnce();
  assert.equal(master.status("worker").online, true);
  await assert.rejects(
    master.dispatch("worker", "other", { ...command, repoId: "unassigned" }),
    /not configured/,
  );
  const detached = assert.rejects(
    master.dispatch("worker", "turn-1", command),
    NodeUnavailableError,
  );
  await worker.pollOnce();
  assert.equal(runs, 1);
  await worker.pollOnce();
  await master.close();
  await detached;

  const expected = {
    threadId: "thread-1",
    outcome: "completed",
    text: "finished while disconnected",
  } as const;
  finish(expected);
  await settle();
  const restarted = createTransport(port);
  await restarted.start();
  await new NodeWorker(options).pollOnce();
  const threads: string[][] = [];
  const result = await restarted.dispatch("worker", "turn-1", command, {
    existingOnly: true,
    onThread: (id, cwd, resumeCommand) =>
      threads.push([id, cwd, resumeCommand!]),
  });
  assert.deepEqual(result, expected);
  assert.deepEqual(threads, [
    ["thread-1", repository, workerOptions.resumeCommand],
  ]);
  assert.equal(runs, 1);
  restarted.acknowledge("worker", "turn-1");
  await assert.rejects(
    restarted.dispatch("worker", "turn-1", command),
    /already used/,
  );
});

test("Antigravity worker resumes the assigned conversation in its ticket worktree and recovers the result once", async (t) => {
  const { master, workerOptions, command, repository, createTransport } =
    fixture(t);
  const { port } = await master.start();
  const masterUrl = `http://127.0.0.1:${port}`;
  const masterWorkspace = "/master/ticket worktree";
  const workspace = join(repository, ".symphony/worktrees/eng-1");
  mkdirSync(workspace, { recursive: true });
  const conversation = "agy-conversation-1";
  const assignment = {
    ...command,
    issueIdentifier: "ENG-1",
    input: {
      ...command.input,
      provider: "antigravity",
      role: "execution",
      jobId: "stable-job-id",
      threadId: conversation,
      model: "gemini-4-neon",
      reasoning: "high",
      outputFormat: "json",
      implementation: { model: "gemini-4-carbon", reasoning: "medium" },
      prompt: `${command.input.prompt} Work in ${JSON.stringify(masterWorkspace)}.`,
      developerInstructions: `Review ${JSON.stringify(command.paths.workflow)}.`,
    },
    paths: { ...command.paths, workspace: masterWorkspace },
  } satisfies NodeCommand;
  let runs = 0;
  let finish!: (result: RunResult) => void;
  const turn = new Promise<RunResult>((resolve) => {
    finish = resolve;
  });
  const options = {
    ...workerOptions,
    masterUrl,
    antigravityCommand: "/worker tools/bin/agy",
    codex: {
      failure: undefined,
      async run(): Promise<RunResult> {
        assert.fail("Antigravity assignment reached Codex");
      },
    },
    antigravity: {
      run(input) {
        runs++;
        assert.equal(input.cwd, workspace);
        assert.equal(input.writableRoots, undefined);
        assert.equal(input.threadId, conversation);
        assert.equal(input.jobId, "stable-job-id");
        assert.equal(input.workflowPath, workerOptions.workflow);
        assert.equal(input.role, "execution");
        assert.equal(input.model, assignment.input.model);
        assert.equal(input.reasoning, assignment.input.reasoning);
        assert.deepEqual(input.implementation, assignment.input.implementation);
        assert.equal(
          input.prompt,
          `Read ${JSON.stringify(workerOptions.workflow)} and ${JSON.stringify(join(repository, "AGENTS.md"))}. Work in ${JSON.stringify(workspace)}.`,
        );
        assert.equal(
          input.developerInstructions,
          `Review ${JSON.stringify(workerOptions.workflow)}.`,
        );
        input.onThread?.(conversation);
        return turn;
      },
    },
  } satisfies ConstructorParameters<typeof NodeWorker>[0];
  const worker = new NodeWorker(options);
  await worker.pollOnce();
  const detached = assert.rejects(
    master.dispatch("worker", "agy-turn-1", assignment),
    NodeUnavailableError,
  );
  await worker.pollOnce();
  await worker.pollOnce();
  await master.close();
  await detached;

  const expected = {
    threadId: conversation,
    outcome: "completed",
    result: { decision: "review", summary: "Ready for review", prNumber: 42 },
  } satisfies RunResult;
  finish(expected);
  await settle();
  const restarted = createTransport(port);
  await restarted.start();
  const recoveredWorker = new NodeWorker(options);
  await recoveredWorker.pollOnce();
  const threads: unknown[] = [];
  const result = await restarted.dispatch("worker", "agy-turn-1", assignment, {
    existingOnly: true,
    onThread: (...thread) => threads.push(thread),
  });
  assert.deepEqual(result, expected);
  assert.deepEqual(threads, [
    [conversation, workspace, options.antigravityCommand],
  ]);
  assert.equal(runs, 1);
  restarted.acknowledge("worker", "agy-turn-1");
  await assert.rejects(
    restarted.dispatch("worker", "agy-turn-1", assignment),
    /already used/,
  );
});

test("a legacy worker cannot receive new or previously queued Antigravity commands", async (t) => {
  const { master, command, workerOptions } = fixture(t);
  const { port } = await master.start();
  const installationId = randomUUID();
  const assignment = {
    ...command,
    input: { ...command.input, provider: "antigravity" },
  } satisfies NodeCommand;
  const poll = async (antigravity?: true) => {
    const response = await fetch(`http://127.0.0.1:${port}${nodePollPath}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${workerOptions.token}`,
        "x-symphony-node": workerOptions.nodeId,
        "content-type": "application/json",
      },
      body: JSON.stringify({ installationId, antigravity, reports: [] }),
    });
    assert.equal(response.status, 200);
    return nodePollResponse.parse(await response.json());
  };
  await poll();
  await assert.rejects(
    master.dispatch("worker", "not-queued", assignment),
    (error) =>
      error instanceof NodeUnavailableError &&
      /does not support Antigravity/.test(error.message),
  );
  assert.equal(master.hasCommand("worker", "not-queued"), false);

  await poll(true);
  const detached = assert.rejects(
    master.dispatch("worker", "queued", assignment),
    /does not support Antigravity/,
  );
  assert.deepEqual((await poll()).commands, []);
  await detached;
  assert.equal(master.hasCommand("worker", "queued"), true);
  assert.deepEqual((await poll(true)).commands, [
    { id: "queued", command: assignment },
  ]);
});

test("Antigravity authentication failure from the worker retains its service", async (t) => {
  const { master, workerOptions, command } = fixture(t);
  const { port } = await master.start();
  const worker = new NodeWorker({
    ...workerOptions,
    masterUrl: `http://127.0.0.1:${port}`,
    codex: {
      failure: undefined,
      async run() {
        assert.fail("Antigravity assignment reached Codex");
      },
    },
    antigravity: {
      async run() {
        throw new SharedAuthError("Antigravity");
      },
    },
  });
  await worker.pollOnce();
  const pending = assert.rejects(
    master.dispatch("worker", "agy-auth", {
      ...command,
      input: { ...command.input, provider: "antigravity" },
    }),
    (error) =>
      error instanceof SharedAuthError && error.service === "Antigravity",
  );
  await worker.pollOnce();
  await worker.pollOnce();
  await pending;
});

test("master can cancel an already running turn by command ID", async (t) => {
  const { master, workerOptions, command } = fixture(t);
  const { port } = await master.start();
  const worker = new NodeWorker({
    ...workerOptions,
    masterUrl: `http://127.0.0.1:${port}`,
    codex: {
      failure: undefined,
      async run(input) {
        input.onThread?.("thread-2");
        await new Promise<void>((resolve) =>
          input.signal!.addEventListener("abort", () => resolve(), {
            once: true,
          }),
        );
        return { threadId: "thread-2", outcome: "interrupted" };
      },
    },
  });
  await worker.pollOnce();
  const result = master.dispatch("worker", "turn-2", command);
  await worker.pollOnce();
  await worker.pollOnce();
  master.cancel("worker", "turn-2");
  await worker.pollOnce();
  await worker.pollOnce();
  assert.deepEqual(await result, {
    threadId: "thread-2",
    outcome: "interrupted",
  });
});

test("worker reads the ticket worktree HEAD and detects uncommitted files", async (t) => {
  const { master, workerOptions, repository } = fixture(t);
  const tree = join(repository, ".symphony/worktrees/eng-1");
  mkdirSync(tree, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", tree, ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "--allow-empty",
    "-qm",
    "initial",
  );
  const head = git("rev-parse", "HEAD");
  const { port } = await master.start();
  const worker = new NodeWorker({
    ...workerOptions,
    masterUrl: `http://127.0.0.1:${port}`,
    codex: {
      failure: undefined,
      run: async () => {
        throw Error("unexpected agent");
      },
    },
  });
  await worker.pollOnce();
  for (const clean of [true, false]) {
    if (!clean) writeFileSync(join(tree, "untracked.txt"), "pending");
    const check = master.dispatch("worker", `status-${clean}`, {
      kind: "worktree-status",
      repoId: "repo",
      github: "example/repo",
      branch: "master",
      issueIdentifier: "ENG-1",
    });
    await worker.pollOnce();
    const timer = setInterval(() => {
      void worker.pollOnce().catch(() => {});
    }, 10);
    try {
      assert.deepEqual(await check, { head, clean });
    } finally {
      clearInterval(timer);
    }
  }
});

test("remote review carries the existing post guard and reports tool permission denials", async (t) => {
  const { master, workerOptions, command } = fixture(t);
  const { port } = await master.start();
  const worker = new NodeWorker({
    ...workerOptions,
    masterUrl: `http://127.0.0.1:${port}`,
    codex: {
      failure: undefined,
      async run() {
        assert.fail("unexpected Codex run");
      },
    },
    antigravity: {
      async run(input) {
        assert.equal(input.reviewPosted, true);
        return {
          threadId: "existing",
          outcome: "blocked",
          failure: "permission",
          linearFailure: { tool: "RetrieveEntities", status: 403 },
        };
      },
    },
  });
  await worker.pollOnce();
  const result = master.dispatch("worker", "review-retry", {
    ...command,
    input: {
      ...command.input,
      provider: "antigravity",
      role: "review",
      threadId: "existing",
      reviewPosted: true,
    },
  });
  await worker.pollOnce();
  await worker.pollOnce();
  assert.deepEqual(await result, {
    threadId: "existing",
    outcome: "blocked",
    failure: "permission",
    linearFailure: { tool: "RetrieveEntities", status: 403 },
  });
});
