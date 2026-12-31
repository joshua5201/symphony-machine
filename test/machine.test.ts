import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { loadConfig } from "../src/config.js";
import {
  type CodexRunner,
  type RunInput,
  type RunResult,
} from "../src/codex.js";
import { type GitHub, type PrInfo, type PrReview } from "../src/github.js";
import { type LinearClient, type LinearIssue } from "../src/linear.js";
import { reviewDescription } from "../src/review-description.js";
import { Machine } from "../src/machine.js";
import {
  NodeUnavailableError,
  type NodeCommand,
  type NodeTransport,
} from "../src/node-transport.js";
import { SharedAuthError } from "../src/recovery.js";
import { Store, type Job } from "../src/store.js";
import { maintenanceDirections } from "../src/maintenance.js";

type ScopedIssue = LinearIssue & { team?: string; project?: string };

function issue(number: number, patch: Partial<ScopedIssue> = {}): ScopedIssue {
  return {
    id: `issue-${number}`,
    identifier: `ENG-${number}`,
    title: `Task ${number}`,
    description: "Implement the approved requirement.",
    state: "Todo",
    url: `https://linear.app/demo/issue/ENG-${number}`,
    labels: [],
    updatedAt: "2026-11-07T00:00:00Z",
    blockedBy: [],
    prUrls: [],
    ...patch,
  };
}

function pr(number: number, patch: Partial<PrInfo> = {}): PrInfo {
  return {
    number,
    url: `https://github.com/demo/repo/pull/${number}`,
    head: `head-${number}`,
    base: "master",
    branch: `symphony/eng-${number}`,
    state: "OPEN",
    draft: false,
    mergeable: "MERGEABLE",
    checks: "success",
    reviewDecision: "APPROVED",
    updatedAt: "2026-11-07T00:00:00Z",
    ...patch,
  };
}

function savedJob(
  value: LinearIssue,
  role: Job["role"],
  patch: Partial<Job> = {},
): Job {
  return {
    id: `${role}-${value.id}`,
    repo: "demo",
    issueId: value.id,
    identifier: value.identifier,
    role,
    status: "done",
    startedAt: "2026-11-07T00:00:00Z",
    updatedAt: "2026-11-07T00:00:00Z",
    ...patch,
  };
}

class FakeLinear {
  issues = new Map<string, ScopedIssue>();
  comments: { id: string; body: string }[] = [];
  updates: {
    id: string;
    patch: {
      state?: string;
      labels?: string[];
      addLabels?: string[];
      removeLabels?: string[];
    };
  }[] = [];

  async listIssues(filter: {
    team?: string;
    project?: string;
    state?: string;
  }): Promise<LinearIssue[]> {
    return [...this.issues.values()]
      .filter((value) => !filter.team || (value.team ?? "Demo") === filter.team)
      .filter(
        (value) =>
          !filter.project || (value.project ?? "Project") === filter.project,
      )
      .filter((value) => !filter.state || value.state === filter.state)
      .map((value) => structuredClone(value));
  }
  async projectId({ project }: { project?: string }) {
    return project;
  }
  async getIssue(
    id: string,
    onComment?: (body: string) => void,
  ): Promise<LinearIssue> {
    for (const c of this.comments) if (c.id === id) onComment?.(c.body);
    const value = this.issues.get(id);
    assert.ok(value, `Unknown issue ${id}`);
    return structuredClone(value);
  }
  async updateIssue(
    id: string,
    patch: {
      state?: string;
      labels?: string[];
      addLabels?: string[];
      removeLabels?: string[];
    },
  ): Promise<void> {
    this.updates.push({ id, patch: structuredClone(patch) });
    const value = this.issues.get(id);
    assert.ok(value);
    if (patch.state) value.state = patch.state;
    if (patch.labels) value.labels = patch.labels;
    if (patch.addLabels)
      value.labels = [...new Set([...value.labels, ...patch.addLabels])];
    if (patch.removeLabels)
      value.labels = value.labels.filter(
        (label) => !patch.removeLabels!.includes(label),
      );
    value.updatedAt = new Date(
      Date.parse(value.updatedAt) + 1000,
    ).toISOString();
  }
  async comment(id: string, body: string): Promise<void> {
    this.comments.push({ id, body });
  }
}

class FakeCodex {
  async reloadAuthentication() {}
  constructor(private readonly onRun: (input: RunInput) => void = () => {}) {}
  runs: {
    input: RunInput;
    finish: (result: Omit<RunResult, "threadId">) => void;
  }[] = [];
  async run(input: RunInput): Promise<RunResult> {
    const threadId = input.threadId ?? `thread-${this.runs.length + 1}`;
    input.onThread?.(threadId);
    this.onRun(input);
    return new Promise((resolve) => {
      let finished = false;
      const finish = (result: Omit<RunResult, "threadId">) => {
        if (finished) return;
        finished = true;
        resolve({ threadId, ...result });
      };
      this.runs.push({ input, finish });
      input.signal?.addEventListener(
        "abort",
        () => finish({ outcome: "interrupted" }),
        { once: true },
      );
      if (input.signal?.aborted) finish({ outcome: "interrupted" });
    });
  }
}

class FakeGitHub {
  async workflowOverride(_head: string): Promise<string | undefined> {
    return undefined;
  }
  status = { head: "head-1", clean: true };
  async worktreeStatus() {
    return this.status;
  }
  target = "master-sha";
  async targetCommit() {
    return this.target;
  }
  prs = new Map<number, PrInfo>();
  reviews: PrReview[] = [];
  reviewFingerprints = new Map<number, string>();
  prepares: string[] = [];
  cleanups: number[] = [];
  merges: number[] = [];
  root: string;
  constructor(root: string) {
    this.root = root;
  }
  async prepare(identifier: string) {
    this.prepares.push(identifier);
    const slug = identifier.toLowerCase();
    return {
      path: join(this.root, slug),
      branch: `symphony/${slug}`,
      baseline: "base-sha",
    };
  }
  async pr(number: number): Promise<PrInfo> {
    const value = this.prs.get(number);
    assert.ok(value, `Unknown PR ${number}`);
    return structuredClone(value);
  }
  async reviewContext(number: number) {
    return {
      fingerprint: this.reviewFingerprints.get(number) ?? `context-${number}`,
      reviews: this.reviews,
      comments: [],
      inlineComments: [],
    };
  }
  async findPr(branch: string) {
    return (
      [...this.prs.values()].find((value) => value.branch === branch) ?? null
    );
  }
  async masterHealth() {
    return { sha: "master-sha", status: "success" as const };
  }
  async merge(number: number) {
    this.merges.push(number);
    this.prs.get(number)!.state = "MERGED";
  }
  async cleanup(_workspace: unknown, number: number) {
    this.cleanups.push(number);
  }
}

class FakeNodes {
  offline = new Set<string>();
  commands = new Map<string, { node: string; command: NodeCommand }>();
  runs: {
    node: string;
    id: string;
    command: Extract<NodeCommand, { kind: "run" }>;
  }[] = [];
  completed = new Map<string, RunResult>();
  cancellations = new Set<string>();
  cleanups: { node: string; prNumber: number }[] = [];
  private waiters = new Map<
    string,
    {
      resolve: (result: RunResult) => void;
      reject: (error: Error) => void;
    }
  >();

  status(node: string) {
    return { online: !this.offline.has(node) };
  }
  hasCommand(_node: string, id: string) {
    return this.commands.has(id);
  }
  acknowledge(_node: string, id: string) {
    this.commands.delete(id);
  }
  cancel(_node: string, id: string) {
    if (!this.completed.has(id)) this.cancellations.add(id);
  }
  disconnect(node: string) {
    this.offline.add(node);
    for (const [id, waiter] of this.waiters) {
      if (this.commands.get(id)?.node !== node) continue;
      waiter.reject(new NodeUnavailableError("Node disconnected"));
      this.waiters.delete(id);
    }
  }
  finish(id: string, result: Omit<RunResult, "threadId">) {
    const command = this.runs.find((run) => run.id === id)!.command;
    const response = {
      ...result,
      threadId: command.input.threadId ?? `thread-${id}`,
    };
    this.completed.set(id, response);
    this.waiters.get(id)?.resolve(response);
    this.waiters.delete(id);
  }
  async dispatch(
    node: string,
    id: string,
    command: NodeCommand,
    options?: {
      onThread?: (id: string, cwd: string, command: string) => void;
      signal?: AbortSignal;
    },
  ) {
    if (this.offline.has(node))
      throw new NodeUnavailableError("Node disconnected");
    const pending = this.commands.get(id);
    if (!pending) {
      this.commands.set(id, { node, command });
      if (command.kind === "run") this.runs.push({ node, id, command });
      if (command.kind === "cleanup")
        this.cleanups.push({ node, prNumber: command.prNumber });
    }
    const input = pending?.command ?? command;
    if (input.kind === "worktree-status")
      return { head: "head-1", clean: true };
    if (input.kind === "prepare")
      return {
        path: `/node/${node}/worktrees/${input.issueIdentifier}`,
        branch: `symphony/${input.issueIdentifier.toLowerCase()}`,
        baseline: "base-sha",
      };
    if (input.kind !== "run") return;
    options?.onThread?.(
      input.input.threadId ?? `thread-${id}`,
      `/node/${node}/repo`,
      "/opt/node/codex",
    );
    if (this.completed.has(id)) return this.completed.get(id);
    if (this.cancellations.has(id) || options?.signal?.aborted) {
      this.finish(id, { outcome: "interrupted" });
      return this.completed.get(id);
    }
    return new Promise<RunResult>((resolve, reject) => {
      this.waiters.set(id, { resolve, reject });
      options?.signal?.addEventListener(
        "abort",
        () => this.finish(id, { outcome: "interrupted" }),
        { once: true },
      );
    });
  }
}

for (const status of [
  { head: "unpushed-commit", clean: true },
  { head: "head-1", clean: false },
]) {
  test(`review returns an undelivered worktree to Todo (HEAD ${status.head}, clean ${status.clean})`, async (t) => {
    const task = issue(1, { state: "In Review", prUrls: [pr(1).url] });
    const f = await fixture(t, [task]);
    f.store.save(
      savedJob(task, "execution", {
        workspace: await f.github.prepare(task.identifier),
        prNumber: 1,
      }),
    );
    f.github.prs.set(1, pr(1));
    f.github.status = status;
    await f.machine.tick(1000);
    await f.machine.flush();
    assert.equal(f.linear.issues.get(task.id)!.state, "Todo");
    assert.equal(f.codex.runs.length, 0);
    assert.match(f.linear.comments[0].body, /Delivery check for PR #1/);
  });
}

test("lost lead connection reconciles the original work before review and cleans up on the lead node", async (t) => {
  const nodes = new FakeNodes();
  const task = issue(1);
  const f = await fixture(t, [task], [], nodes);
  const repo = f.config.repositories[0];
  repo.nodes = { lead: "mac-worker", review: "linux-worker" };
  const now = Date.now();

  await f.machine.tick(now);
  await until(() => nodes.runs.length === 1);
  const lead = nodes.runs[0];
  const remoteWorktree = "/node/mac-worker/worktrees/ENG-1";
  assert.equal(lead.node, "mac-worker");
  assert.equal(lead.command.paths.workspace, remoteWorktree);
  assert.equal(f.store.jobs()[0].workspace?.path, remoteWorktree);
  assert.deepEqual(f.github.prepares, []);
  assert.deepEqual(f.codex.runs, []);
  const ticket = f.machine.dashboard().projects[0].tickets[0];
  assert.equal(ticket.resumeNode, "mac-worker");
  assert.equal(
    ticket.resumeCommand,
    `/opt/node/codex resume thread-${lead.id} --cd /node/mac-worker/repo --add-dir ${remoteWorktree}`,
  );

  nodes.disconnect("mac-worker");
  await f.machine.drain();
  f.restart();
  f.linear.issues.get(task.id)!.state = repo.states.review;
  f.linear.issues.get(task.id)!.prUrls = [pr(1).url];
  f.github.prs.set(1, pr(1));
  nodes.finish(lead.id, { outcome: "completed", text: "Ready for review" });

  await f.machine.tick(now + 2_000);
  assert.equal(nodes.runs.length, 1);
  assert.equal(f.store.jobs()[0].status, "waiting");
  nodes.offline.delete("mac-worker");
  await f.machine.tick(now + 4_000);
  await f.machine.drain();
  assert.equal(nodes.runs.length, 1, "reconnect retrieves the original result");
  assert.equal(f.store.jobs()[0].status, "done");
  assert.equal(f.store.jobs()[0].prNumber, 1);

  await f.machine.tick(now + 6_000);
  await until(() => nodes.runs.length === 2);
  assert.equal(nodes.runs[1].node, "linux-worker");
  f.github.reviews.push(postedReview(nodes.runs[1].command.input));
  nodes.finish(nodes.runs[1].id, {
    outcome: "completed",
    result: {
      decision: "ready_to_merge",
      summary: "Review complete",
      prNumber: 1,
    },
  });
  await f.machine.drain();
  assert.equal(f.linear.issues.get(task.id)!.state, repo.states.ready_to_merge);
  f.github.prs.get(1)!.state = "MERGED";
  f.linear.issues.get(task.id)!.state = repo.states.done;
  await f.machine.tick(now + 8_000);
  assert.deepEqual(nodes.cleanups, [{ node: "mac-worker", prNumber: 1 }]);
  assert.deepEqual(f.github.cleanups, []);
});

test("pause cancels a detached remote turn before another turn resumes its thread", async (t) => {
  const nodes = new FakeNodes();
  const task = issue(1);
  const f = await fixture(t, [task], [], nodes);
  const repo = f.config.repositories[0];
  repo.nodes = { lead: "worker" };
  nodes.offline.add("worker");
  const now = Date.now();
  await f.machine.tick(now);
  assert.deepEqual(f.store.jobs(), [], "offline worker claims no new ticket");

  nodes.offline.delete("worker");
  await f.machine.tick(now + 2_000);
  await until(() => nodes.runs.length === 1);
  const first = nodes.runs[0];
  f.linear.issues.get(task.id)!.state = repo.states.in_progress;
  nodes.disconnect("worker");
  await f.machine.drain();
  f.store.setPaused("all", true);

  await f.machine.tick(now + 4_000);
  assert.deepEqual([...nodes.cancellations], [first.id]);
  assert.equal(nodes.runs.length, 1);
  nodes.offline.delete("worker");
  f.machine.setPaused("all", false);
  await f.machine.tick(now + 6_000);
  await f.machine.drain();
  assert.equal(nodes.runs.length, 1);

  await f.machine.tick(now + 8_000);
  await until(() => nodes.runs.length === 2);
  assert.notEqual(nodes.runs[1].id, first.id);
  assert.equal(nodes.runs[1].command.input.threadId, `thread-${first.id}`);
});

async function fixture(
  t: TestContext,
  issues: ScopedIssue[] = [],
  additionalRepositories: { id: string; team: string; project: string }[] = [],
  nodes?: FakeNodes,
) {
  const directory = await mkdtemp(join(tmpdir(), "symphony-machine-"));
  const configPath = join(directory, "config.json");
  await writeFile(
    configPath,
    JSON.stringify({
      data_dir: join(directory, "state"),
      maintenance: { enabled: false },
      polling: {
        linear_seconds: 1,
        review_seconds: 1,
        github_seconds: 1,
        master_ci_seconds: 1,
      },
      repositories: [
        {
          id: "demo",
          path: directory,
          github: "demo/repo",
          branch: "master",
          team: "Demo",
          project: "Project",
          worktree_root: join(directory, "worktrees"),
          auto_merge: false,
        },
        ...additionalRepositories.map((repo) => ({
          ...repo,
          path: join(directory, repo.id),
          github: `demo/${repo.id}`,
          branch: "master",
          auto_merge: false,
        })),
      ],
    }),
  );
  const config = loadConfig(configPath);
  const database = join(directory, "state", "machine.sqlite");
  let store = new Store(database);
  const linear = new FakeLinear();
  for (const value of issues)
    linear.issues.set(value.id, structuredClone(value));
  const codex = new FakeCodex((input) => {
    if (input.outputFormat !== "text") return;
    const task = [...linear.issues.values()].find(
      (value) => input.title === `${value.identifier} · Lead`,
    );
    // The invoked skill owns this transition; controller writes are tracked
    // separately by FakeLinear.updateIssue.
    if (task?.state === "Todo") task.state = "In Progress";
  });
  const agy = Object.assign(new FakeCodex(), { checkAuth: async () => {} });
  const githubs = new Map(
    config.repositories.map((repo) => [
      repo.id,
      new FakeGitHub(repo.worktree_root!),
    ]),
  );
  const githubFor = (id: string) => {
    const github = githubs.get(id);
    assert.ok(github, `Unknown repository ${id}`);
    return github;
  };
  const github = githubFor("demo");
  const logs: { event: string; details: unknown }[] = [];
  const makeMachine = () =>
    new Machine(
      config,
      store,
      linear as unknown as LinearClient,
      codex as unknown as CodexRunner,
      (event, details) => logs.push({ event, details }),
      (repo) => githubFor(repo.id) as unknown as GitHub,
      nodes as unknown as NodeTransport | undefined,
      agy,
    );
  let machine = makeMachine();
  t.after(async () => {
    machine.stop(true);
    await machine.drain();
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    config,
    linear,
    codex,
    agy,
    github,
    githubFor,
    logs,
    get machine() {
      return machine;
    },
    get store() {
      return store;
    },
    restart() {
      assert.equal(machine.activeCount, 0);
      store.close();
      store = new Store(database);
      machine = makeMachine();
      machine.recover();
      return machine;
    },
  };
}

async function until(predicate: () => boolean) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.fail("Coordinator did not reach the expected state");
}

test("maintenance excludes pending proposals from capacity and requires a filing to count a blocked scan", async (t) => {
  const f = await fixture(t);
  f.config.maintenance.enabled = true;
  f.config.maintenance.max_open_tickets = 2;
  f.config.repositories[0].states.backlog = "Proposals";
  await f.machine.tick(1000);
  await until(() => f.codex.runs.length === 1);
  const { prompt } = f.codex.runs[0].input;
  assert.match(prompt, /Exclude Proposals from the limit of 2/);
  assert.match(
    prompt,
    /human decision in Proposals.*exact unresolved question/,
  );
  assert.match(
    prompt,
    /When full, file remaining justified proposals in Proposals/,
  );
  f.codex.runs[0].finish({
    outcome: "completed",
    result: { decision: "blocked", summary: "Could not file.", issueIds: [] },
  });
  await f.machine.drain();
  assert.equal(f.store.jobs().at(-1)!.status, "failed");
});

test("maintenance rotates directions with independent successful commit checkpoints across restart", async (t) => {
  const f = await fixture(t);
  f.config.maintenance.enabled = true;
  const interval = f.config.maintenance.interval_hours * 3600000;
  const designRiskGuidance = Object.entries({
    "invalid-state": /combination forbidden by the contract/,
    "closed-set-dispatch": /missed case silently inherits another member/,
    "type-safety": /external input.*boundary validation/,
    "change-amplification": /coordinated edits/,
    "hidden-coupling": /undocumented initialization order/,
    "failure-lifecycle": /duplicate effects.*idempotency/,
  });
  const unscannedDesignRisks = new Set(designRiskGuidance.map(([id]) => id));
  let now = 1000;
  for (const [index, direction] of maintenanceDirections.entries()) {
    f.github.target = `commit-${index}`;
    await f.machine.tick(now);
    await until(() => f.codex.runs.length === index + 1);
    const job = f.store.jobs().findLast((j) => j.role === "maintenance")!;
    const prompt = f.codex.runs[index].input.prompt;
    assert.deepEqual(job.maintenance, {
      direction: direction.id,
      to: `commit-${index}`,
    });
    for (const [id, guidance] of designRiskGuidance) {
      if (job.maintenance!.direction === id) {
        assert.match(prompt, guidance);
        unscannedDesignRisks.delete(id);
      } else {
        assert.doesNotMatch(prompt, guidance);
      }
    }
    f.codex.runs[index].finish({
      outcome: "completed",
      result:
        index === 0
          ? {
              decision: "blocked",
              summary: "Filed a Backlog proposal. Waiting for a decision.",
              issueIds: ["proposal-id"],
            }
          : { decision: "done", summary: "No justified findings." },
    });
    await f.machine.drain();
    if (index === 0)
      assert.deepEqual(f.store.jobs().at(-1)!.createdIssueIds, ["proposal-id"]);
    now += interval;
  }
  assert.deepEqual(
    [...unscannedDesignRisks],
    [],
    "Each required design risk must get a turn",
  );
  f.restart();
  f.github.target = "new-head";
  await f.machine.tick(now);
  await until(() => f.codex.runs.length === maintenanceDirections.length + 1);
  assert.deepEqual(f.store.jobs().at(-1)!.maintenance, {
    direction: maintenanceDirections[0].id,
    from: "commit-0",
    to: "new-head",
  });
  f.codex.runs
    .at(-1)!
    .finish({ outcome: "failed", error: "Investigation incomplete" });
  await f.machine.drain();
  now += interval;
  // Other directions retain their own checkpoints and skip unchanged heads
  // without spending an agent turn. A failed direction still yields its turn.
  const runs = f.codex.runs.length;
  for (let index = 1; index < maintenanceDirections.length; index++) {
    f.github.target = `commit-${index}`;
    await f.machine.tick(now);
    await f.machine.drain();
    assert.equal(f.codex.runs.length, runs);
    assert.equal(
      f.store.jobs().at(-1)!.maintenance!.direction,
      maintenanceDirections[index].id,
    );
    now += interval;
  }
  f.restart();
  f.github.target = "newer-head";
  await f.machine.tick(now);
  await until(() => f.codex.runs.length === runs + 1);
  assert.deepEqual(
    f.store.jobs().at(-1)!.maintenance,
    {
      direction: maintenanceDirections[0].id,
      from: "commit-0",
      to: "newer-head",
    },
    "failed investigation must not advance its checkpoint",
  );
  f.codex.runs.at(-1)!.finish({
    outcome: "completed",
    result: { decision: "done", summary: "Complete." },
  });
  await f.machine.drain();
});

test("interrupted maintenance resumes the same direction, commit range and thread before advancing", async (t) => {
  const f = await fixture(t);
  f.config.maintenance.enabled = true;
  await f.machine.tick(1000);
  await until(() => f.codex.runs.length === 1);
  const original = f.store.jobs().at(-1)!;
  f.machine.stop(true);
  await f.machine.drain();
  f.restart();
  f.github.target = "advanced-during-interruption";
  await f.machine.tick(2000);
  await until(() => f.codex.runs.length === 2);
  const resumed = f.store.jobs().at(-1)!;
  assert.equal(resumed.id, original.id);
  assert.deepEqual(resumed.maintenance, original.maintenance);
  assert.equal(f.codex.runs[1].input.threadId, original.threadId);
  f.codex.runs[1].finish({
    outcome: "completed",
    result: { decision: "done", summary: "Completed pinned snapshot." },
  });
  await f.machine.drain();
  assert.equal(f.store.jobs().at(-1)!.maintenance!.to, "master-sha");
});

test("maintenance-only pause preserves the scan across restart while tickets continue", async (t) => {
  const f = await fixture(t, [issue(1)]);
  f.config.maintenance.enabled = true;
  await f.machine.tick(1_000);
  await until(() => f.codex.runs.length === 2);
  const scan = f.store.jobs().find((j) => j.role === "maintenance")!;
  const execution = f.codex.runs.find(
    (run) => run.input.title === "ENG-1 · Lead",
  )!;

  f.machine.setPaused("all", true, true);
  await until(() => f.machine.activeCount === 1);
  assert.equal(execution.input.signal?.aborted, false);
  assert.equal(f.store.jobs().find((j) => j.id === scan.id)!.status, "waiting");
  const paused = f.machine.dashboard();
  assert.equal(paused.paused, false);
  assert.equal(paused.maintenancePaused, true);
  assert.equal(paused.activeMaintenanceAgents, 0);

  const queued = issue(2, { title: "[Maintenance] Approved ticket" });
  f.linear.issues.set(queued.id, queued);
  await f.machine.tick(2_000);
  await until(() => f.codex.runs.length === 3);
  assert.equal(f.codex.runs[2].input.title, "ENG-2 · Lead");

  f.machine.setPaused("all", true);
  await f.machine.drain();
  f.restart();
  f.machine.setPaused("all", false);
  await f.machine.tick(2_001);
  await until(() => f.codex.runs.length === 5);
  assert.equal(f.machine.dashboard().maintenancePaused, true);
  assert.equal(f.store.jobs().find((j) => j.id === scan.id)!.status, "waiting");

  f.store.setPaused("all", false, true);
  f.github.target = "advanced-during-pause";
  await f.machine.tick(2_002);
  await until(() => f.codex.runs.length === 6);
  const resumed = f.store.jobs().filter((j) => j.role === "maintenance");
  assert.equal(resumed.length, 1);
  assert.equal(resumed[0].id, scan.id);
  assert.deepEqual(resumed[0].maintenance, scan.maintenance);
  assert.equal(f.codex.runs[5].input.threadId, scan.threadId);
});

test("maintenance capacity and idle checks apply independently to each repository", async (t) => {
  const execution = issue(1);
  const otherPr = pr(2, { url: "https://github.com/demo/other/pull/2" });
  const review = issue(2, {
    team: "Other",
    project: "Other Project",
    state: "In Review",
    prUrls: [otherPr.url],
  });
  const f = await fixture(
    t,
    [execution, review],
    [
      { id: "other", team: "Other", project: "Other Project" },
      { id: "idle", team: "Idle", project: "Idle Project" },
    ],
  );
  f.config.maintenance.enabled = true;
  f.config.repositories[0].concurrency.execution_tickets = 1;
  f.githubFor("other").prs.set(2, otherPr);
  await f.machine.tick(1_000);
  await until(() => f.codex.runs.length === 3);
  const running = () =>
    f.store.jobs().filter((job) => job.status === "running");
  const scanning = () =>
    running()
      .filter((job) => job.role === "maintenance")
      .map((job) => job.repo)
      .sort();
  assert.deepEqual(
    running().map((job) => ({ repo: job.repo, role: job.role })),
    [
      { repo: "demo", role: "execution" },
      { repo: "other", role: "review" },
      { repo: "idle", role: "maintenance" },
    ],
  );

  const reviewer = f.codex.runs.find(
    (run) => run.input.title === `${review.identifier} · Review`,
  )!;
  f.githubFor("other").reviews.push(
    postedReview(reviewer.input, "ready_to_merge", 2),
  );
  reviewer.finish({
    outcome: "completed",
    result: { decision: "ready_to_merge", summary: "Verified.", prNumber: 2 },
  });
  await until(() => f.machine.activeCount === 2);
  await f.machine.flush();
  await f.machine.tick(3_000);
  await until(() => f.codex.runs.length === 4);
  assert.deepEqual(scanning(), ["idle", "other"]);

  f.linear.issues.get(execution.id)!.state = "Blocked";
  f.codex.runs
    .find((run) => run.input.title === `${execution.identifier} · Lead`)!
    .finish({
      outcome: "completed",
      text: "Owner decision required; the blocker is recorded on Linear.",
    });
  await until(() => f.machine.activeCount === 2);
  await f.machine.flush();
  await f.machine.tick(5_000);
  await until(() => f.codex.runs.length === 5);
  assert.deepEqual(scanning(), ["demo", "idle", "other"]);
  assert.equal(f.machine.activeCount, 3);
});

test("dependencies require Done plus a PR merged into its configured target or explicit no-PR delivery", async (t) => {
  const dependency = issue(1, { state: "Done" });
  const dependent = issue(2, {
    blockedBy: [
      { id: dependency.id, identifier: dependency.identifier, state: "Done" },
    ],
  });
  const f = await fixture(t, [dependency, dependent]);
  const repo = f.config.repositories[0];
  assert.equal(
    await f.machine.dependenciesReady(dependent, repo),
    false,
    "Done alone is insufficient evidence of delivery",
  );
  f.linear.issues.get(dependency.id)!.description += "\n[No PR required]";
  assert.equal(await f.machine.dependenciesReady(dependent, repo), true);
  f.linear.issues.get(dependency.id)!.prUrls = [pr(1).url];
  f.github.prs.set(1, pr(1));
  assert.equal(
    await f.machine.dependenciesReady(dependent, repo),
    false,
    "an open PR is not delivered",
  );
  f.github.prs.set(1, pr(1, { state: "MERGED", base: "release" }));
  assert.equal(
    await f.machine.dependenciesReady(dependent, repo),
    false,
    "merge into another target does not unblock this dependency",
  );
  f.github.prs.set(1, pr(1, { state: "MERGED" }));
  assert.equal(await f.machine.dependenciesReady(dependent, repo), true);
});

test("a dependency on another project in the same repository uses that project's Done mapping", async (t) => {
  const dependency = issue(1, {
    state: "Delivered",
    projectId: "iOS",
    prUrls: [pr(1).url],
  });
  const dependent = issue(2, {
    blockedBy: [
      {
        id: dependency.id,
        identifier: dependency.identifier,
        state: dependency.state,
      },
    ],
  });
  const f = await fixture(
    t,
    [dependency, dependent],
    [{ id: "ios", team: "Demo", project: "iOS" }],
  );
  const [android, ios] = f.config.repositories;
  ios.github = android.github;
  ios.states.done = "Delivered";
  f.linear.issues.get(dependency.id)!.projectId = "project-uuid";
  t.mock.method(f.linear, "projectId", ({ project }: { project?: string }) =>
    Promise.resolve(project === "iOS" ? "project-uuid" : project),
  );
  f.githubFor("ios").prs.set(1, pr(1, { state: "MERGED" }));
  assert.equal(await f.machine.dependenciesReady(dependent, android), true);
});

test("no-auto-pickup reserves Todo and interrupted work for the owner until removed", async (t) => {
  const manual = issue(1, { labels: ["no-auto-pickup"] });
  const interrupted = issue(2, {
    state: "In Progress",
    labels: ["no-auto-pickup"],
  });
  const automatic = issue(3);
  const f = await fixture(t, [manual, interrupted, automatic]);
  const workspace = {
    path: join(f.config.repositories[0].worktree_root!, "eng-2"),
    branch: "symphony/eng-2",
    baseline: "base-sha",
  };
  const old = savedJob(interrupted, "execution", {
    status: "running",
    threadId: "owner-held-thread",
    workspace,
    phase: "plan",
  });
  f.store.save(old);
  f.restart();
  await f.machine.tick(1_000);
  await until(() => f.codex.runs.length === 1);
  assert.deepEqual(f.github.prepares, [automatic.identifier]);
  assert.equal(f.linear.issues.get(manual.id)!.state, "Todo");
  assert.equal(f.linear.issues.get(interrupted.id)!.state, "In Progress");
  assert.equal(
    f.store.jobs().find((job) => job.id === old.id)!.status,
    "waiting",
  );

  f.linear.issues.get(manual.id)!.labels = [];
  f.linear.issues.get(interrupted.id)!.labels = [];
  await f.machine.tick(3_000);
  await until(() => f.codex.runs.length === 3);
  assert.equal(f.linear.issues.get(manual.id)!.state, "In Progress");
  assert.ok(f.codex.runs.some((run) => run.input.threadId === old.threadId));
  assert.deepEqual(f.github.prepares, [
    automatic.identifier,
    manual.identifier,
  ]);
});

test("the configured no-auto-pickup label also holds review until removed", async (t) => {
  const manual = issue(1, {
    state: "In Review",
    labels: ["manual-only"],
    prUrls: [pr(1).url],
  });
  const automatic = issue(2, { state: "In Review", prUrls: [pr(2).url] });
  const f = await fixture(t, [manual, automatic]);
  f.config.linear.no_auto_pickup_label = "manual-only";
  f.github.prs.set(1, pr(1));
  f.github.prs.set(2, pr(2));
  await f.machine.tick(1_000);
  await until(() => f.codex.runs.length === 1);
  assert.equal(f.store.jobs()[0].issueId, automatic.id);
  assert.equal(f.linear.issues.get(manual.id)!.state, "In Review");
  f.github.reviews.push(
    postedReview(f.codex.runs[0].input, "ready_to_merge", 2),
  );
  f.codex.runs[0].finish({
    outcome: "completed",
    result: {
      decision: "ready_to_merge",
      summary: "Requirements verified.",
      prNumber: 2,
    },
  });
  await f.machine.drain();
  f.linear.issues.get(manual.id)!.labels = [];
  await f.machine.tick(3_000);
  await until(() => f.codex.runs.length === 2);
  assert.equal(
    f.store.jobs().find((job) => job.issueId === manual.id)!.role,
    "review",
  );
});

test("repository execution limits are independent and hot changes preserve active work", async (t) => {
  const f = await fixture(
    t,
    [
      ...[1, 2, 3, 4].map((number) => issue(number)),
      ...[5, 6, 7, 8].map((number) =>
        issue(number, { team: "Other", project: "Other Project" }),
      ),
    ],
    [{ id: "other", team: "Other", project: "Other Project" }],
  );
  const [demo, other] = f.config.repositories;
  demo.concurrency.execution_tickets = 2;
  other.concurrency.execution_tickets = 3;
  await f.machine.tick(1_000);
  await until(() => f.codex.runs.length === 5);
  const running = () =>
    f.store.jobs().filter((job) => job.status === "running");
  assert.equal(f.machine.activeCount, 5);
  assert.equal(running().filter((job) => job.repo === demo.id).length, 2);
  assert.equal(running().filter((job) => job.repo === other.id).length, 3);
  assert.equal(f.linear.issues.get("issue-3")!.state, "Todo");
  assert.equal(f.linear.issues.get("issue-8")!.state, "Todo");

  const originalRuns = [...f.codex.runs];
  const next = structuredClone(f.config);
  next.repositories[0].concurrency.execution_tickets = 1;
  next.repositories[1].concurrency.execution_tickets = 4;
  f.machine.reload(next);
  await f.machine.tick(3_000);
  await until(() => f.codex.runs.length === 6);
  assert.equal(f.machine.activeCount, 6);
  assert.ok(originalRuns.every((run) => !run.input.signal?.aborted));
  assert.equal(running().filter((job) => job.repo === demo.id).length, 2);
  assert.equal(running().filter((job) => job.repo === other.id).length, 4);
  assert.equal(f.linear.issues.get("issue-3")!.state, "Todo");
  assert.equal(f.linear.issues.get("issue-8")!.state, "In Progress");
  assert.equal(
    f.machine.config.repositories[0].concurrency.execution_tickets,
    1,
  );
});

test("repository structural changes still require restart", async (t) => {
  const f = await fixture(t);
  const next = structuredClone(f.config);
  next.repositories[0].branch = "release";
  assert.throws(() => f.machine.reload(next), /require restart/);
  assert.equal(f.machine.config.repositories[0].branch, "master");
});

test("symphony-execute delivers ordinary text while Lead owns Linear state and workpad", async (t) => {
  const task = issue(1, {
    labels: [
      "Lead model/lead-override",
      "Lead reasoning/high",
      "Implementation model/implementation-override",
      "Implementation reasoning/max",
    ],
  });
  const f = await fixture(t, [task]);
  const repo = f.config.repositories[0];
  await f.machine.tick(1_000);
  await until(() => f.codex.runs.length === 1);
  const lead = f.codex.runs[0];
  const job = f.store.jobs()[0];
  const workspace = job.workspace!;
  assert.equal(lead.input.title, `${task.identifier} · Lead`);
  assert.equal(lead.input.cwd, repo.path);
  assert.ok(lead.input.writableRoots?.includes(workspace.path));
  assert.equal(lead.input.model, "lead-override");
  assert.equal(lead.input.reasoning, "high");
  assert.equal(lead.input.outputFormat, "text");
  assert.deepEqual(lead.input.config, {
    "agents.enabled": true,
    "agents.default_subagent_model": "implementation-override",
    "agents.default_subagent_reasoning_effort": "max",
  });
  assert.match(lead.input.prompt, /\$symphony-execute/);
  assert.ok(lead.input.prompt.includes(workspace.path));
  assert.ok(lead.input.prompt.includes(workspace.branch));
  assert.equal(job.threadId, "thread-1");
  assert.equal(f.linear.issues.get(task.id)!.state, "In Progress");

  // A PR may exist while the skill is still completing delivery.
  f.github.prs.set(1, pr(1));
  await f.machine.tick(3_000);
  assert.equal(f.machine.activeCount, 1);
  assert.equal(f.linear.issues.get(task.id)!.state, "In Progress");
  const delivery =
    "Verified the change and published the PR; evidence is in the workpad.";
  const latest = f.linear.issues.get(task.id)!;
  latest.state = "In Review";
  latest.prUrls = [pr(1).url];
  f.linear.comments.push({ id: task.id, body: delivery });
  lead.finish({
    outcome: "completed",
    text: delivery,
  });
  await f.machine.drain();
  const delivered = f.store.jobs().find((value) => value.id === job.id)!;
  assert.equal(delivered.status, "done");
  assert.equal(delivered.threadId, job.threadId);
  assert.deepEqual(delivered.workspace, workspace);
  assert.equal(delivered.prNumber, 1);
  assert.equal(delivered.summary, delivery);
  assert.equal(f.machine.activeCount, 0);
  assert.equal(f.linear.issues.get(task.id)!.state, "In Review");
  assert.deepEqual(f.linear.updates, []);
  assert.deepEqual(f.linear.comments, [{ id: task.id, body: delivery }]);
});

test("a Lead can work alone with unusable worker defaults and use a corrected ticket setting on resume", async (t) => {
  const task = issue(1, { labels: ["Symphony mode/Delegated"] });
  const f = await fixture(t, [task]);
  f.config.repositories[0].agents = {
    implementation: { reasoning: "invalid" },
  };
  await f.machine.tick(1000);
  await until(() => f.codex.runs.length === 1);
  const lead = f.codex.runs[0];
  assert.equal(lead.input.implementation, undefined);
  assert.match(lead.input.developerInstructions!, /implementation.reasoning/);
  assert.equal(
    lead.input.config?.["agents.default_subagent_reasoning_effort"],
    undefined,
  );
  lead.finish({ outcome: "interrupted" });
  await f.machine.drain();
  await f.linear.updateIssue(task.id, {
    state: "Todo",
    addLabels: ["Implementation reasoning/medium"],
  });
  await f.machine.tick(3000);
  await until(() => f.codex.runs.length === 2);
  assert.equal(f.codex.runs[1].input.threadId, "thread-1");
  assert.equal(
    f.codex.runs[1].input.config?.["agents.default_subagent_reasoning_effort"],
    "medium",
  );
});

for (const provider of ["codex", "antigravity"] as const) {
  test(
    provider +
      " Lead can escalate a question through the coordinator when Linear writes fail",
    async (t) => {
      const task = issue(1, { labels: ["Direct"] });
      const f = await fixture(t, [task]);
      if (provider === "antigravity")
        f.config.repositories[0].agents = { lead: neon };
      const agent = provider === "antigravity" ? f.agy : f.codex;
      await f.machine.tick(1000);
      await until(() => agent.runs.length === 1);
      const lead = agent.runs[0];
      assert.match(lead.input.developerInstructions!, /SYMPHONY_BLOCKED_HUMAN/);
      // The state write can succeed even if the comment and label failed.
      if (provider === "codex")
        await f.linear.updateIssue(task.id, { state: "Blocked" });
      const question =
        "Which budget applies? Deployment needs an approved limit.";
      lead.finish({
        outcome: provider === "antigravity" ? "blocked" : "completed",
        text: "private notes\nSYMPHONY_BLOCKED_HUMAN " + question,
      });
      await f.machine.drain();
      const latest = f.linear.issues.get(task.id)!;
      assert.equal(latest.state, "Blocked");
      assert.ok(latest.labels.includes("needs-human"));
      assert.equal(f.linear.comments.length, 1);
      assert.ok(f.linear.comments[0].body.includes(question));
      assert.ok(!f.linear.comments[0].body.includes("private notes"));
    },
  );
}

test("execution invokes the original skill with headless repository and worktree context", async (t) => {
  const f = await fixture(t, [issue(1)]);
  f.config.codex.workflow = join(
    f.config.repositories[0].path,
    "current-workflow.md",
  );
  f.config.repositories[0].states.review = "Ready for inspection";
  f.config.repositories[0].states.blocked = "Waiting on owner";
  await f.machine.tick(1_000);
  await until(() => f.codex.runs.length === 1);
  const input = f.codex.runs[0].input;
  const instructions = `${input.developerInstructions}\n${input.prompt}`;
  assert.match(input.prompt, /\$symphony-execute[\s\S]*ENG-1/);
  assert.match(input.prompt, /headless/i);
  assert.match(input.prompt, /symphony-execute[/\\]SKILL\.md/);
  const skill = input.skills?.find(
    (value) => value.name === "symphony-execute",
  );
  assert.ok(skill);
  assert.ok(input.prompt.includes(skill.path));
  assert.ok(instructions.includes(f.config.codex.workflow));
  assert.ok(input.prompt.includes("Ready for inspection"));
  assert.ok(input.prompt.includes("Waiting on owner"));
  assert.ok(input.prompt.includes(f.config.repositories[0].path));
  assert.ok(input.prompt.includes(f.store.jobs()[0].workspace!.path));
  assert.ok(input.prompt.includes(f.store.jobs()[0].workspace!.branch));
});

test("interrupted execution persists waiting and resumes the same thread and worktree after restart", async (t) => {
  const task = issue(1, { labels: ["Direct"] });
  const f = await fixture(t, [task]);
  f.github.prs.set(1, pr(1));
  await f.machine.tick(1_000);
  await until(() => f.codex.runs.length === 1);
  const before = f.store.jobs()[0];
  f.machine.stop(true);
  await f.machine.drain();
  assert.equal(f.store.jobs()[0].status, "waiting");
  assert.equal(f.linear.issues.get(task.id)?.state, "In Progress");
  f.restart();
  await f.machine.tick(3_000);
  assert.deepEqual(
    f.logs.filter((log) => log.event === "poll_error"),
    [],
  );
  await until(() => f.codex.runs.length === 2);
  assert.equal(f.codex.runs[1].input.threadId, before.threadId);
  assert.equal(f.codex.runs[1].input.cwd, f.config.repositories[0].path);
  assert.ok(
    f.codex.runs[1].input.writableRoots?.includes(before.workspace!.path),
  );
  assert.deepEqual(f.store.jobs()[0].workspace, before.workspace);
  assert.deepEqual(f.github.prepares, [task.identifier]);
  f.linear.issues.get(task.id)!.state = "In Review";
  f.linear.issues.get(task.id)!.prUrls = [pr(1).url];
  f.codex.runs[1].finish({
    outcome: "completed",
    text: "Verified the resumed work and recorded the PR on Linear.",
  });
  await f.machine.drain();
  assert.equal(f.store.jobs()[0].status, "done");
  assert.equal(f.linear.issues.get(task.id)?.state, "In Review");
});

test("project and global pause preserve sessions, repository flags and worktrees across restart", async (t) => {
  const task = issue(1);
  const otherTask = issue(2, { team: "Other", project: "Other Project" });
  const queued = issue(3);
  const f = await fixture(
    t,
    [task, otherTask, queued],
    [{ id: "other", team: "Other", project: "Other Project" }],
  );
  f.config.repositories[0].concurrency.execution_tickets = 1;
  await f.machine.tick(1_000);
  await until(() => f.codex.runs.length === 2);
  const original = f.store.jobs().find((j) => j.issueId === task.id)!;
  const other = f.store.jobs().find((j) => j.issueId === otherTask.id)!;
  f.machine.setPaused("demo", true);
  await until(() => f.machine.activeCount === 1);
  assert.equal(
    f.store.jobs().find((j) => j.id === original.id)!.status,
    "waiting",
  );
  assert.equal(f.codex.runs[1].input.signal?.aborted, false);
  await f.machine.tick(1_001);
  assert.equal(f.codex.runs.length, 2, "queued work stays unclaimed");
  const paused = f.machine.dashboard().projects.find((p) => p.id === "demo")!;
  assert.equal(paused.paused, true);
  assert.equal(paused.effectivePaused, true);
  assert.equal(paused.activeAgents, 0);

  f.machine.setPaused("all", true);
  await f.machine.drain();
  f.restart();
  await f.machine.tick(1_002);
  assert.equal(f.machine.dashboard().paused, true);
  assert.equal(f.codex.runs.length, 2);
  f.machine.setPaused("all", false);
  await f.machine.tick(1_003);
  await until(() => f.codex.runs.length === 3);
  assert.equal(f.codex.runs[2].input.threadId, other.threadId);
  assert.equal(f.machine.dashboard().projects[0].effectivePaused, true);

  // Reserve the queued ticket so the existing scheduling order leaves room
  // for the interrupted execution when this repository resumes.
  f.linear.issues.get(queued.id)!.labels = ["no-auto-pickup"];
  f.machine.setPaused("demo", false);
  await f.machine.tick(1_004);
  await until(() => f.codex.runs.length === 4);
  assert.equal(f.codex.runs[3].input.threadId, original.threadId);
  assert.deepEqual(
    f.store.jobs().find((j) => j.id === original.id)!.workspace,
    original.workspace,
  );
  assert.deepEqual(f.github.prepares, [task.identifier]);
  assert.deepEqual(f.linear.updates, []);
  assert.deepEqual(f.linear.comments, []);
  assert.equal(f.linear.issues.get(task.id)!.state, "In Progress");
});

for (const role of ["review", "merge", "maintenance"] as const) {
  test(`pause interrupts ${role} and resume reuses its job and thread`, async (t) => {
    const task = issue(1, {
      state: role === "merge" ? "Ready to merge" : "In Review",
      prUrls: [pr(1).url],
    });
    const f = await fixture(t, role === "maintenance" ? [] : [task]);
    f.github.prs.set(1, pr(1));
    f.config.repositories[0].auto_merge = role === "merge";
    f.config.maintenance.enabled = role === "maintenance";
    await f.machine.tick(1_000);
    await until(() => f.codex.runs.length === 1);
    const original = f.store.jobs().find((j) => j.status === "running")!;
    assert.equal(original.role, role);
    f.machine.setPaused("all", true);
    await f.machine.drain();
    const interrupted = f.store.jobs().find((j) => j.id === original.id)!;
    assert.equal(interrupted.status, "waiting");
    if (role === "review") assert.equal(interrupted.fingerprint, undefined);
    await f.machine.tick(1_001);
    assert.equal(f.codex.runs.length, 1);
    f.machine.setPaused("all", false);
    await f.machine.tick(1_002);
    await until(() => f.codex.runs.length === 2);
    assert.equal(f.codex.runs[1].input.threadId, original.threadId);
    assert.equal(f.store.jobs().filter((j) => j.role === role).length, 1);
    assert.deepEqual(
      f.store.jobs().find((j) => j.id === original.id)!.maintenance,
      original.maintenance,
    );
  });
}

test("CLI pause flags interrupt active turns even while outbox synchronization is cooling down", async (t) => {
  const task = issue(1);
  const f = await fixture(t, [task]);
  await f.machine.tick(1_000);
  await until(() => f.codex.runs.length === 1);
  f.store.set("outbox", [
    { id: "pending", issueId: task.id, state: "In Progress" },
  ]);
  const update = f.linear.updateIssue.bind(f.linear);
  f.linear.updateIssue = async () => {
    throw new Error("Linear unavailable");
  };
  await f.machine.tick(2_000);
  assert.equal(f.machine.activeCount, 1);
  f.store.set("pause:all", true);
  await f.machine.tick(2_001);
  await until(() => f.machine.activeCount === 0);
  assert.equal(f.store.jobs()[0].status, "waiting");
  assert.equal(f.machine.dashboard().paused, true);
  f.linear.updateIssue = update;
});

test("pause during a repository read prevents the resulting agent dispatch", async (t) => {
  const f = await fixture(t, [issue(1)]);
  const list = f.linear.listIssues.bind(f.linear);
  f.linear.listIssues = async (filter) => {
    const issues = await list(filter);
    if (filter.state === "Todo") f.machine.setPaused("demo", true);
    return issues;
  };
  await f.machine.tick(1_000);
  assert.equal(f.codex.runs.length, 0);
  assert.equal(f.store.jobs().length, 0);
});

test("pause before the final merge command preserves the ready PR", async (t) => {
  const task = issue(1, { state: "Ready to merge", prUrls: [pr(1).url] });
  const f = await fixture(t, [task]);
  f.config.repositories[0].auto_merge = true;
  f.config.polling.master_ci_seconds = 300;
  f.github.prs.set(1, pr(1));
  await f.machine.tick(1_000);
  await until(() => f.codex.runs.length === 1);
  f.codex.runs[0].finish({
    outcome: "completed",
    result: { decision: "done", summary: "Merge ready", issueIds: [task.id] },
  });
  await f.machine.drain();
  const health = f.github.masterHealth.bind(f.github);
  f.github.masterHealth = async () => {
    f.machine.setPaused("demo", true);
    return health();
  };
  await f.machine.tick(2_000);
  assert.deepEqual(f.github.merges, []);
  assert.equal(f.github.prs.get(1)!.state, "OPEN");
});

test("startup recovery resumes an execution left running in SQLite instead of creating another job", async (t) => {
  const task = issue(1, { state: "In Progress" });
  const f = await fixture(t, [task]);
  const workspace = await f.github.prepare(task.identifier);
  const old = savedJob(task, "execution", {
    status: "running",
    threadId: "existing-thread",
    workspace,
    phase: "plan",
  });
  f.store.save(old);
  f.restart();
  assert.equal(f.store.jobs()[0].status, "waiting");
  await f.machine.tick(1_000);
  assert.deepEqual(
    f.logs.filter((log) => log.event === "poll_error"),
    [],
  );
  await until(() => f.codex.runs.length === 1);
  assert.equal(f.store.jobs().length, 1);
  assert.equal(f.store.jobs()[0].id, old.id);
  assert.equal(f.codex.runs[0].input.threadId, "existing-thread");
  assert.equal(f.codex.runs[0].input.cwd, f.config.repositories[0].path);
  assert.ok(f.codex.runs[0].input.writableRoots?.includes(workspace.path));
  assert.deepEqual(f.store.jobs()[0].workspace, workspace);
  assert.deepEqual(f.github.prepares, [task.identifier]);
});

test("a persisted execution resumes its Lead thread and retained external worktree", async (t) => {
  const task = issue(1, { state: "In Progress" });
  const f = await fixture(t, [task]);
  const workspace = {
    path: join(
      f.config.repositories[0].path,
      "..",
      "legacy-state-worktrees",
      "eng-1",
    ),
    branch: "symphony/eng-1",
    baseline: "legacy-base-sha",
  };
  const old = savedJob(task, "execution", {
    status: "running",
    threadId: "existing-lead-thread",
    workerThreadId: "existing-worker-thread",
    workspace,
    phase: "implement",
    handoff: "Implement the approved requirement and run repository checks.",
    workerSummary: "Partial implementation is saved in the issue worktree.",
  });
  f.store.save(old);
  f.restart();
  await f.machine.tick(1_000);
  await until(() => f.codex.runs.length === 1);
  const input = f.codex.runs[0].input;
  assert.equal(input.threadId, old.threadId);
  assert.equal(input.title, `${task.identifier} · Lead`);
  assert.equal(input.cwd, f.config.repositories[0].path);
  assert.ok(input.writableRoots?.includes(workspace.path));
  assert.equal(f.store.jobs().length, 1);
  assert.equal(f.store.jobs()[0].id, old.id);
  assert.deepEqual(f.store.jobs()[0].workspace, workspace);
  assert.deepEqual(f.github.prepares, []);
});

test("graceful stop allows active execution to finish and does not admit queued tickets", async (t) => {
  const f = await fixture(t, [issue(1), issue(2)]);
  f.config.repositories[0].concurrency.execution_tickets = 1;
  f.github.prs.set(1, pr(1));
  await f.machine.tick(1_000);
  await until(() => f.codex.runs.length === 1);
  f.machine.stop();
  await f.machine.tick(3_000);
  assert.equal(f.codex.runs.length, 1);
  assert.equal(f.codex.runs[0].input.signal?.aborted, false);
  f.linear.issues.get("issue-1")!.state = "In Review";
  f.linear.issues.get("issue-1")!.prUrls = [pr(1).url];
  f.codex.runs[0].finish({
    outcome: "completed",
    text: "Ready for review; PR and acceptance evidence are linked on Linear.",
  });
  await f.machine.drain();
  assert.equal(f.machine.activeCount, 0);
  assert.equal(f.linear.issues.get("issue-1")?.state, "In Review");
  assert.equal(f.linear.issues.get("issue-2")?.state, "Todo");
});

test("merged cleanup waits until an active review for the same issue has finished", async (t) => {
  const task = issue(1, { state: "In Review", prUrls: [pr(1).url] });
  const f = await fixture(t, [task]);
  const workspace = await f.github.prepare(task.identifier);
  f.store.save(savedJob(task, "execution", { workspace }));
  f.github.prs.set(1, pr(1));
  await f.machine.tick(1_000);
  await until(() => f.codex.runs.length === 1);
  f.github.prs.set(1, pr(1, { state: "MERGED" }));
  await f.machine.tick(3_000);
  assert.deepEqual(f.github.cleanups, []);
  assert.equal(f.linear.issues.get(task.id)?.state, "In Review");
  f.codex.runs[0].finish({
    outcome: "completed",
    result: {
      decision: "ready_to_merge",
      summary: "Delivery requirements verified.",
      prNumber: 1,
    },
  });
  await f.machine.drain();
  await f.machine.tick(5_000);
  await f.machine.flush();
  assert.deepEqual(f.github.cleanups, [1]);
  assert.equal(
    f.store.jobs().find((job) => job.role === "execution")!.prNumber,
    1,
  );
  assert.equal(f.linear.issues.get(task.id)?.state, "In Review");
  await f.machine.tick(7_000);
  assert.deepEqual(f.github.cleanups, [1], "completed cleanup is not repeated");
});

test("Linear Ready hands ordinary and human-reviewed work to merge without local approval records", async (t) => {
  for (const labels of [[], ["needs-human"]]) {
    await t.test(
      labels.length ? "human review" : "ordinary review",
      async (t) => {
        const task = issue(1, {
          state: "Ready to merge",
          labels,
          prUrls: [pr(1).url],
        });
        const f = await fixture(t, [task]);
        f.config.repositories[0].auto_merge = true;
        f.github.prs.set(1, pr(1));
        await f.machine.tick(1_000);
        await until(() => f.codex.runs.length === 1);
        assert.equal(f.store.jobs()[0].role, "merge");
        f.codex.runs[0].finish({
          outcome: "completed",
          result: {
            decision: "done",
            summary: "Merge the Ready candidate.",
            issueIds: [task.id],
          },
        });
        await f.machine.drain();
        // Metadata changes do not invalidate the Linear handoff or planned order.
        f.linear.issues.get(task.id)!.updatedAt = "2026-11-07T01:00:00Z";
        f.github.prs.get(1)!.updatedAt = "2026-11-07T01:00:00Z";
        await f.machine.tick(3_000);
        assert.deepEqual(f.github.merges, [1]);
        assert.equal(f.codex.runs.length, 1);
        assert.deepEqual(f.linear.updates, []);
      },
    );
  }
});

test("Ready conflicts return to the original Lead with the completed human gate removed", async (t) => {
  const task = issue(1, {
    state: "Ready to merge",
    labels: ["needs-human", "Feature"],
    prUrls: [pr(1).url],
  });
  const f = await fixture(t, [task]);
  f.config.repositories[0].auto_merge = true;
  const previous = savedJob(task, "execution", {
    threadId: "original-lead",
    workspace: {
      path: f.config.repositories[0].path,
      branch: "symphony/eng-1",
      baseline: "base",
    },
    prNumber: 1,
  });
  f.store.save(previous);
  f.github.prs.set(1, pr(1, { mergeable: "CONFLICTING" }));
  await f.machine.tick(1_000);
  await f.machine.flush();
  assert.equal(f.linear.issues.get(task.id)!.state, "Todo");
  assert.deepEqual(f.linear.issues.get(task.id)!.labels, ["Feature"]);
  assert.match(f.linear.comments[0].body, /Lead must resolve conflicts/);
  assert.deepEqual(f.github.merges, []);
  await f.machine.tick(3_000);
  await until(() => f.codex.runs.length === 1);
  assert.equal(f.codex.runs[0].input.threadId, "original-lead");
});

test("execution observes unfinished and blocked Linear work without marking it delivered", async (t) => {
  for (const scenario of [
    { name: "unfinished", state: "In Progress", labels: [], status: "waiting" },
    { name: "blocked", state: "Blocked", labels: [], status: "blocked" },
    {
      name: "needs human",
      state: "In Progress",
      labels: ["needs-human"],
      status: "blocked",
    },
  ]) {
    await t.test(scenario.name, async (t) => {
      const task = issue(1);
      const f = await fixture(t, [task]);
      await f.machine.tick(1_000);
      await until(() => f.codex.runs.length === 1);
      const original = f.store.jobs()[0];
      const latest = f.linear.issues.get(task.id)!;
      latest.state = scenario.state;
      latest.labels = scenario.labels;
      f.codex.runs[0].finish({
        outcome: "completed",
        text: "Work remains; see the Linear workpad.",
      });
      await f.machine.drain();
      assert.equal(f.store.jobs()[0].status, scenario.status);
      assert.equal(latest.state, scenario.state);
      assert.deepEqual(latest.labels, scenario.labels);
      assert.deepEqual(f.linear.updates, []);
      assert.deepEqual(f.linear.comments, []);
      await f.machine.tick(3_000);
      if (scenario.status === "waiting") {
        await until(() => f.codex.runs.length === 2);
        assert.equal(f.codex.runs[1].input.threadId, original.threadId);
        assert.deepEqual(f.store.jobs()[0].workspace, original.workspace);
      } else {
        assert.equal(f.codex.runs.length, 1);
      }
    });
  }
});

test("execution failure moves the ticket to Blocked and Todo resumes the same thread and worktree", async (t) => {
  const task = issue(1);
  const f = await fixture(t, [task]);
  await f.machine.tick(1_000);
  await until(() => f.codex.runs.length === 1);
  const original = f.store.jobs()[0];
  f.codex.runs[0].finish({
    outcome: "failed",
    error: "Inference failed before a delivery report.",
  });
  await f.machine.drain();
  assert.equal(f.store.jobs()[0].status, "blocked");
  assert.match(f.store.jobs()[0].summary!, /Inference failed/);
  assert.equal(f.linear.issues.get(task.id)!.state, "Blocked");
  assert.match(
    f.linear.comments[0].body,
    /Execution stopped.*cause unknown.*Todo/,
  );
  assert.doesNotMatch(f.linear.comments[0].body, /Inference failed/);
  await f.machine.tick(3_000);
  assert.equal(f.codex.runs.length, 1);
  await f.linear.updateIssue(task.id, { state: "Todo" });
  await f.machine.tick(5_000);
  await until(() => f.codex.runs.length === 2);
  assert.equal(f.codex.runs[1].input.threadId, original.threadId);
  assert.deepEqual(f.store.jobs()[0].workspace, original.workspace);
  assert.equal(f.github.prepares.length, 1);
});

test("new-session is consumed once after saving a fresh thread and preserves the worktree and PR", async (t) => {
  const task = issue(1, {
    state: "Blocked",
    labels: ["bug", "new-session", "needs-human"],
  });
  const f = await fixture(t, [task]);
  const workspace = await f.github.prepare(task.identifier);
  f.github.prs.set(1, pr(1));
  f.store.save(
    savedJob(task, "execution", {
      status: "blocked",
      threadId: "old-lead",
      workspace,
      prNumber: 1,
    }),
  );
  await f.machine.tick(1_000);
  await f.linear.updateIssue(task.id, { state: "Todo" });
  await f.machine.tick(3_000);
  assert.equal(f.codex.runs.length, 0);
  await f.linear.updateIssue(task.id, { removeLabels: ["needs-human"] });
  await f.machine.tick(5_000);
  await until(() => f.codex.runs.length === 1);
  assert.equal(f.codex.runs[0].input.threadId, undefined);
  const fresh = f.store.jobs()[0];
  assert.notEqual(fresh.threadId, "old-lead");
  await f.machine.tick(6_000);
  assert.deepEqual(f.linear.issues.get(task.id)!.labels, ["bug"]);
  f.codex.runs[0].finish({ outcome: "interrupted" });
  await f.machine.drain();
  f.restart();
  await f.machine.tick(7_000);
  await until(() => f.codex.runs.length === 2);
  assert.equal(f.codex.runs[1].input.threadId, fresh.threadId);
  assert.deepEqual(f.store.jobs()[0].workspace, workspace);
  assert.equal(f.store.jobs()[0].prNumber, 1);
  assert.equal(f.github.prepares.length, 1);
});

test("shared Codex auth waits for Resume without blocking tickets, then resumes the saved thread", async (t) => {
  const task = issue(1);
  const f = await fixture(t, [task]);
  const reload = t.mock.method(f.codex, "reloadAuthentication");
  await f.machine.tick(1_000);
  await until(() => f.codex.runs.length === 1);
  const original = f.store.jobs()[0];
  f.codex.runs[0].finish({ outcome: "failed", failure: "auth" });
  await f.machine.drain();
  await f.machine.tick(3_000);
  assert.equal(f.machine.dashboard().auth?.service, "Codex");
  assert.equal(f.linear.issues.get(task.id)!.state, "In Progress");
  assert.equal(f.codex.runs.length, 1);
  assert.equal(reload.mock.callCount(), 0);
  f.machine.setPaused("all", false);
  await f.machine.tick(5_000);
  await until(() => f.codex.runs.length === 2);
  assert.equal(reload.mock.callCount(), 1);
  assert.equal(f.machine.dashboard().auth, undefined);
  assert.equal(f.codex.runs[1].input.threadId, original.threadId);
  assert.deepEqual(f.linear.updates, []);
});

test("GitHub auth pauses the affected repository while other projects can dispatch", async (t) => {
  const task = issue(1);
  const other = { id: "other", team: "Other", project: "Other Project" };
  const f = await fixture(
    t,
    [task, issue(2, { team: other.team, project: other.project })],
    [other],
  );
  const health = f.github.masterHealth.bind(f.github);
  let authorized = false;
  t.mock.method(f.github, "masterHealth", async () => {
    if (!authorized) throw new SharedAuthError("GitHub");
    return health();
  });
  await f.machine.tick(1_000);
  await until(() => f.codex.runs.length === 1);
  assert.equal(f.codex.runs[0].input.title, "ENG-2 · Lead");
  assert.equal(f.machine.dashboard().projects[0].auth?.service, "GitHub");
  assert.equal(f.linear.issues.get(task.id)!.state, "Todo");
  authorized = true;
  f.store.setPaused("demo", false);
  await f.machine.tick(3_000);
  await until(() => f.codex.runs.length === 2);
  assert.equal(f.codex.runs[1].input.title, "ENG-1 · Lead");
  assert.equal(f.machine.dashboard().projects[0].auth, undefined);
});

test("an evidenced transient agent failure retries once after a polling interval", async (t) => {
  const task = issue(1);
  const f = await fixture(t, [task]);
  const now = Date.now();
  await f.machine.tick(now);
  await until(() => f.codex.runs.length === 1);
  const original = f.store.jobs()[0];
  f.codex.runs[0].finish({ outcome: "failed", failure: "transient" });
  await f.machine.drain();
  assert.equal(f.linear.issues.get(task.id)!.state, "In Progress");
  await f.machine.tick(now + 500);
  assert.equal(f.codex.runs.length, 1);
  await f.machine.tick(Date.now() + 1_000);
  await until(() => f.codex.runs.length === 2);
  assert.equal(f.codex.runs[1].input.threadId, original.threadId);
  f.codex.runs[1].finish({ outcome: "failed", failure: "transient" });
  await f.machine.drain();
  assert.equal(f.linear.issues.get(task.id)!.state, "Blocked");
  assert.match(f.linear.comments[0].body, /failed again after one retry/);
});

test("startup recovery resumes a review interrupted before its unchanged fingerprint completed", async (t) => {
  const task = issue(1, { state: "In Review", prUrls: [pr(1).url] });
  const f = await fixture(t, [task]);
  f.github.prs.set(1, pr(1));
  const old = savedJob(task, "review", {
    status: "running",
    threadId: "interrupted-review-thread",
    prNumber: 1,
    head: "head-1",
    fingerprint: `head-1:${pr(1).updatedAt}:${task.updatedAt}`,
  });
  f.store.save(old);
  f.restart();
  await f.machine.tick(1_000);
  await until(() => f.codex.runs.length === 1);
  assert.equal(f.store.jobs().length, 1);
  assert.equal(f.store.jobs()[0].id, old.id);
  assert.equal(f.codex.runs[0].input.threadId, "interrupted-review-thread");
  assert.equal(f.store.jobs()[0].status, "running");
});

test("merge planning shares its repository review capacity while other repositories review independently", async (t) => {
  const candidate = issue(1, { state: "Ready to merge", prUrls: [pr(1).url] });
  const waitingReview = issue(2, { state: "In Review", prUrls: [pr(2).url] });
  const otherPr = pr(3, { url: "https://github.com/demo/other/pull/3" });
  const otherReview = issue(3, {
    team: "Other",
    project: "Other Project",
    state: "In Review",
    prUrls: [otherPr.url],
  });
  const f = await fixture(
    t,
    [candidate, waitingReview, otherReview],
    [{ id: "other", team: "Other", project: "Other Project" }],
  );
  f.config.repositories[0].auto_merge = true;
  f.github.prs.set(1, pr(1));
  f.github.prs.set(2, pr(2));
  f.githubFor("other").prs.set(3, otherPr);
  f.store.save(
    savedJob(candidate, "review", {
      prNumber: 1,
      reviewedHead: "head-1",
      fingerprint: `head-1:${pr(1).updatedAt}:${candidate.updatedAt}:context-1`,
    }),
  );
  f.store.set("merge:demo:issue-1", {
    issueId: candidate.id,
    pr: 1,
    head: "head-1",
    summary: "Approved.",
    updatedAt: candidate.updatedAt,
    prUpdatedAt: pr(1).updatedAt,
    reviewFingerprint: "context-1",
  });
  await f.machine.tick(1_000);
  await until(() => f.codex.runs.length === 2);
  assert.equal(f.machine.activeCount, 2);
  assert.deepEqual(
    f.store
      .jobs()
      .filter((job) => job.status === "running")
      .map((job) => ({ repo: job.repo, role: job.role })),
    [
      { repo: "demo", role: "merge" },
      { repo: "other", role: "review" },
    ],
  );
  assert.ok(
    !f.store.jobs().some((job) => job.issueId === waitingReview.id),
    "the planner fills only its own repository's review slot",
  );
});

test("a pending merge planner is not duplicated on later polls when spare review capacity exists", async (t) => {
  const candidate = issue(1, { state: "Ready to merge", prUrls: [pr(1).url] });
  const f = await fixture(t, [candidate]);
  f.config.repositories[0].auto_merge = true;
  f.config.repositories[0].concurrency.reviews = 2;
  f.github.prs.set(1, pr(1));
  f.store.save(
    savedJob(candidate, "review", {
      prNumber: 1,
      reviewedHead: "head-1",
      fingerprint: `head-1:${pr(1).updatedAt}:${candidate.updatedAt}:context-1`,
    }),
  );
  f.store.set("merge:demo:issue-1", {
    issueId: candidate.id,
    pr: 1,
    head: "head-1",
    summary: "Approved.",
    updatedAt: candidate.updatedAt,
    prUpdatedAt: pr(1).updatedAt,
    reviewFingerprint: "context-1",
  });
  await f.machine.tick(1_000);
  await until(() => f.codex.runs.length === 1);
  await f.machine.tick(3_000);
  assert.equal(f.codex.runs.length, 1);
  assert.equal(f.store.jobs().filter((job) => job.role === "merge").length, 1);
  assert.equal(f.codex.runs[0].input.signal?.aborted, false);
});

function imageNode(signature: string, path = "photo") {
  const src = `https://uploads.linear.app/team/issue/${path}?size=2&signature=${signature}#section`;
  return `<linear-image quality="preview">${JSON.stringify({ type: "image", attrs: { src, alt: "Grid" } })}</linear-image>`;
}

test("only the Linear image source signature is volatile", () => {
  const preview = imageNode("one")
    .replace("size=2&", "")
    .replace("#section", "");
  assert.equal(
    reviewDescription(preview),
    reviewDescription(preview.replace("signature=one", "signature=two")),
  );
  for (const text of [
    preview.replace("linear.app", "linear.app.example"),
    preview.replace("https:", "http:"),
    preview.replace("signature=one", "signature=one&signature=other"),
    preview.replace('"image"', '"file"'),
    preview.replace('"Grid"', '"signature=one"'),
    "https://uploads.linear.app/team/issue/photo?signature=one",
    preview.replace("attrs", "broken{"),
  ]) {
    assert.notEqual(
      reviewDescription(text),
      reviewDescription(text.replaceAll("signature=one", "signature=two")),
    );
  }
});

test("literal markup in alt text survives rotation and remains reviewable", () => {
  for (const alt of ["Items < 5", 'Grid "A" </linear-image>']) {
    const withAlt = (signature: string, label: string) =>
      imageNode(signature).replace('"Grid"', JSON.stringify(label));
    const before = reviewDescription(withAlt("first", alt));
    assert.equal(before, reviewDescription(withAlt("next", alt)));
    assert.notEqual(before, reviewDescription(withAlt("next", alt + "!")));
  }
});

test("a signature refresh during review preserves the verdict and prevents a duplicate poll after restart", async (t) => {
  for (const decision of ["ready_to_merge", "needs_changes"] as const) {
    const task = issue(1, {
      description: imageNode("first"),
      state: "In Review",
      prUrls: [pr(1).url],
    });
    const f = await fixture(t, [task]);
    f.github.prs.set(1, pr(1));
    await f.machine.tick(1000);
    await until(() => f.codex.runs.length === 1);
    const latest = f.linear.issues.get(task.id)!;
    latest.description = imageNode("second");
    f.github.reviews.push(postedReview(f.codex.runs[0].input, decision));
    f.codex.runs[0].finish({
      outcome: "completed",
      result: { decision, summary: "reviewed", prNumber: 1 },
    });
    await f.machine.drain();
    assert.equal(
      latest.state,
      decision === "ready_to_merge" ? "Ready to merge" : "Todo",
    );
    assert.equal(latest.description, imageNode("second"));
    if (decision === "needs_changes") continue;
    const job = f.store.jobs()[0];
    assert.ok(!job.fingerprint?.includes("signature=second"));
    latest.state = "In Review";
    latest.description = imageNode("third");
    f.restart();
    await f.machine.tick(3000);
    assert.equal(f.codex.runs.length, 1);
  }
});

test("a legacy signed retry reuses its posted review after rotation and restart", async (t) => {
  const { f, task } = await retryReviewFixture(t);
  const first = f.agy.runs[0];
  f.github.reviews.push(postedReview(first.input));
  first.finish(reviewPermissionDenied);
  await f.machine.drain();
  const job = f.store.jobs()[0];
  const previous = JSON.parse(job.fingerprint!);
  previous[2] = imageNode("old");
  job.fingerprint = JSON.stringify(previous);
  f.store.save(job);
  f.restart();
  f.linear.issues.get(task.id)!.description = imageNode("new");
  await f.machine.tick(3000);
  await until(() => f.agy.runs.length === 2);
  const { input, finish } = f.agy.runs[1];
  assert.equal(input.reviewPosted, true);
  assert.ok(input.prompt.includes(job.reviewAttempt!));
  finish({
    outcome: "completed",
    result: { decision: "ready_to_merge", summary: "posted", prNumber: 1 },
  });
  await f.machine.drain();
  assert.equal(f.linear.issues.get(task.id)?.state, "Ready to merge");
});

test("real edits alongside signature rotation invalidate in-flight reviews", async (t) => {
  const photo = imageNode("new"),
    other = imageNode("new", "other");
  for (const changed of [
    "new requirement" + photo + other,
    other + photo,
    photo + imageNode("new", "replacement"),
    photo.replace("Grid", "List") + other,
    photo.replace("size=2", "size=3") + other,
    photo.replace("linear.app", "linear.app.example") + other,
  ]) {
    const task = issue(1, {
      state: "In Review",
      prUrls: [pr(1).url],
      description: imageNode("old") + imageNode("old", "other"),
    });
    const f = await fixture(t, [task]);
    f.github.prs.set(1, pr(1));
    await f.machine.tick(1000);
    await until(() => f.codex.runs.length === 1);
    f.linear.issues.get(task.id)!.description = changed;
    f.codex.runs[0].finish({
      outcome: "completed",
      result: { decision: "ready_to_merge", summary: "stale", prNumber: 1 },
    });
    await f.machine.drain();
    assert.equal(f.linear.issues.get(task.id)?.state, "In Review");
    assert.equal(f.store.jobs()[0].reviewedHead, undefined);
  }
});

test("image rotation never waives head, CI or Linear state checks", async (t) => {
  for (const change of ["head", "CI", "state"]) {
    const task = issue(1, {
      state: "In Review",
      prUrls: [pr(1).url],
      description: imageNode("old"),
    });
    const f = await fixture(t, [task]);
    f.github.prs.set(1, pr(1));
    await f.machine.tick(1000);
    await until(() => f.codex.runs.length === 1);
    const latest = f.linear.issues.get(task.id)!;
    latest.description = imageNode("new");
    if (change === "head") f.github.prs.set(1, pr(1, { head: "new" }));
    if (change === "CI") f.github.prs.set(1, pr(1, { checks: "failure" }));
    if (change === "state") latest.state = "Blocked";
    f.codex.runs[0].finish({
      outcome: "completed",
      result: { decision: "ready_to_merge", summary: "stale", prNumber: 1 },
    });
    await f.machine.drain();
    assert.equal(latest.state, change === "state" ? "Blocked" : "In Review");
    assert.equal(f.store.jobs()[0].reviewedHead, undefined);
  }
});

test("Codex cannot promote a completed review without publication on this head and attempt", async (t) => {
  for (const evidence of [
    "missing",
    "old head",
    "old attempt",
    "different decision",
  ]) {
    const task = issue(1, { state: "In Review", prUrls: [pr(1).url] });
    const f = await fixture(t, [task]);
    f.github.prs.set(1, pr(1));
    await f.machine.tick(1000);
    await until(() => f.codex.runs.length === 1);
    const run = f.codex.runs[0];
    const review = postedReview(
      run.input,
      evidence === "different decision" ? "needs_changes" : "ready_to_merge",
    );
    if (evidence === "old head") review.commitId = "old";
    if (evidence === "old attempt")
      review.body = "[symphony-review old ready_to_merge]";
    if (evidence !== "missing") f.github.reviews.push(review);
    run.finish({
      outcome: "completed",
      result: { decision: "ready_to_merge", summary: "reviewed", prNumber: 1 },
    });
    await f.machine.drain();
    assert.equal(f.linear.issues.get(task.id)?.state, "Blocked");
    assert.equal(f.store.jobs()[0].reviewedHead, undefined);
    assert.match(f.linear.comments[0].body, /Missing GitHub COMMENT review/);
  }
});

test("independent PR review promotes a delivery with a legacy label to the configured ready state without reviewing its own transition again", async (t) => {
  const task = issue(1, {
    state: "In Review",
    labels: ["Symphony mode/Direct"],
    prUrls: [pr(1).url],
  });
  const f = await fixture(t, [task]);
  f.config.repositories[0].states.ready_to_merge = "Merge queue";
  f.github.prs.set(1, pr(1));
  await f.machine.tick(1_000);
  await until(() => f.codex.runs.length === 1);
  const prompt = f.codex.runs[0].input.prompt;
  assert.match(prompt, /independent Code Reviewer/);
  assert.match(prompt, /First independent PR review/);
  assert.match(prompt, /設計風險檢查/);
  assert.match(prompt, /測試取捨/);
  assert.match(prompt, /GitHub PR/);
  f.github.reviews.push(postedReview(f.codex.runs[0].input));
  f.codex.runs[0].finish({
    outcome: "completed",
    result: {
      decision: "ready_to_merge",
      summary: "PR review and delivery evidence passed.",
      prNumber: 1,
    },
  });
  await f.machine.drain();
  assert.equal(f.linear.issues.get(task.id)!.state, "Merge queue");
  assert.equal(f.store.jobs()[0].reviewedHead, "head-1");
  await f.machine.tick(3_000);
  assert.equal(f.codex.runs.length, 1);
});

test("same-head Lead PR dispositions resume incremental review after findings return Todo", async (t) => {
  const task = issue(1, { state: "In Review", prUrls: [pr(1).url] });
  const f = await fixture(t, [task]);
  f.github.prs.set(1, pr(1));
  await f.machine.tick(1_000);
  await until(() => f.codex.runs.length === 1);
  f.github.reviews.push(postedReview(f.codex.runs[0].input, "needs_changes"));
  f.codex.runs[0].finish({
    outcome: "completed",
    result: {
      decision: "needs_changes",
      summary:
        "Resolve findings in https://github.com/demo/repo/pull/1#discussion_r1",
      prNumber: 1,
    },
  });
  await f.machine.drain();
  assert.equal(f.linear.issues.get(task.id)!.state, "Todo");
  f.github.reviewFingerprints.set(1, "lead-rejected-with-evidence");
  f.linear.issues.get(task.id)!.state = "In Review";
  await f.machine.tick(3_000);
  await until(() => f.codex.runs.length === 2);
  assert.equal(f.codex.runs[1].input.threadId, "thread-1");
  const prompt = f.codex.runs[1].input.prompt;
  assert.match(
    prompt,
    /Incremental re-review.*Last completed review head: head-1/,
  );
  assert.match(prompt, /If the head is unchanged/);
  assert.match(prompt, /設計風險檢查.*within this round's scope/);
  assert.match(prompt, /unchanged and unaffected by the new diff/);
  assert.match(prompt, /reasoned Lead disposition/);
  f.github.reviews.push(postedReview(f.codex.runs[1].input));
  f.codex.runs[1].finish({
    outcome: "completed",
    result: {
      decision: "ready_to_merge",
      summary: "Lead disposition recorded on PR; required evidence passed.",
      prNumber: 1,
    },
  });
  await f.machine.drain();
  assert.equal(f.linear.issues.get(task.id)!.state, "Ready to merge");
});

test("pending PR CI waits in Review without dispatching an agent or marking the ticket Blocked", async (t) => {
  const task = issue(1, { state: "In Review", prUrls: [pr(1).url] });
  const f = await fixture(t, [task]);
  f.github.prs.set(1, pr(1, { checks: "pending" }));
  await f.machine.tick(1_000);
  await f.machine.tick(3_000);
  assert.equal(f.codex.runs.length, 0);
  assert.equal(f.linear.issues.get(task.id)!.state, "In Review");
  assert.deepEqual(f.linear.updates, []);
  f.github.prs.get(1)!.checks = "success";
  await f.machine.tick(5_000);
  await until(() => f.codex.runs.length === 1);
});

test("required human review holds In Review while failed review can be requeued to the same reviewer", async (t) => {
  for (const human of [true, false]) {
    await t.test(human ? "human review" : "technical failure", async (t) => {
      const task = issue(1, { state: "In Review", prUrls: [pr(1).url] });
      const f = await fixture(t, [task]);
      f.github.prs.set(1, pr(1));
      await f.machine.tick(1_000);
      await until(() => f.codex.runs.length === 1);
      const original = f.store.jobs()[0];
      if (human)
        f.github.reviews.push(
          postedReview(f.codex.runs[0].input, "needs_human"),
        );
      f.codex.runs[0].finish(
        human
          ? {
              outcome: "completed",
              result: {
                decision: "needs_human",
                summary:
                  "Lead requires owner review of permission changes; see PR #1.",
                prNumber: 1,
              },
            }
          : { outcome: "failed", error: "GitHub tool unavailable" },
      );
      await f.machine.drain();
      assert.equal(
        f.linear.issues.get(task.id)!.state,
        human ? "In Review" : "Blocked",
      );
      assert.equal(
        f.linear.issues.get(task.id)!.labels.includes("needs-human"),
        human,
      );
      await f.machine.tick(3_000);
      assert.equal(f.codex.runs.length, 1);
      if (!human) {
        assert.match(
          f.linear.comments[0].body,
          /Independent review stopped.*In Review/,
        );
        await f.linear.updateIssue(task.id, { state: "In Review" });
        await f.machine.tick(5_000);
        await until(() => f.codex.runs.length === 2);
        assert.equal(f.codex.runs[1].input.threadId, original.threadId);
        assert.equal(
          f.codex.runs[1].input.title,
          `${task.identifier} · Review`,
        );
      }
    });
  }
});

test("an agent's existing Ready handoff is respected after review completion", async (t) => {
  const task = issue(1, { state: "In Review", prUrls: [pr(1).url] });
  const f = await fixture(t, [task]);
  f.config.repositories[0].auto_merge = true;
  f.github.prs.set(1, pr(1));
  await f.machine.tick(1_000);
  await until(() => f.codex.runs.length === 1);
  await f.linear.updateIssue(task.id, { state: "Ready to merge" });
  f.codex.runs[0].finish({
    outcome: "completed",
    result: {
      decision: "ready_to_merge",
      summary: "Reviewed head-1.",
      prNumber: 1,
    },
  });
  await f.machine.drain();
  await f.machine.tick(1_861_000);
  await until(() => f.codex.runs.length === 2);
  assert.equal(f.store.jobs().filter((j) => j.role === "review").length, 1);
  assert.equal(
    f.store.jobs().find((j) => j.status === "running")!.role,
    "merge",
  );
  assert.equal(f.linear.issues.get(task.id)!.state, "Ready to merge");
});

test("a PR head changed during merge planning returns to Lead verification", async (t) => {
  const task = issue(1, { state: "Ready to merge", prUrls: [pr(1).url] });
  const f = await fixture(t, [task]);
  f.config.repositories[0].auto_merge = true;
  f.github.prs.set(1, pr(1));
  await f.machine.tick(1_000);
  await until(() => f.codex.runs.length === 1);
  f.github.prs.get(1)!.head = "head-2";
  f.github.prs.get(1)!.checks = "pending";
  f.codex.runs[0].finish({
    outcome: "completed",
    result: { decision: "done", summary: "Merge first.", issueIds: [task.id] },
  });
  await f.machine.drain();
  await f.machine.tick(3_000);
  await f.machine.flush();
  assert.deepEqual(f.github.merges, []);
  assert.equal(f.codex.runs.length, 1);
  assert.equal(f.linear.issues.get(task.id)!.state, "Todo");
  assert.match(f.linear.comments[0].body, /head changed after merge planning/);
});

test("resolved external review blockers resume on returning to In Review", async (t) => {
  const task = issue(1, { state: "In Review", prUrls: [pr(1).url] });
  const f = await fixture(t, [task]);
  f.github.prs.set(1, pr(1));
  await f.machine.tick(1_000);
  await until(() => f.codex.runs.length === 1);
  f.codex.runs[0].finish({
    outcome: "completed",
    result: {
      decision: "blocked",
      summary: "External evidence unavailable.",
      prNumber: 1,
    },
  });
  await f.machine.drain();
  assert.equal(f.linear.issues.get(task.id)!.state, "Blocked");
  await f.linear.comment(
    task.id,
    "External prerequisite restored; resume review.",
  );
  await f.linear.updateIssue(task.id, { state: "In Review" });
  await f.machine.tick(3_000);
  await until(() => f.codex.runs.length === 2);
  assert.equal(f.codex.runs[1].input.threadId, "thread-1");
});

test("Ready waits for current CI and honors no-auto-pickup", async (t) => {
  const task = issue(1, { state: "Ready to merge", prUrls: [pr(1).url] });
  const f = await fixture(t, [task]);
  f.config.repositories[0].auto_merge = true;
  f.github.prs.set(1, pr(1, { checks: "pending" }));
  await f.machine.tick(1_000);
  await f.machine.tick(3_000);
  assert.equal(f.codex.runs.length, 0);
  assert.deepEqual(f.linear.updates, []);
  f.github.prs.get(1)!.checks = "success";
  f.linear.issues.get(task.id)!.labels = ["needs-human", "no-auto-pickup"];
  await f.machine.tick(5_000);
  assert.equal(f.codex.runs.length, 0);
  assert.deepEqual(f.github.merges, []);
});

test("a no-PR CI incident already completed in Linear is observed locally", async (t) => {
  const incident = issue(70, { title: "[CI repair] demo target" });
  const f = await fixture(t, [incident]);
  f.store.set("repair:demo", incident.id);
  await f.machine.tick(1000);
  await until(() => f.codex.runs.length === 1);
  // The owner may resolve an incident while the skill is investigating it.
  f.linear.issues.get(incident.id)!.state = "Done";
  f.codex.runs[0].finish({
    outcome: "completed",
    text: "The transient job retry passed on current target; the evidence and completion are recorded on Linear.",
  });
  await until(() => f.machine.activeCount === 0);
  await f.machine.flush();
  assert.equal(f.linear.issues.get(incident.id)!.state, "Done");
  assert.equal(f.store.jobs()[0].status, "done");
  assert.equal(f.store.jobs()[0].prNumber, undefined);
  assert.equal(f.store.get(`no_pr:${incident.id}`), undefined);
  assert.deepEqual(f.linear.updates, []);
  assert.deepEqual(f.github.merges, []);
  assert.deepEqual(
    f.github.cleanups,
    [],
    "unmerged diagnostic workspace is retained",
  );
});

test("reloaded polling and maintenance intervals affect the next scheduling round", async (t) => {
  const f = await fixture(t);
  let polls = 0;
  const list = f.linear.listIssues.bind(f.linear);
  f.linear.listIssues = async (filter) => {
    polls++;
    return list(filter);
  };
  await f.machine.tick(1000);
  const before = polls;
  f.store.set("maintenance_next:demo", 1000 + 24 * 3600000);
  const next = structuredClone(f.config);
  next.polling.linear_seconds = 2;
  next.maintenance.interval_hours = 2;
  f.machine.reload(next);
  await f.machine.tick(1001);
  assert.ok(polls > before, "old poll deadline is replaced on reload");
  assert.equal(f.store.get("maintenance_next:demo"), 1000 + 2 * 3600000);
});

test("repository poll failures back off without dashboard bypass, survive reload, and reset after success", async (t) => {
  const f = await fixture(t);
  f.config.polling.linear_seconds = 60;
  f.config.polling.master_ci_seconds = 60;
  let attempts = 0;
  let unavailable = true;
  let linearReads = 0;
  const list = f.linear.listIssues.bind(f.linear);
  f.linear.listIssues = async (filter) => {
    linearReads++;
    return list(filter);
  };
  f.github.masterHealth = async () => {
    attempts++;
    if (unavailable) throw new Error("upstream unavailable");
    return { sha: "master-sha", status: "success" };
  };
  let now = 1_000;
  for (let failure = 1; failure <= 5; failure++) {
    await f.machine.tick(now);
    assert.equal(attempts, failure);
    assert.equal(
      linearReads,
      0,
      "dashboard must respect the repository cooldown",
    );
    const details = f.logs.findLast((log) => log.event === "poll_error")!
      .details as { failures: number; retryAt: string; retryInMs: number };
    assert.equal(details.failures, failure);
    const minimum = Math.min(60_000 * 2 ** failure, 900_000);
    assert.ok(
      details.retryInMs >= minimum &&
        details.retryInMs <= Math.min(minimum * 2, 900_000),
    );
    now = Date.parse(details.retryAt);
    if (failure === 1) f.machine.reload(structuredClone(f.config));
    await f.machine.tick(now - 1);
    assert.equal(attempts, failure);
  }
  unavailable = false;
  await f.machine.tick(now);
  assert.equal(attempts, 6);
  assert.ok(linearReads > 0);
  unavailable = true;
  await f.machine.tick(now + 60_000);
  const reset = f.logs.findLast((log) => log.event === "poll_error")!
    .details as { failures: number };
  assert.equal(reset.failures, 1);
});

test("failed outbox synchronization backs off instead of writing on every runner tick", async (t) => {
  const task = issue(1, { labels: ["no-auto-pickup"] });
  const f = await fixture(t, [task]);
  f.store.set("outbox", [
    { id: "change-1", issueId: task.id, state: "Blocked" },
  ]);
  let attempts = 0;
  const update = f.linear.updateIssue.bind(f.linear);
  f.linear.updateIssue = async (id, patch) => {
    attempts++;
    if (attempts <= 2) throw new Error("Linear temporarily unavailable: 502");
    return update(id, patch);
  };
  let now = 1_000;
  for (let failure = 1; failure <= 2; failure++) {
    await f.machine.tick(now);
    const details = f.logs.findLast((log) => log.event === "sync_error")!
      .details as { failures: number; retryAt: string };
    assert.equal(details.failures, failure);
    now = Date.parse(details.retryAt);
    await f.machine.tick(now - 1);
    assert.equal(attempts, failure);
    assert.equal(f.store.get<unknown[]>("outbox")!.length, 1);
  }
  await f.machine.tick(now);
  assert.equal(attempts, 3);
  assert.deepEqual(f.store.get("outbox"), []);
  assert.equal(f.linear.issues.get(task.id)!.state, "Blocked");
});

const neon = {
  provider: "antigravity",
  model: "gemini-4-neon-high",
  reasoning: "high",
} as const;

test("Antigravity review applies the pinned smoke rule and preserves unrelated findings", async (t) => {
  const rule = "verify — require smoke evidence";
  for (const scenario of [
    { override: undefined, defect: false, expected: "Ready to merge" },
    { override: undefined, defect: true, expected: "Todo" },
    { override: rule, defect: false, expected: "Todo" },
  ]) {
    const task = issue(1, { state: "In Review", prUrls: [pr(1).url] });
    const f = await fixture(t, [task]);
    f.config.repositories[0].agents = { review: neon };
    f.github.prs.set(1, pr(1));
    t.mock.method(f.github, "workflowOverride", async (head: string) => {
      assert.equal(head, pr(1).head);
      return scenario.override;
    });
    await f.machine.tick(1000);
    await until(() => f.agy.runs.length === 1);
    const { input, finish } = f.agy.runs[0];
    // The fixture PR lacks smoke evidence. The simulated reviewer uses the
    // delivered rule, never a local checkout or the fixture's expected state.
    const missingSmoke = input.prompt.includes(rule);
    if (!missingSmoke)
      assert.match(input.prompt, /沒有 WORKFLOW-OVERRIDE.md。不要嘗試讀取/);
    const decision =
      scenario.defect || missingSmoke ? "needs_changes" : "ready_to_merge";
    const review = postedReview(input);
    review.body = review.body.replace("ready_to_merge", decision);
    f.github.reviews.push(review);
    finish({
      outcome: "completed",
      result: { decision, summary: "reviewed", prNumber: 1 },
    });
    await f.machine.drain();
    assert.equal(f.linear.issues.get(task.id)?.state, scenario.expected);
  }
});

test("a temporary override lookup failure waits for one review retry without dispatching", async (t) => {
  const task = issue(1, { state: "In Review", prUrls: [pr(1).url] });
  const f = await fixture(t, [task]);
  f.config.repositories[0].agents = { review: neon };
  f.github.prs.set(1, pr(1));
  const lookup = t.mock.method(f.github, "workflowOverride", async () => {
    throw new Error("gh api failed: HTTP 503");
  });
  await f.machine.tick(Date.now());
  await f.machine.drain();
  assert.equal(f.linear.issues.get(task.id)?.state, "In Review");
  await f.machine.tick(Date.now() + 1000);
  await f.machine.drain();
  assert.equal(lookup.mock.callCount(), 2);
  assert.equal(f.agy.runs.length, 0);
  assert.equal(f.linear.issues.get(task.id)?.state, "Blocked");
});

test("project review uses Neon, preserves its session after reconfiguration and checks the current PR head", async (t) => {
  const task = issue(1, { state: "In Review", prUrls: [pr(1).url] });
  const f = await fixture(t, [task]);
  const repo = f.config.repositories[0];
  f.config.antigravity = {
    command: "/opt/owner's bin/agy",
    linear_mcp_server: "linear",
  };
  repo.agents = { review: neon };
  f.github.prs.set(1, pr(1));
  await f.machine.tick(1000);
  await until(() => f.agy.runs.length === 1);
  const { input, finish } = f.agy.runs[0];
  assert.equal(input.role, "review");
  assert.equal(input.model, neon.model);
  assert.equal(input.reasoning, neon.reasoning);
  assert.match(input.prompt, /expected head head-1/);
  assert.ok(input.prompt.includes("--repo " + repo.github));
  assert.equal(input.workflowPath, f.config.codex.workflow);
  const ticket = f.machine.dashboard().projects[0].tickets[0];
  assert.equal(ticket.provider, "antigravity");
  assert.equal(
    ticket.resumeCommand,
    `cd -- ${repo.path} && '/opt/owner'"'"'s bin/agy' --conversation thread-1`,
  );
  finish({ outcome: "interrupted" });
  await f.machine.drain();
  repo.agents = undefined;
  f.restart();
  await f.machine.tick(3000);
  await until(() => f.agy.runs.length === 2);
  assert.equal(f.agy.runs[1].input.threadId, "thread-1");
  assert.equal(f.codex.runs.length, 0);
  f.github.prs.set(1, pr(1, { head: "newer" }));
  f.agy.runs[1].finish({
    outcome: "completed",
    result: { decision: "ready_to_merge", summary: "stale", prNumber: 1 },
  });
  await f.machine.drain();
  assert.equal(f.linear.issues.get(task.id)?.state, "In Review");
  assert.equal(f.store.jobs()[0].reviewedHead, undefined);
});

test("Antigravity authentication pauses only the affected project and Resume retries its original review", async (t) => {
  const task = issue(1, { state: "In Review", prUrls: [pr(1).url] });
  const f = await fixture(
    t,
    [task],
    [{ id: "other", team: "Other", project: "Other" }],
  );
  f.config.repositories[0].agents = { review: neon };
  f.github.prs.set(1, pr(1));
  await f.machine.tick(1000);
  await until(() => f.agy.runs.length === 1);
  f.agy.runs[0].finish({ outcome: "failed", failure: "auth" });
  await f.machine.drain();
  await f.machine.tick(3000);
  const { projects, auth } = f.machine.dashboard();
  assert.equal(auth, undefined);
  assert.equal(projects[0].auth?.service, "Antigravity");
  assert.equal(projects[1].effectivePaused, false);
  assert.equal(f.linear.updates.length, 0);
  assert.equal(f.agy.runs.length, 1);
  const login = t.mock.method(f.agy, "checkAuth");
  f.machine.setPaused("demo", false);
  await f.machine.tick(5000);
  await until(() => f.agy.runs.length === 2);
  assert.equal(login.mock.callCount(), 1);
  assert.equal(f.agy.runs[1].input.threadId, "thread-1");
  f.github.reviews.push(postedReview(f.agy.runs[1].input));
  f.agy.runs[1].finish({
    outcome: "completed",
    result: { decision: "ready_to_merge", summary: "reviewed", prNumber: 1 },
  });
  await f.machine.drain();
  assert.equal(f.linear.issues.get(task.id)?.state, "Ready to merge");
});

test("pre-provider Lead threads stay on Codex until new-session, then switch providers from the existing worktree", async (t) => {
  const task = issue(1, {
    labels: [
      "Implementation model/gemini-4-carbon-medium",
      "Implementation reasoning/medium",
    ],
  });
  const f = await fixture(t, [task]);
  const repo = f.config.repositories[0];
  repo.agents = { lead: neon };
  const workspace = await f.github.prepare(task.identifier);
  f.store.save(
    savedJob(task, "execution", {
      threadId: "legacy",
      status: "waiting",
      workspace,
    }),
  );
  await f.machine.tick(1000);
  await until(() => f.codex.runs.length === 1);
  assert.equal(f.codex.runs[0].input.threadId, "legacy");
  f.codex.runs[0].finish({ outcome: "interrupted" });
  await f.machine.drain();
  await f.linear.updateIssue(task.id, {
    state: "Todo",
    addLabels: ["new-session"],
  });
  await f.machine.tick(3000);
  await until(() => f.agy.runs.length === 1);
  const { input } = f.agy.runs[0];
  assert.equal(input.cwd, workspace.path);
  assert.equal(input.threadId, undefined);
  assert.equal(input.config, undefined);
  assert.equal(input.implementation?.model, "gemini-4-carbon-medium");
  assert.match(input.prompt, /SYMPHONY_REQUEST_REVIEW/);
  assert.equal(f.github.prepares.length, 1);
  assert.equal(f.store.jobs()[0].route?.provider, "antigravity");
});

test("a mismatched Antigravity PR decision cannot advance Linear", async (t) => {
  const task = issue(1, { state: "In Review", prUrls: [pr(1).url] });
  const f = await fixture(t, [task]);
  f.config.repositories[0].agents = { review: neon };
  f.github.prs.set(1, pr(1));
  await f.machine.tick(1000);
  await until(() => f.agy.runs.length === 1);
  f.agy.runs[0].finish({
    outcome: "completed",
    result: { decision: "ready_to_merge", summary: "reviewed", prNumber: 2 },
  });
  await f.machine.drain();
  assert.equal(f.linear.issues.get(task.id)?.state, "Blocked");
  assert.equal(f.store.jobs()[0].reviewedHead, undefined);
});

test("a rejected Auto preflight keeps the project on its chosen reviewer and never dispatches Codex", async (t) => {
  const task = issue(1, { state: "In Review", prUrls: [pr(1).url] });
  const f = await fixture(t, [task]);
  f.config.repositories[0].agents = { review: neon };
  f.github.prs.set(1, pr(1));
  t.mock.method(f.agy, "run", async () => ({
    threadId: "",
    outcome: "failed",
    error: "Auto mode is unavailable",
  }));
  await f.machine.tick(1000);
  await f.machine.drain();
  assert.equal(f.codex.runs.length, 0);
  assert.equal(f.linear.issues.get(task.id)?.state, "Blocked");
  const review = f.store.jobs()[0];
  assert.equal(review.route?.provider, "antigravity");
  assert.equal(review.threadId, undefined);
  assert.equal(review.reviewedHead, undefined);
  assert.match(review.summary!, /Auto mode is unavailable/);
});

function postedReview(
  input: Pick<RunInput, "prompt">,
  decision = "ready_to_merge",
  number = 1,
): PrReview {
  const marker = input.prompt.match(
    /\[symphony-review [a-f0-9-]+ DECISION\]/,
  )?.[0];
  assert.ok(marker);
  return {
    id: 1,
    author: "reviewer",
    url: pr(1).url + "#pullrequestreview-1",
    body: marker.replace("DECISION", decision),
    commitId: pr(number).head,
    state: "COMMENTED",
    submittedAt: new Date().toISOString(),
  };
}

const reviewPermissionDenied = {
  outcome: "blocked",
  failure: "permission",
  error: "Antigravity tool approval denied",
} as const;

async function retryReviewFixture(t: TestContext, nodes?: FakeNodes) {
  const task = issue(1, { state: "In Review", prUrls: [pr(1).url] });
  const f = await fixture(t, [task], [], nodes);
  const repo = f.config.repositories[0];
  repo.agents = { review: neon };
  if (nodes) repo.nodes = { review: "worker" };
  f.github.prs.set(1, pr(1));
  await f.machine.tick(1_000);
  await until(() => (nodes?.runs ?? f.agy.runs).length === 1);
  return { f, task };
}

test("Antigravity review retries twice under the original session and marker after pause and restart", async (t) => {
  const { f, task } = await retryReviewFixture(t);
  const first = f.agy.runs[0];
  const review = postedReview(first.input);
  first.finish(reviewPermissionDenied);
  await f.machine.drain();
  assert.equal(f.linear.issues.get(task.id)?.state, "In Review");
  assert.deepEqual(f.linear.updates, []);
  await f.machine.tick(1_500);
  assert.equal(f.agy.runs.length, 1, "wait for the normal review poll");

  f.machine.setPaused("demo", true);
  await f.machine.tick(2_000);
  assert.equal(f.agy.runs.length, 1);
  f.machine.setPaused("demo", false);
  await f.machine.tick(3_000);
  await until(() => f.agy.runs.length === 2);
  const second = f.agy.runs[1];
  assert.equal(second.input.threadId, "thread-1");
  assert.equal(postedReview(second.input).body, review.body);
  assert.match(second.input.prompt, /Continue the saved Antigravity review/);
  second.finish(reviewPermissionDenied);
  await f.machine.drain();

  f.config.repositories[0].agents = undefined;
  f.restart();
  await f.machine.tick(4_000);
  await until(() => f.agy.runs.length === 3);
  const third = f.agy.runs[2];
  assert.equal(third.input.threadId, "thread-1");
  assert.equal(third.input.model, neon.model);
  assert.equal(f.codex.runs.length, 0);
  assert.equal(postedReview(third.input).body, review.body);
  f.github.reviews.push(review);
  third.finish({
    outcome: "completed",
    result: { decision: "ready_to_merge", summary: "reviewed", prNumber: 1 },
  });
  await f.machine.drain();
  assert.equal(f.linear.issues.get(task.id)?.state, "Ready to merge");
});

test("three Antigravity tool approval denials exhaust the budget across restart", async (t) => {
  const { f, task } = await retryReviewFixture(t);
  for (let index = 0; index < 3; index++) {
    if (index) {
      f.restart();
      await f.machine.tick((index + 1) * 1_000);
      await until(() => f.agy.runs.length === index + 1);
    }
    f.agy.runs[index].finish(reviewPermissionDenied);
    await f.machine.drain();
  }
  f.restart();
  await f.machine.tick(4_000);
  assert.equal(f.agy.runs.length, 3);
  assert.equal(f.linear.issues.get(task.id)?.state, "Blocked");
  assert.deepEqual(f.linear.issues.get(task.id)?.labels, ["needs-human"]);
  assert.match(
    f.linear.comments[0].body,
    /denied tool approval again after two retries/,
  );
});

for (const decision of [
  "ready_to_merge",
  "blocked_human",
  "different result",
  "wrong head",
  "unexpected marker",
] as const) {
  test(`Antigravity permission retry with existing review evidence: ${decision}`, async (t) => {
    const { f, task } = await retryReviewFixture(t);
    const first = f.agy.runs[0];
    const review = postedReview(first.input);
    if (decision === "blocked_human" || decision === "unexpected marker")
      review.body = review.body.replace(
        "ready_to_merge",
        decision === "blocked_human" ? decision : "unexpected",
      );
    if (decision === "wrong head") review.commitId = "old-head";
    f.github.reviews.push(review);
    first.finish(reviewPermissionDenied);
    await f.machine.drain();
    await f.machine.tick(2_000);
    if (decision === "wrong head" || decision === "unexpected marker") {
      await f.machine.drain();
      assert.equal(
        f.agy.runs.length,
        1,
        "ambiguous evidence never allows republishing",
      );
      assert.equal(f.linear.issues.get(task.id)?.state, "Blocked");
      return;
    }
    await until(() => f.agy.runs.length === 2);
    const { input, finish } = f.agy.runs[1];
    assert.equal(input.reviewPosted, true);
    assert.equal(input.threadId, "thread-1");
    assert.match(input.prompt, /return only the structured result/);
    assert.doesNotMatch(input.prompt, /DECISION\]/);
    finish({
      outcome: "completed",
      result: {
        decision: decision === "ready_to_merge" ? decision : "blocked",
        humanDecision: decision !== "ready_to_merge",
        summary: "Saved evidence",
        prNumber: 1,
      },
    });
    await f.machine.drain();
    const latest = f.linear.issues.get(task.id)!;
    assert.equal(
      latest.state,
      decision === "ready_to_merge" ? "Ready to merge" : "Blocked",
    );
    assert.deepEqual(
      latest.labels,
      decision === "blocked_human" ? ["needs-human"] : [],
    );
  });
}

test("Antigravity approval retry waits for the new head checks and starts a new review attempt", async (t) => {
  const { f, task } = await retryReviewFixture(t);
  const first = f.agy.runs[0];
  const oldReview = postedReview(first.input);
  f.github.reviews.push(oldReview);
  first.finish(reviewPermissionDenied);
  await f.machine.drain();

  f.github.prs.set(1, pr(1, { head: "head-updated", checks: "pending" }));
  await f.machine.tick(2_000);
  assert.equal(f.agy.runs.length, 1);
  f.github.prs.get(1)!.checks = "success";
  await f.machine.tick(3_000);
  await until(() => f.agy.runs.length === 2);
  const { input, finish } = f.agy.runs[1];
  assert.equal(input.threadId, "thread-1");
  assert.match(input.prompt, /expected head head-updated/);
  assert.doesNotMatch(input.prompt, /Continue the saved Antigravity review/);
  assert.notEqual(postedReview(input).body, oldReview.body);
  assert.equal(input.reviewPosted, undefined);
  finish({
    outcome: "completed",
    result: {
      decision: "ready_to_merge",
      summary: "stale review",
      prNumber: 1,
    },
  });
  await f.machine.drain();
  assert.equal(f.linear.issues.get(task.id)?.state, "Blocked");
});

test("Antigravity retry cannot hand off a PR that Linear replaced during the run", async (t) => {
  const { f, task } = await retryReviewFixture(t);
  const first = f.agy.runs[0];
  f.github.reviews.push(postedReview(first.input));
  first.finish(reviewPermissionDenied);
  await f.machine.drain();
  await f.machine.tick(2_000);
  await until(() => f.agy.runs.length === 2);

  f.linear.issues.get(task.id)!.prUrls = [pr(2).url];
  f.agy.runs[1].finish({
    outcome: "completed",
    result: { decision: "ready_to_merge", summary: "reviewed", prNumber: 1 },
  });
  await f.machine.drain();
  assert.equal(f.linear.issues.get(task.id)?.state, "In Review");
  assert.deepEqual(f.linear.updates, []);
});

for (const blocker of [
  "unclassified block",
  "external prerequisite",
] as const) {
  test(`Antigravity does not retry a review for ${blocker}`, async (t) => {
    const { f, task } = await retryReviewFixture(t);
    if (blocker === "unclassified block") {
      f.agy.runs[0].finish({
        outcome: "blocked",
        error: "The reviewer asked the owner a question",
      });
    } else {
      f.agy.runs[0].finish({
        outcome: "completed",
        result: {
          decision: "blocked",
          summary: "Device unavailable",
          prNumber: 1,
        },
      });
    }
    await f.machine.drain();
    await f.machine.tick(2_000);
    assert.equal(f.agy.runs.length, 1);
    assert.equal(f.linear.issues.get(task.id)?.state, "Blocked");
    assert.deepEqual(f.linear.issues.get(task.id)?.labels, []);
  });
}

test("Antigravity permission denial without a saved conversation blocks without retry", async (t) => {
  const task = issue(1, { state: "In Review", prUrls: [pr(1).url] });
  const f = await fixture(t, [task]);
  f.config.repositories[0].agents = { review: neon };
  f.github.prs.set(1, pr(1));
  const run = t.mock.method(f.agy, "run", async () => ({
    ...reviewPermissionDenied,
    threadId: "",
  }));
  await f.machine.tick(1_000);
  await f.machine.drain();
  await f.machine.tick(2_000);
  assert.equal(run.mock.callCount(), 1);
  assert.equal(f.store.jobs()[0].threadId, undefined);
  assert.equal(f.linear.issues.get(task.id)?.state, "Blocked");
  assert.deepEqual(f.linear.issues.get(task.id)?.labels, ["needs-human"]);
});

test("worker reconnect reconciles permission denial and resumes the same posted review", async (t) => {
  const nodes = new FakeNodes();
  const { f, task } = await retryReviewFixture(t, nodes);
  const first = nodes.runs[0];
  nodes.disconnect("worker");
  await f.machine.drain();
  f.github.reviews.push(postedReview(first.command.input));
  nodes.finish(first.id, reviewPermissionDenied);
  f.restart();
  nodes.offline.delete("worker");
  await f.machine.tick(2_000);
  await f.machine.drain();
  assert.equal(
    nodes.runs.length,
    1,
    "reconnect only retrieved the original result",
  );
  assert.equal(
    nodes.hasCommand("worker", first.id),
    false,
    "denial was acknowledged",
  );
  assert.deepEqual(f.linear.updates, []);

  await f.machine.tick(3_000);
  await until(() => nodes.runs.length === 2);
  const second = nodes.runs[1];
  assert.equal(second.command.input.reviewPosted, true);
  assert.equal(second.command.input.threadId, `thread-${first.id}`);
  assert.equal(second.command.input.model, neon.model);
  nodes.disconnect("worker");
  await f.machine.drain();
  nodes.finish(second.id, {
    outcome: "completed",
    result: { decision: "ready_to_merge", summary: "recovered", prNumber: 1 },
  });
  f.restart();
  nodes.offline.delete("worker");
  await f.machine.tick(4_000);
  await f.machine.drain();
  assert.equal(nodes.runs.length, 2);
  assert.equal(f.linear.issues.get(task.id)?.state, "Ready to merge");
});

for (const scenario of [
  "missing",
  "wrong head",
  "old attempt",
  "wrong decision",
  "human",
  "dependency",
]) {
  test(`Antigravity review handoff with ${scenario}`, async (t) => {
    const task = issue(1, {
      state: "In Review",
      labels: ["Feature"],
      prUrls: [pr(1).url],
    });
    const f = await fixture(t, [task]);
    f.config.repositories[0].agents = { review: neon };
    f.github.prs.set(1, pr(1));
    await f.machine.tick(1000);
    await until(() => f.agy.runs.length === 1);
    const { input, finish } = f.agy.runs[0];
    const review = postedReview(input);
    if (scenario === "wrong head") review.commitId = "old";
    if (scenario === "old attempt")
      review.body = "[symphony-review old ready_to_merge]";
    if (scenario === "wrong decision")
      review.body = review.body.replace("ready_to_merge", "needs_changes");
    const blocked = scenario === "human" || scenario === "dependency";
    if (scenario !== "missing" && !blocked) f.github.reviews.push(review);
    finish({
      outcome: "completed",
      result: {
        decision: blocked ? "blocked" : "ready_to_merge",
        summary: "Permission needed to proceed",
        humanDecision: scenario === "human",
        prNumber: 1,
      },
    });
    await f.machine.drain();
    const latest = f.linear.issues.get(task.id)!;
    assert.equal(latest.state, "Blocked");
    assert.deepEqual(
      latest.labels,
      scenario === "human" ? ["Feature", "needs-human"] : ["Feature"],
    );
    if (!blocked) {
      assert.equal(f.store.jobs()[0].reviewedHead, undefined);
      assert.match(f.linear.comments[0].body, /Missing GitHub COMMENT review/);
    }
  });
}

test("Antigravity accepts a solo handoff despite a legacy label and conflicting worker settings", async (t) => {
  const task = issue(1, {
    labels: [
      "Direct",
      "Implementation reasoning/low",
      "Implementation reasoning/high",
    ],
    prUrls: [pr(1).url],
  });
  const f = await fixture(t, [task]);
  f.config.repositories[0].agents = { lead: neon };
  f.github.prs.set(1, pr(1));
  await f.machine.tick(1000);
  await until(() => f.agy.runs.length === 1);
  const lead = f.agy.runs[0];
  assert.equal(lead.input.implementation, undefined);
  assert.match(
    lead.input.developerInstructions!,
    /Conflicting Implementation reasoning/,
  );
  assert.match(lead.input.prompt, /SYMPHONY_REQUEST_REVIEW/);
  await f.linear.updateIssue(task.id, { state: "In Progress" });
  lead.finish({
    outcome: "completed",
    text: "Verified PR.\nSYMPHONY_REQUEST_REVIEW",
  });
  await f.machine.drain();
  assert.equal(f.linear.issues.get(task.id)?.state, "In Review");
});

test("a failed delegated Lead cannot hand off by writing In Review before the CLI exits", async (t) => {
  const task = issue(1, { prUrls: [pr(1).url] });
  const f = await fixture(t, [task]);
  f.config.repositories[0].agents = { lead: neon };
  f.github.prs.set(1, pr(1));
  await f.machine.tick(1000);
  await until(() => f.agy.runs.length === 1);
  await f.linear.updateIssue(task.id, { state: "In Review" });
  f.agy.runs[0].finish({ outcome: "failed", error: "Missing worker evidence" });
  await f.machine.drain();
  assert.equal(f.linear.issues.get(task.id)?.state, "Blocked");
  f.restart();
  await f.linear.updateIssue(task.id, { state: "In Review" });
  await f.machine.tick(3000);
  await f.machine.drain();
  assert.equal(f.codex.runs.length, 0);
  assert.equal(f.linear.issues.get(task.id)?.state, "Blocked");
  await f.linear.updateIssue(task.id, { state: "Todo" });
  await f.machine.tick(5000);
  await until(() => f.agy.runs.length === 2);
  assert.equal(f.agy.runs[1].input.threadId, "thread-1");
  assert.match(f.agy.runs[1].input.prompt, /SYMPHONY_REQUEST_REVIEW/);
  await f.linear.updateIssue(task.id, { state: "In Progress" });
  f.agy.runs[1].finish({
    outcome: "completed",
    text: "Verified worker and PR.\nSYMPHONY_REQUEST_REVIEW",
  });
  await f.machine.drain();
  assert.equal(f.linear.issues.get(task.id)?.state, "In Review");
  await f.machine.tick(7000);
  await until(() => f.codex.runs.length === 1);
  assert.equal(f.codex.runs[0].input.role, "review");
});

test("an interrupted delegated Lead cannot bypass worker verification across restart", async (t) => {
  const task = issue(1, { prUrls: [pr(1).url] });
  const f = await fixture(t, [task]);
  f.config.repositories[0].agents = { lead: neon };
  f.github.prs.set(1, pr(1));
  await f.machine.tick(1000);
  await until(() => f.agy.runs.length === 1);
  await f.linear.updateIssue(task.id, { state: "In Review" });
  f.agy.runs[0].finish({ outcome: "interrupted" });
  await f.machine.drain();
  f.restart();
  await f.machine.tick(3000);
  await f.machine.drain();
  assert.equal(f.codex.runs.length, 0);
  assert.equal(f.linear.issues.get(task.id)?.state, "Blocked");
});

for (const scenario of [
  "new head",
  "new head after outage",
  "same head after outage",
  "CLI retry",
  "Linear retry",
]) {
  test(`third tool denial preserves delivery identity on ${scenario}`, async (t) => {
    const newer = scenario.startsWith("new head");
    const outage = scenario.endsWith("outage");
    const { f, task } = await retryReviewFixture(t);
    for (let index = 0; index < 2; index++) {
      f.agy.runs[index].finish(reviewPermissionDenied);
      await f.machine.drain();
      await f.machine.tick((index + 2) * 1000);
      await until(() => f.agy.runs.length === index + 2);
    }
    const third = f.agy.runs[2];
    if (newer) f.github.prs.set(1, pr(1, { head: "replacement" }));
    else if (!outage) f.github.reviews.push(postedReview(third.input));
    if (outage) {
      const read = f.github.pr.bind(f.github);
      f.github.pr = async () => {
        f.github.pr = read;
        throw new Error("GitHub temporarily unavailable");
      };
    }
    third.finish(reviewPermissionDenied);
    await f.machine.drain();
    if (newer || outage) {
      assert.equal(f.linear.issues.get(task.id)?.state, "In Review");
      assert.deepEqual(f.linear.updates, []);
    } else {
      assert.equal(f.linear.issues.get(task.id)?.state, "Blocked");
      await f.linear.updateIssue(task.id, {
        state: "In Review",
        removeLabels: ["needs-human"],
      });
      if (scenario === "CLI retry")
        f.store.requestRetry(f.store.jobs().find((j) => j.role === "review")!);
    }
    f.restart();
    await f.machine.tick(4000);
    if (outage && !newer) {
      await f.machine.drain();
      assert.equal(f.agy.runs.length, 3);
      assert.equal(f.linear.issues.get(task.id)?.state, "Blocked");
      return;
    }
    await until(() => f.agy.runs.length === 4);
    const resumed = f.agy.runs[3];
    assert.equal(resumed.input.threadId, "thread-1");
    if (newer) {
      assert.match(resumed.input.prompt, /expected head replacement/);
      assert.notEqual(
        postedReview(resumed.input).body,
        postedReview(third.input).body,
      );
    } else {
      assert.equal(resumed.input.reviewPosted, true);
      resumed.finish({
        outcome: "completed",
        result: {
          decision: "ready_to_merge",
          prNumber: 1,
          summary: "Recovered",
        },
      });
      await f.machine.drain();
      assert.equal(f.linear.issues.get(task.id)?.state, "Ready to merge");
    }
  });
}

test("remote Codex capability failure gives a safe node-specific recovery path", async (t) => {
  const nodes = new FakeNodes();
  const task = issue(1);
  const f = await fixture(t, [task], [], nodes);
  f.config.repositories[0].nodes = { lead: "mac-worker" };
  await f.machine.tick(1000);
  await until(() => nodes.runs.length === 1);
  nodes.finish(nodes.runs[0].id, {
    outcome: "failed",
    error: "fake-secret /private/log",
    capabilityFailure: "thread/start",
  });
  await f.machine.drain();
  const body = f.linear.comments[0].body;
  assert.match(
    body,
    /Execution stopped.*mac-worker.*Codex.*thread\/start.*experimentalApi.*Todo/,
  );
  assert.doesNotMatch(body, /fake-secret|private|human input/);
  assert.deepEqual(f.linear.issues.get(task.id)?.labels, []);
});

test("recovered MCP errors leave delivery tied to the actual review on the current head", async (t) => {
  for (const posted of [true, false]) {
    const { f, task } = await retryReviewFixture(t);
    const run = f.agy.runs[0];
    if (posted) f.github.reviews.push(postedReview(run.input));
    run.finish({
      outcome: "completed",
      linearFailure: { tool: "GetPullRequestFile", status: 404 },
      result: { decision: "ready_to_merge", summary: "Reviewed", prNumber: 1 },
    });
    await f.machine.drain();
    assert.equal(
      f.linear.issues.get(task.id)?.state,
      posted ? "Ready to merge" : "Blocked",
    );
    if (!posted)
      assert.match(f.linear.comments[0].body, /Missing GitHub COMMENT review/);
  }
});

test("a blocking Codex question retains the human handoff", async (t) => {
  const task = issue(1);
  const f = await fixture(t, [task]);
  await f.machine.tick(1000);
  await until(() => f.codex.runs.length === 1);
  f.codex.runs[0].finish({
    outcome: "blocked",
    error:
      "Codex requested human input. See the saved session for the question.",
  });
  await f.machine.drain();
  assert.equal(f.linear.issues.get(task.id)?.state, "Blocked");
  assert.deepEqual(f.linear.issues.get(task.id)?.labels, ["needs-human"]);
  assert.match(f.linear.comments[0].body, /saved session for the question/);
});

test("stopped reviews report a safe operation and require checking the posted decision", async (t) => {
  for (const tool of [
    "RetrieveEntities",
    "PostComment",
    "get_issue_fake-secret",
  ]) {
    const nodes = tool === "RetrieveEntities" ? undefined : new FakeNodes();
    const { f, task } = await retryReviewFixture(t, nodes);
    const result = {
      outcome: "failed" as const,
      error: "fake-secret /private/file",
      linearFailure: { tool, status: 422 },
    };
    if (nodes) nodes.finish(nodes.runs[0].id, result);
    else {
      f.github.reviews.push(postedReview(f.agy.runs[0].input));
      f.agy.runs[0].finish(result);
    }
    await f.machine.drain();
    const body = f.linear.comments[0].body;
    assert.match(
      body,
      /Independent review stopped.*Antigravity.*Linear MCP.*HTTP 422.*pull\/1.*current PR head.*In Review/,
    );
    assert.match(
      body,
      tool === "RetrieveEntities"
        ? /read .*RetrieveEntities/
        : tool === "PostComment"
          ? /write .*PostComment/
          : /operation unknown/,
    );
    assert.doesNotMatch(body, /fake-secret|private/);
    assert.equal(f.linear.issues.get(task.id)?.state, "Blocked");
    assert.deepEqual(f.linear.issues.get(task.id)?.labels, []);
  }
});

for (const provider of ["codex", "antigravity"] as const) {
  test(
    provider + " Lead's successful Linear escalation is not duplicated",
    async (t) => {
      const task = issue(1);
      const f = await fixture(t, [task]);
      if (provider === "antigravity")
        f.config.repositories[0].agents = { lead: neon };
      const agent = provider === "antigravity" ? f.agy : f.codex;
      await f.machine.tick(1000);
      await until(() => agent.runs.length === 1);
      const question =
        "Which budget applies? Deployment is blocked until the limit is confirmed.";
      await f.linear.comment(task.id, question);
      await f.linear.updateIssue(task.id, {
        state: "Blocked",
        addLabels: ["needs-human"],
      });
      agent.runs[0].finish({
        outcome: "completed",
        text: "Recorded decision request.",
      });
      await f.machine.drain();
      assert.deepEqual(f.linear.comments, [{ id: task.id, body: question }]);
      assert.equal(f.store.jobs()[0].status, "blocked");
    },
  );
}

test("known model rejection directs the operator to stage settings", async (t) => {
  const { f } = await retryReviewFixture(t);
  f.agy.runs[0].finish({
    outcome: "failed",
    error: "Antigravity rejected the configured model or reasoning effort",
  });
  await f.machine.drain();
  assert.match(
    f.linear.comments[0].body,
    /rejected the configured model or reasoning effort.*stage settings/,
  );
});

for (const provider of ["codex", "antigravity"] as const) {
  test(
    provider + " repairs a partial escalation without reposting the question",
    async (t) => {
      const task = issue(1);
      const f = await fixture(t, [task]);
      if (provider === "antigravity")
        f.config.repositories[0].agents = { lead: neon };
      const agent = provider === "antigravity" ? f.agy : f.codex;
      await f.machine.tick(1000);
      await until(() => agent.runs.length === 1);
      const question =
        "Which budget applies? Deployment is blocked until the limit is confirmed.";
      await f.linear.comment(task.id, question);
      agent.runs[0].finish({
        outcome: provider === "codex" ? "completed" : "blocked",
        text: "SYMPHONY_BLOCKED_HUMAN " + question,
      });
      await f.machine.drain();
      assert.deepEqual(f.linear.comments, [{ id: task.id, body: question }]);
      assert.equal(f.linear.issues.get(task.id)?.state, "Blocked");
      assert.deepEqual(f.linear.issues.get(task.id)?.labels, ["needs-human"]);
    },
  );
}
test("only an unresolved required MCP handoff blocks a completed Lead turn", async (t) => {
  for (const unresolved of [true, false]) {
    const task = issue(1);
    const f = await fixture(t, [task]);
    await f.machine.tick(1000);
    await until(() => f.codex.runs.length === 1);
    await f.linear.updateIssue(task.id, { state: "In Progress" });
    const lead = f.codex.runs[0];
    assert.match(lead.input.developerInstructions!, /SYMPHONY_BLOCKED_MCP/);
    lead.finish({
      outcome: "completed",
      text: unresolved
        ? "private notes\nSYMPHONY_BLOCKED_MCP UpdateIssue"
        : "SYMPHONY_BLOCKED_MCP\nRecovered. Waiting for CI.",
    });
    await f.machine.drain();
    assert.equal(f.store.jobs()[0].status, unresolved ? "blocked" : "waiting");
    assert.equal(
      f.linear.issues.get(task.id)?.state,
      unresolved ? "Blocked" : "In Progress",
    );
    assert.deepEqual(f.linear.issues.get(task.id)?.labels, []);
    if (unresolved) {
      assert.match(
        f.linear.comments[0].body,
        /Required Linear MCP write .*UpdateIssue.*Todo/,
      );
      assert.doesNotMatch(f.linear.comments[0].body, /private notes/);
    } else assert.equal(f.linear.comments.length, 0);
  }
});
