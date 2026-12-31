import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { gitConfig, loadConfig, type Repo } from "../src/config.js";
import { Machine } from "../src/machine.js";
import { Store, type Job } from "../src/store.js";
import type { LinearIssue } from "../src/linear.js";
import {
  GitHub,
  runCommand,
  type CommandResult,
  type CommandRunner,
  type PrInfo,
} from "../src/github.js";
import { NodeUnavailableError } from "../src/node-transport.js";

const issueTime = "2026-11-07T00:00:00.000Z";
const prTime = "2026-11-07T00:01:00.000Z";
type HealthStatus = "success" | "failure" | "pending" | "unknown";

function setup(
  t: TestContext,
  {
    siblings = [],
    nodeTransport,
    prCommands,
  }: {
    siblings?: Array<Partial<Repo>>;
    nodeTransport?: ConstructorParameters<typeof Machine>[6];
    prCommands?: CommandRunner;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "symphony-merge-test-"));
  const file = join(dir, "config.json");
  writeFileSync(
    file,
    JSON.stringify({
      data_dir: dir,
      repositories: [
        {
          id: "app",
          path: dir,
          github: "owner/app",
          branch: "master",
          team: "ENG",
          project: "App",
        },
        ...siblings.map((sibling) => ({
          path: dir,
          branch: "master",
          ...sibling,
        })),
      ],
    }),
  );
  const config = loadConfig(file);
  const repo = config.repositories[0];
  const db = join(dir, "state.sqlite");
  let store = new Store(db);
  const issues = new Map<string, LinearIssue>();
  const issueProjects = new Map<string, string>();
  const prs = new Map<number, PrInfo>();
  const merges: Array<{ number: number; head: string }> = [];
  const cleanups: Array<{ workspace: Job["workspace"]; number: number }> = [];
  const linearWrites: Array<{
    issueId: string;
    patch?: unknown;
    comment?: string;
  }> = [];
  const plans: Array<any> = [];
  const createdIssues: LinearIssue[] = [];
  const state = {
    now: 1_000_000,
    targetSha: "target-head",
    targetHealth: "success" as HealthStatus,
    targetCommitMessage: "Update target branch",
    targetRunsMissing: false,
    targetReads: 0,
    reviewFingerprint: "context-1",
    reviews: [] as { state: string; commitId: string; body: string }[],
    plannedOrder: [] as string[],
    runner: async (input: any): Promise<any> => ({
      outcome: "completed",
      result: {
        decision: "done",
        summary: "Approved merge order",
        issueIds: state.plannedOrder.filter((id) =>
          input.prompt.includes(JSON.stringify(id)),
        ),
      },
    }),
  };
  const linear = {
    async getIssue(id: string, onComment?: (body: string) => void) {
      assert(issues.has(id), `Unknown issue ${id}`);
      for (const { issueId, comment } of linearWrites)
        if (issueId === id && comment) onComment?.(comment);
      return structuredClone(issues.get(id)!);
    },
    async listIssues(filter: { project?: string; state?: string }) {
      return [...issues.values()]
        .filter(
          (value) =>
            (!filter.project ||
              issueProjects.get(value.id) === filter.project) &&
            (!filter.state || value.state === filter.state),
        )
        .map((value) => structuredClone(value));
    },
    async createIssue(input: {
      project: string;
      state: string;
      title: string;
      description: string;
    }) {
      const value: LinearIssue = {
        ...input,
        id: `repair-${createdIssues.length + 1}`,
        identifier: `ENG-${100 + createdIssues.length}`,
        url: "https://linear.app/example/issue/repair",
        updatedAt: issueTime,
        labels: [],
        prUrls: [],
        blockedBy: [],
      };
      createdIssues.push(value);
      issues.set(value.id, value);
      issueProjects.set(value.id, input.project);
      return structuredClone(value);
    },
    async updateIssue(
      issueId: string,
      patch: { state?: string; labels?: string[] },
    ) {
      linearWrites.push({ issueId, patch });
      const issue = issues.get(issueId)!;
      if (patch.state) issue.state = patch.state;
      if (patch.labels) issue.labels = patch.labels;
    },
    async comment(issueId: string, comment: string) {
      linearWrites.push({ issueId, comment });
    },
  };
  const targetCi = new GitHub(gitConfig(repo), async (file, args) => {
    assert.equal(file, "gh");
    if (args[0] === "api") {
      assert.equal(args[1], `repos/${repo.github}/commits/${state.targetSha}`);
      return { code: 0, stdout: state.targetCommitMessage, stderr: "" };
    }
    assert.equal(args[args.indexOf("--commit") + 1], state.targetSha);
    const runs = state.targetRunsMissing
      ? []
      : [
          {
            headSha: state.targetSha,
            status:
              state.targetHealth === "pending" ? "in_progress" : "completed",
            conclusion: state.targetHealth,
          },
        ];
    return { code: 0, stdout: JSON.stringify(runs), stderr: "" };
  });
  const github = {
    async worktreeStatus(path: string) {
      return {
        head: `reviewed-head-${path.split("eng-").at(-1)}`,
        clean: true,
      };
    },
    async pr(number: number) {
      assert(prs.has(number), `Unknown PR ${number}`);
      return structuredClone(prs.get(number)!);
    },
    async reviewContext(number: number) {
      return {
        fingerprint:
          number === 1 ? state.reviewFingerprint : `context-${number}`,
        reviews: state.reviews,
        comments: [],
        inlineComments: [],
      };
    },
    async targetCommit() {
      return state.targetSha;
    },
    async masterHealth(options?: Parameters<GitHub["masterHealth"]>[0]) {
      state.targetReads++;
      return targetCi.masterHealth({
        ...options,
        sha: options?.sha ?? state.targetSha,
      });
    },
    async merge(number: number, head: string) {
      merges.push({ number, head });
      prs.get(number)!.state = "MERGED";
      state.targetSha = `target-after-${number}`;
      state.targetHealth = "pending";
    },
    async cleanup(workspace: Job["workspace"], number: number) {
      cleanups.push({ workspace, number });
    },
  };
  const agyPlans: unknown[] = [];
  function createMachine(currentConfig = config) {
    return new Machine(
      currentConfig,
      store,
      linear as any,
      {
        run: (input: unknown) => {
          plans.push(input);
          return state.runner(input);
        },
      } as any,
      () => {},
      (r, initialized) => {
        if (!prCommands) return github as any;
        return Object.assign(
          new GitHub(gitConfig(r), prCommands, initialized),
          {
            targetCommit: github.targetCommit,
            masterHealth: github.masterHealth,
            reviewContext: github.reviewContext,
            worktreeStatus: github.worktreeStatus,
            cleanup: github.cleanup,
          },
        );
      },
      nodeTransport,
      {
        async checkAuth() {},
        async run(input) {
          agyPlans.push(input);
          return state.runner(input);
        },
      },
    );
  }
  let machine = createMachine();
  store.set(`health:${repo.id}`, {
    sha: state.targetSha,
    status: state.targetHealth,
  });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function candidate(id = "one", number = 1, owner = repo) {
    const issue: LinearIssue = {
      id,
      identifier: `ENG-${number}`,
      title: `Approved ${id}`,
      description: "Accepted requirements",
      state: owner.states.ready_to_merge,
      url: `https://linear.app/example/issue/ENG-${number}`,
      labels: [],
      updatedAt: issueTime,
      blockedBy: [],
      prUrls: [`https://github.com/${owner.github}/pull/${number}`],
    };
    const pr: PrInfo = {
      number,
      url: issue.prUrls[0],
      head: `reviewed-head-${number}`,
      base: owner.branch,
      branch: `symphony/eng-${number}`,
      state: "OPEN",
      draft: false,
      mergeable: "MERGEABLE",
      checks: "success",
      reviewDecision: "APPROVED",
      updatedAt: prTime,
    };
    const execution: Job = {
      id: `execution-${id}`,
      repo: owner.id,
      issueId: id,
      identifier: issue.identifier,
      role: "execution",
      status: "done",
      prNumber: number,
      startedAt: issueTime,
      updatedAt: issueTime,
      workspace: {
        path: join(dir, `eng-${number}`),
        branch: pr.branch,
        baseline: "baseline",
      },
    };
    const review: Job = {
      id: `review-${id}`,
      repo: owner.id,
      issueId: id,
      identifier: issue.identifier,
      role: "review",
      status: "done",
      prNumber: number,
      head: pr.head,
      reviewedHead: pr.head,
      fingerprint: `${pr.head}:${pr.updatedAt}:${issue.updatedAt}:context-${number}`,
      startedAt: issueTime,
      updatedAt: issueTime,
    };
    issues.set(id, issue);
    issueProjects.set(id, owner.project);
    prs.set(number, pr);
    store.save(execution);
    store.save(review);
    state.plannedOrder.push(id);
    store.set(`health:${repo.id}`, {
      sha: state.targetSha,
      status: state.targetHealth,
    });
    return { issue, pr, execution, review };
  }
  const merge = (owner = repo) =>
    (machine as any).merge(owner, state.now) as Promise<void>;
  const health = (owner = repo) =>
    (machine as any).health(owner) as Promise<void>;
  const mergedNumbers = () => merges.map((value) => value.number);
  async function plan() {
    await merge();
    await machine.drain();
  }
  return {
    get machine() {
      return machine;
    },
    repo,
    get store() {
      return store;
    },
    state,
    github,
    issues,
    prs,
    merges,
    mergedNumbers,
    cleanups,
    linearWrites,
    plans,
    agyPlans,
    createdIssues,
    candidate,
    merge,
    health,
    plan,
    restart(currentConfig = machine.config) {
      store.close();
      store = new Store(db);
      machine = createMachine(currentConfig);
      machine.recover();
    },
  };
}

test("failed target CI pauses ordinary merges and permits a checked CI repair candidate", async (t) => {
  const f = setup(t);
  f.state.targetHealth = "failure";
  const ordinary = f.candidate("ordinary", 1);
  const repair = f.candidate("repair", 2);
  f.store.set(`repair:${f.repo.id}`, repair.issue.id);
  repair.pr.checks = "pending";
  await f.plan();
  await f.merge();
  assert.deepEqual(f.merges, []);
  assert.equal(
    f.state.targetReads,
    0,
    "pending repair checks must gate the merge",
  );
  repair.pr.checks = "success";
  await f.plan();
  await f.merge();
  assert.deepEqual(f.merges, [
    { number: repair.pr.number, head: repair.pr.head },
  ]);
  assert.equal(
    f.state.targetReads,
    1,
    "target CI must be rechecked immediately before merging",
  );
  assert.equal(ordinary.pr.state, "OPEN");
});

test("no-auto-pickup excludes approved work from merge planning and a cached merge plan", async (t) => {
  const f = setup(t);
  const { issue } = f.candidate();
  issue.labels = ["no-auto-pickup"];
  await f.plan();
  assert.equal(f.store.jobs().filter((job) => job.role === "merge").length, 0);
  assert.deepEqual(f.merges, []);

  issue.labels = [];
  f.state.now += 30 * 60_000;
  await f.plan();
  assert.equal(f.store.jobs().filter((job) => job.role === "merge").length, 1);
  issue.labels = ["no-auto-pickup"];
  await f.merge();
  assert.deepEqual(f.merges, []);
  assert.deepEqual(f.linearWrites, []);
});

test("a newly failed target CI check prevents an ordinary merge", async (t) => {
  const f = setup(t);
  f.candidate();
  await f.plan();
  f.state.targetHealth = "failure";
  await f.merge();
  assert.equal(f.state.targetReads, 1);
  assert.deepEqual(f.merges, []);
  assert.equal(
    f.store.get<{ status: string }>(`health:${f.repo.id}`)!.status,
    "failure",
  );
});

test("a verified merge preserves Linear state while managed cleanup proceeds", async (t) => {
  const f = setup(t);
  const { issue, pr, execution } = f.candidate();
  await f.plan();
  await f.merge();
  assert.deepEqual(f.merges, [{ number: pr.number, head: pr.head }]);
  assert.equal(f.store.get(`cleanup:${execution.id}`), true);
  assert.deepEqual(f.cleanups, [], "cleanup follows the confirmed merge");
  assert.equal(
    f.store.get<{ status: string }>(`health:${f.repo.id}`)!.status,
    "pending",
  );
  await f.machine.flush();
  assert.equal(issue.state, f.repo.states.ready_to_merge);
  await (f.machine as any).cleanup(f.repo);
  assert.deepEqual(f.cleanups, [
    { workspace: execution.workspace, number: pr.number },
  ]);
  assert.equal(f.store.get(`cleaned:${execution.id}`), true);
});

test("a PR merged into a different target retains its workspace and Linear review state", async (t) => {
  const f = setup(t);
  const { issue, pr, execution } = f.candidate();
  pr.state = "MERGED";
  pr.base = "release";
  await (f.machine as any).cleanup(f.repo);
  await f.machine.flush();
  assert.deepEqual(f.cleanups, []);
  assert.equal(issue.state, f.repo.states.ready_to_merge);
  assert.deepEqual(
    f.store.jobs().find((job) => job.id === execution.id)!.workspace,
    execution.workspace,
  );
  assert.equal(f.store.get(`cleanup:${execution.id}`), undefined);
});

test("an interrupted review remains In Review and is not a merge candidate", async (t) => {
  const f = setup(t);
  const { issue, review } = f.candidate();
  issue.state = f.repo.states.review;
  review.fingerprint = "old-review";
  f.store.save(review);
  f.state.runner = async () => ({ outcome: "interrupted" });
  await (f.machine as any).reviews(f.repo);
  await f.machine.drain();
  await f.merge();
  assert.deepEqual(f.merges, []);
});

test("fixed merge groups settle each target and skip busy admission deadlines", async (t) => {
  const f = setup(t);
  const start = f.state.now;
  f.candidate("first", 1);
  f.candidate("second", 2);
  await f.plan();
  assert.equal(f.plans.length, 1);
  assert.deepEqual(f.merges, [], "planning is required before the first merge");

  f.state.now++;
  f.candidate("late", 3);
  await f.merge();
  assert.deepEqual(f.mergedNumbers(), [1]);
  const mergedTarget = f.state.targetSha;

  f.state.now = start + 10 * 60_000;
  f.state.targetSha = "target-head";
  f.state.targetHealth = "success";
  await f.health();
  await f.merge();
  assert.deepEqual(
    f.mergedNumbers(),
    [1],
    "the old target's passing CI cannot settle the merged target",
  );

  f.state.now = start + 29 * 60_000;
  f.state.targetSha = mergedTarget;
  f.state.targetHealth = "pending";
  await f.health();
  await f.merge();
  assert.deepEqual(f.mergedNumbers(), [1]);

  f.state.now = start + 30 * 60_000;
  f.state.targetHealth = "success";
  await f.health();
  await f.merge();
  f.state.now = start + 35 * 60_000 - 1;
  await f.merge();
  assert.deepEqual(f.mergedNumbers(), [1]);
  f.state.now++;
  await f.merge();
  assert.deepEqual(f.mergedNumbers(), [1, 2]);
  assert.equal(
    f.plans.length,
    1,
    "new Ready work and merged members do not replan the fixed group",
  );

  f.state.now = start + 59 * 60_000;
  f.state.targetHealth = "success";
  await f.health();
  await f.merge();
  f.state.now = start + 60 * 60_000;
  await f.merge();
  f.state.now = start + 64 * 60_000;
  await f.merge();
  f.state.now = start + 90 * 60_000 - 1;
  await f.plan();
  assert.equal(
    f.plans.length,
    1,
    "the final merge's cooldown keeps the group active across the second deadline",
  );

  f.state.now++;
  await f.plan();
  assert.equal(
    f.plans.length,
    2,
    "the next future deadline admits the waiting singleton",
  );
  assert.match(f.plans[1].prompt, /"issueId":"late"/);
  await f.merge();
  assert.deepEqual(f.mergedNumbers(), [1, 2, 3]);
});

test("an empty startup admission advances the schedule before new Ready work arrives", async (t) => {
  const f = setup(t);
  const start = f.state.now;
  await f.plan();
  f.candidate();
  f.state.now = start + 30 * 60_000 - 1;
  await f.plan();
  assert.equal(f.plans.length, 0);
  f.state.now++;
  await f.plan();
  assert.equal(f.plans.length, 1);
});

test("a selected candidate's pending checks preserve the planned merge order", async (t) => {
  const f = setup(t);
  const first = f.candidate("first", 1);
  f.candidate("second", 2);
  await f.plan();
  first.pr.checks = "pending";
  await f.merge();
  assert.deepEqual(f.merges, []);
  first.pr.checks = "success";
  await f.merge();
  assert.deepEqual(f.mergedNumbers(), [1]);
  assert.equal(f.plans.length, 1);
});

test("a newly advanced target restarts cooldown when the live expiry check observes it", async (t) => {
  const f = setup(t);
  const start = f.state.now;
  f.candidate("first", 1);
  f.candidate("second", 2);
  await f.plan();
  await f.merge();
  f.state.now = start + 60_000;
  f.state.targetHealth = "success";
  await f.health();
  await f.merge();

  f.state.now = start + 6 * 60_000;
  f.state.targetSha = "external-target-advance";
  await f.merge();
  assert.deepEqual(f.mergedNumbers(), [1]);
  f.state.now = start + 11 * 60_000;
  await f.merge();
  assert.deepEqual(f.mergedNumbers(), [1, 2]);
  assert.equal(f.plans.length, 1);
});

test("opt-in target CI requires a fresh post-delay query even if all reported runs are initially green", async (t) => {
  const f = setup(t);
  const start = f.state.now;
  f.repo.target_ci_init_delay_seconds = 60;
  t.mock.method(Date, "now", () => f.state.now);
  const readHealth = f.github.masterHealth.bind(f.github);
  t.mock.method(
    f.github,
    "masterHealth",
    async (...args: Parameters<typeof readHealth>) => {
      const health = await readHealth(...args);
      f.state.now = start + 60_000;
      return health;
    },
  );
  f.candidate();
  await f.plan();
  // The live preflight starts before the deadline and returns after it.
  await f.merge();
  assert.deepEqual(f.mergedNumbers(), []);

  f.restart();
  await f.merge();
  assert.deepEqual(f.mergedNumbers(), []);
  await f.health();
  await f.merge();
  assert.deepEqual(f.mergedNumbers(), [1]);
});

test("missing target CI blocks eligible tickets across projects after the default grace period and reports each SHA once per issue", async (t) => {
  const f = setup(t, {
    siblings: [
      { id: "library", github: "owner/app", project: "Library", team: "LIB" },
    ],
  });
  const sibling = f.machine.config.repositories[1];
  sibling.states.ready_to_merge = "Approved in Library";
  sibling.states.blocked = "Needs Library Action";
  const start = f.state.now;
  t.mock.method(Date, "now", () => f.state.now);
  const { issue: first } = f.candidate("first", 1);
  await f.plan();
  const { issue: late } = f.candidate("late", 2, sibling);
  f.state.targetRunsMissing = true;

  const poll = async () => {
    await f.health();
    await f.merge();
    await f.machine.flush();
  };
  const comments = (id: string) =>
    f.linearWrites.flatMap(({ issueId, comment }) =>
      issueId === id && comment ? [comment] : [],
    );

  await poll();
  f.restart();
  f.state.now = start + 900_000 - 1;
  await poll();
  assert.equal(first.state, f.repo.states.ready_to_merge);
  assert.equal(late.state, sibling.states.ready_to_merge);
  assert.deepEqual(f.linearWrites, []);
  assert.deepEqual(f.mergedNumbers(), []);

  f.state.now++;
  await poll();
  assert.equal(first.state, f.repo.states.blocked);
  assert.equal(late.state, sibling.states.blocked);
  for (const issue of [first, late]) {
    const notes = comments(issue.id);
    assert.equal(notes.length, 1);
    assert.match(notes[0], /TARGET_CI_MISSING/);
    assert.match(notes[0], /\p{Script=Han}/u);
    assert.ok(notes[0].includes(f.state.targetSha));
  }
  assert.equal(f.plans.length, 1);
  assert.deepEqual(f.mergedNumbers(), []);

  f.restart();
  first.state = f.repo.states.ready_to_merge;
  await poll();
  assert.equal(first.state, f.repo.states.blocked);
  assert.equal(comments(first.id).length, 1);

  first.state = f.repo.states.ready_to_merge;
  f.state.targetSha = "new-target-without-ci";
  await poll();
  assert.equal(first.state, f.repo.states.ready_to_merge);
  f.state.now += 900_000;
  await poll();
  assert.equal(first.state, f.repo.states.blocked);
  assert.equal(comments(first.id).length, 2);
  assert.ok(comments(first.id)[1].includes(f.state.targetSha));
  assert.deepEqual(f.mergedNumbers(), []);
});

test("an explicit skip starts the post-merge cooldown only after the target CI grace period", async (t) => {
  const f = setup(t);
  f.repo.target_ci_init_delay_seconds = 10;
  f.machine.config.merge.cooldown_minutes = 1;
  t.mock.method(Date, "now", () => f.state.now);
  f.candidate("first", 1);
  f.candidate("second", 2);
  await f.health();
  await f.plan();
  f.state.now += 10_000;
  await f.health();
  await f.merge();
  assert.deepEqual(f.mergedNumbers(), [1]);

  f.state.targetRunsMissing = true;
  f.state.targetCommitMessage = "Update target branch [skip ci]";
  await f.health();
  await f.merge();
  f.state.now += 10_000;
  await f.health();
  await f.merge();
  assert.deepEqual(f.mergedNumbers(), [1]);

  f.state.now += 50_000;
  await f.merge();
  assert.deepEqual(f.mergedNumbers(), [1]);

  f.state.now += 10_000;
  f.state.targetSha = "target-advanced-at-cooldown-expiry";
  await f.merge();
  assert.deepEqual(f.mergedNumbers(), [1]);

  f.state.now += 10_000;
  await f.health();
  await f.merge();
  f.state.now += 60_000 - 1;
  await f.merge();
  assert.deepEqual(f.mergedNumbers(), [1]);
  f.state.now++;
  await f.merge();
  assert.deepEqual(f.mergedNumbers(), [1, 2]);
  assert.deepEqual(f.linearWrites, []);
});

test("a verified documentation-only target lets the next PR finish the normal cooldown and preflight", async (t) => {
  const f = setup(t);
  f.repo.target_ci_init_delay_seconds = 10;
  f.machine.config.merge.cooldown_minutes = 1;
  t.mock.method(Date, "now", () => f.state.now);
  const path = f.repo.path;
  const git = async (...args: string[]) => {
    const result = await runCommand("git", args, path);
    assert.equal(result.code, 0, result.stderr);
    return result.stdout.trim();
  };
  await git("init", "--quiet");
  await git("config", "user.email", "test@example.com");
  await git("config", "user.name", "Test");
  mkdirSync(join(path, ".github/workflows"), { recursive: true });
  writeFileSync(
    join(path, ".github/workflows/ci.yml"),
    `on: {push: {paths: ['src/**']}}
jobs: {ci: {runs-on: ubuntu-latest, steps: [{run: echo ok}]}}
`,
  );
  await git("add", ".github");
  await git("commit", "--quiet", "-m", "Set up CI");
  const before = await git("rev-parse", "HEAD");
  mkdirSync(join(path, "docs"));
  writeFileSync(join(path, "docs/guide.md"), "Documentation\n");
  await git("add", "docs");
  await git("commit", "--quiet", "-m", "Update guide");
  const sha = await git("rev-parse", "HEAD");
  const responses: Record<string, string> = {
    [`repos/${f.repo.github}/commits/${sha}`]: "Update guide",
    [`repos/${f.repo.github}/activity?ref=refs%2Fheads%2Fmaster&per_page=1&direction=desc`]:
      JSON.stringify([
        {
          activity_type: "pr_merge",
          ref: "refs/heads/master",
          before,
          after: sha,
        },
      ]),
  };
  let runReads = 0;
  const docsCi = new GitHub(gitConfig(f.repo), async (file, args, cwd) => {
    if (file === "git") return runCommand(file, args, cwd);
    if (args[0] === "run") {
      assert.equal(args[args.indexOf("--commit") + 1], sha);
      runReads++;
      return { code: 0, stderr: "", stdout: "[]" };
    }
    const key = args[1];
    assert.ok(Object.hasOwn(responses, key), `Unexpected command: ${key}`);
    return { code: 0, stderr: "", stdout: responses[key] };
  });
  const readHealth = f.github.masterHealth.bind(f.github);
  t.mock.method(
    f.github,
    "masterHealth",
    (options?: Parameters<typeof readHealth>[0]) =>
      options?.sha === sha ? docsCi.masterHealth(options) : readHealth(options),
  );
  f.candidate("first", 1);
  const { issue: second, pr } = f.candidate("second", 2);
  await f.health();
  await f.plan();
  f.state.now += 10_000;
  await f.health();
  await f.merge();
  assert.deepEqual(f.mergedNumbers(), [1]);

  f.state.targetSha = sha;
  await f.health();
  await f.merge();
  f.state.now += 10_000;
  await f.health();
  await f.merge();
  assert.equal(second.state, f.repo.states.ready_to_merge);
  assert.deepEqual(f.linearWrites, []);
  f.state.now += 59_999;
  await f.merge();
  assert.deepEqual(f.mergedNumbers(), [1]);

  const readsBeforeExpiry = runReads;
  f.state.now++;
  pr.checks = "pending";
  await f.merge();
  assert.ok(
    runReads > readsBeforeExpiry,
    "cooldown expiry rechecks the exact target",
  );
  assert.deepEqual(f.mergedNumbers(), [1]);

  pr.checks = "success";
  await f.merge();
  assert.deepEqual(f.mergedNumbers(), [1, 2]);
  assert.deepEqual(f.linearWrites, []);
});

function setupPrCi(
  t: TestContext,
  nodeTransport?: ConstructorParameters<typeof Machine>[6],
) {
  const ci = {
    rollup: [] as unknown,
    beforeView: () => {},
    required: undefined as CommandResult | undefined,
    mergeCalls: [] as string[][],
  };
  const prCommands: CommandRunner = async (file, args) => {
    assert.equal(file, "gh");
    const pr = f.prs.get(Number(args[2]))!;
    switch (args[1]) {
      case "view":
        ci.beforeView();
        return {
          code: 0,
          stderr: "",
          stdout: JSON.stringify({
            ...pr,
            headRefOid: pr.head,
            baseRefName: pr.base,
            headRefName: pr.branch,
            isDraft: pr.draft,
            statusCheckRollup: ci.rollup,
          }),
        };
      case "checks":
        assert.ok(args.includes("--required"));
        return (
          ci.required ?? {
            code: 1,
            stdout: "",
            stderr: `no checks reported on the '${pr.branch}' branch\n`,
          }
        );
      case "merge":
        ci.mergeCalls.push(args);
        await f.github.merge(pr.number, pr.head);
        return { code: 0, stdout: "", stderr: "" };
      default:
        throw new Error(`Unexpected gh command: ${args.join(" ")}`);
    }
  };
  const f = setup(t, { prCommands, nodeTransport });
  f.repo.pr_ci_init_delay_seconds = 60;
  t.mock.method(Date, "now", () => f.state.now);
  return { f, ci };
}

test("review waits for a fresh post-delay PR snapshot on the current head across restart", async (t) => {
  const { f, ci } = setupPrCi(t);
  const { issue, pr } = f.candidate();
  const leadWorktree = { head: pr.head, clean: true };
  t.mock.method(f.github, "worktreeStatus", async () => ({ ...leadWorktree }));
  issue.state = f.repo.states.review;
  const review = async () => {
    await (f.machine as any).reviews(f.repo, f.state.now);
    await f.machine.drain();
  };
  ci.rollup = [{ status: "COMPLETED", conclusion: "SUCCESS" }];
  await review();
  assert.equal(f.plans.length, 0, "early green checks still wait");

  f.state.now += 60_000;
  pr.head = "new-head";
  leadWorktree.head = pr.head;
  ci.rollup = [];
  await review();
  assert.equal(f.plans.length, 0, "a new head starts its own delay");

  f.state.now += 59_999;
  ci.beforeView = () => {
    f.state.now++;
  };
  await review();
  assert.equal(f.plans.length, 0, "a read spanning the deadline still waits");
  ci.beforeView = () => {};
  f.restart();

  for (const rollup of [undefined, null]) {
    ci.rollup = rollup;
    await review();
  }
  assert.equal(f.plans.length, 0, "missing and null rollups remain unknown");

  const ready = {
    outcome: "completed",
    result: { decision: "ready_to_merge", summary: "Approved" },
  };
  f.state.runner = async () => {
    ci.rollup = [{ status: "IN_PROGRESS" }];
    return ready;
  };
  ci.rollup = [];
  await review();
  assert.equal(f.plans.length, 1, "the empty rollup qualifies after restart");
  assert.equal(
    issue.state,
    f.repo.states.review,
    "new pending CI holds the handoff",
  );

  ci.rollup = [];
  f.state.runner = async ({ prompt }) => {
    const marker = prompt.match(/\[symphony-review [a-f0-9-]+ DECISION\]/)?.[0];
    assert.ok(marker);
    f.state.reviews.push({
      state: "COMMENTED",
      commitId: pr.head,
      body: marker.replace("DECISION", "ready_to_merge"),
    });
    return ready;
  };
  await review();
  assert.equal(issue.state, f.repo.states.ready_to_merge);
});

test("merge admits initialized empty PR CI and rechecks live CI, required checks, and the reviewed SHA", async (t) => {
  const { f, ci } = setupPrCi(t);
  const { pr } = f.candidate();
  f.machine.config.merge.group_interval_minutes = 1;
  await f.plan();
  assert.equal(f.plans.length, 0);
  f.state.now += 60_000;
  await f.plan();
  assert.equal(f.plans.length, 1);

  ci.rollup = [{ status: "COMPLETED", conclusion: "UNRECOGNIZED" }];
  await f.merge();
  assert.deepEqual(
    ci.mergeCalls,
    [],
    "a present unknown status holds preflight",
  );

  ci.rollup = [];
  const masterHealth = f.github.masterHealth;
  const target = t.mock.method(
    f.github,
    "masterHealth",
    async (...args: Parameters<typeof masterHealth>) => {
      ci.rollup = [{ status: "COMPLETED", conclusion: "FAILURE" }];
      return masterHealth(...args);
    },
  );
  await assert.rejects(f.merge(), /PR checks are failure/);
  target.mock.restore();

  ci.rollup = [];
  ci.required = { code: 0, stdout: '[{"bucket":"pending"}]', stderr: "" };
  await assert.rejects(f.merge(), /Required checks have not passed/);
  assert.deepEqual(ci.mergeCalls, []);

  ci.required = undefined;
  await f.merge();
  assert.deepEqual(f.mergedNumbers(), [1]);
  assert.deepEqual(ci.mergeCalls[0], [
    "pr",
    "merge",
    "1",
    "--squash",
    "--match-head-commit",
    pr.head,
    "--repo",
    f.repo.github,
  ]);
});

for (const outcome of ["interrupted", "failed"] as const) {
  test(`${outcome} merge planning recovers the admitted group and completed planning survives restart`, async (t) => {
    const f = setup(t);
    const start = f.state.now;
    f.candidate("first", 1);
    const complete = f.state.runner;
    f.state.runner = async (input: any) => {
      input.onThread("planning-thread");
      return { outcome, error: "Planner interrupted before its decision" };
    };
    await f.plan();
    assert.equal(f.plans.length, 1);
    assert.deepEqual(f.merges, []);

    f.candidate("late", 2);
    f.state.runner = complete;
    f.restart();
    await f.plan();
    assert.equal(f.plans.length, 2);
    assert.match(f.plans[1].prompt, /"issueId":"first"/);
    assert.doesNotMatch(f.plans[1].prompt, /"issueId":"late"/);
    if (outcome === "interrupted")
      assert.equal(f.plans[1].threadId, "planning-thread");

    f.restart();
    await f.merge();
    assert.deepEqual(f.mergedNumbers(), [1]);
    assert.equal(
      f.plans.length,
      2,
      "completed planning is reused after restart",
    );
    f.state.now = start + 60_000;
    f.state.targetHealth = "success";
    await f.health();
    await f.merge();
    f.restart();
    f.state.now = start + 6 * 60_000;
    await f.merge();
    await f.merge();
    assert.equal(
      f.plans.length,
      2,
      "settling and the admission deadline survive restart",
    );
    f.state.now = start + 30 * 60_000;
    await f.plan();
    assert.equal(f.plans.length, 3);
    await f.merge();
    assert.deepEqual(f.mergedNumbers(), [1, 2]);
  });
}

test("restart recovers a confirmed merge after Linear becomes Done and settles it only once", async (t) => {
  const f = setup(t);
  const start = f.state.now;
  const first = f.candidate("first", 1);
  f.candidate("second", 2);
  await f.plan();

  // GitHub and Linear completed the merge before the runner persisted its result.
  first.pr.state = "MERGED";
  first.issue.state = f.repo.states.done;
  f.state.targetSha = "externally-confirmed-merge";
  f.state.targetHealth = "pending";
  await f.health();
  f.restart();
  await f.merge();
  await f.merge();
  assert.deepEqual(f.mergedNumbers(), []);

  f.state.now = start + 60_000;
  f.state.targetHealth = "success";
  await f.health();
  await f.merge();
  assert.deepEqual(
    f.mergedNumbers(),
    [],
    "the recovered merge still requires its post-CI cooldown",
  );
  f.restart();
  f.state.now = start + 6 * 60_000;
  await f.merge();
  assert.deepEqual(
    f.mergedNumbers(),
    [2],
    "the consumed merged member does not restart observation",
  );
  assert.equal(f.plans.length, 1);
});

test("zero cooldown still refreshes target CI when recovering an unrecorded merge", async (t) => {
  const f = setup(t);
  f.machine.config.merge.cooldown_minutes = 0;
  const first = f.candidate("first", 1);
  f.candidate("second", 2);
  await f.plan();
  first.pr.state = "MERGED";
  first.issue.state = f.repo.states.done;
  f.state.targetSha = "recovered-target";
  f.state.targetHealth = "pending";
  f.restart();
  await f.merge();
  await f.merge();
  assert.deepEqual(f.mergedNumbers(), []);
  f.state.targetHealth = "success";
  await f.health();
  await f.merge();
  assert.deepEqual(f.mergedNumbers(), [2]);
});

test("reloaded merge intervals move the deadline and cooldown uses elapsed healthy time", async (t) => {
  const f = setup(t);
  const start = f.state.now;
  await f.plan();
  f.candidate("first", 1);
  f.candidate("second", 2);
  f.state.now = start + 10 * 60_000;
  const next = structuredClone(f.machine.config);
  next.merge.group_interval_minutes = 60;
  f.machine.reload(next);
  f.state.now = start + 30 * 60_000;
  await f.plan();
  assert.equal(
    f.plans.length,
    0,
    "reload replaces the previous interval's deadline",
  );
  f.state.now = start + 60 * 60_000;
  await f.plan();
  assert.equal(f.plans.length, 1);
  await f.merge();

  f.state.now = start + 61 * 60_000;
  f.state.targetHealth = "success";
  await f.health();
  await f.merge();
  f.state.now = start + 63 * 60_000;
  const slower = structuredClone(f.machine.config);
  slower.merge.cooldown_minutes = 10;
  f.machine.reload(slower);
  f.state.now = start + 66 * 60_000;
  await f.merge();
  assert.deepEqual(f.mergedNumbers(), [1]);
  f.state.now = start + 71 * 60_000;
  await f.merge();
  assert.deepEqual(
    f.mergedNumbers(),
    [1, 2],
    "reload keeps the original healthy-since time",
  );
});

test("a consumed normal-group repair can be planned again after Lead returns it Ready", async (t) => {
  const f = setup(t);
  f.candidate("ordinary", 1);
  const repair = f.candidate("repair", 2);
  f.store.set(`repair:${f.repo.id}`, repair.issue.id);
  await f.plan();

  f.state.targetHealth = "failure";
  repair.issue.title = `[CI repair] ${f.repo.id} ${f.state.targetSha.slice(0, 12)}`;
  await f.health();
  repair.pr.head = "repair-head-after-planning";
  await f.merge();
  await f.machine.flush();
  assert.equal(repair.issue.state, f.repo.states.todo);
  assert.deepEqual(f.mergedNumbers(), []);

  repair.issue.state = f.repo.states.ready_to_merge;
  f.state.now += 60_000;
  await f.plan();
  assert.equal(
    f.plans.length,
    2,
    "consumed membership does not prevent checked repair re-admission",
  );
  assert.match(f.plans[1].prompt, /"head":"repair-head-after-planning"/);
  await f.merge();
  assert.deepEqual(f.mergedNumbers(), [2]);
});

test("a separately planned CI repair can unblock a failed target inside an active normal group", async (t) => {
  const f = setup(t);
  const start = f.state.now;
  f.candidate("first", 1);
  f.candidate("second", 2);
  await f.plan();
  await f.merge();
  assert.deepEqual(f.mergedNumbers(), [1]);

  f.state.now = start + 60_000;
  f.state.targetHealth = "failure";
  const repair = f.candidate("repair", 3);
  repair.issue.title = `[CI repair] ${f.repo.id} ${f.state.targetSha.slice(0, 12)}`;
  repair.pr.checks = "pending";
  await f.health();
  await f.plan();
  assert.equal(
    f.plans.length,
    1,
    "repair PR checks still gate planning and merging",
  );
  assert.deepEqual(f.mergedNumbers(), [1]);
  repair.pr.checks = "success";
  await f.plan();
  assert.equal(
    f.plans.length,
    2,
    "the repair is independently planned while the normal group waits",
  );
  assert.match(f.plans[1].prompt, /"issueId":"repair"/);
  assert.doesNotMatch(f.plans[1].prompt, /"issueId":"second"/);
  repair.pr.head = "repair-head-after-emergency-planning";
  await f.merge();
  await f.machine.flush();
  assert.equal(repair.issue.state, f.repo.states.todo);
  assert.deepEqual(f.mergedNumbers(), [1]);
  repair.issue.state = f.repo.states.ready_to_merge;
  await f.plan();
  assert.equal(
    f.plans.length,
    3,
    "a dropped repair group does not monopolize the failed-target recovery path",
  );
  await f.merge();
  assert.deepEqual(f.mergedNumbers(), [1, 3]);

  f.state.now = start + 2 * 60_000;
  await f.health();
  await f.merge();
  assert.deepEqual(
    f.mergedNumbers(),
    [1, 3],
    "normal work still waits for the repaired target's CI",
  );
  f.state.targetHealth = "success";
  await f.health();
  await f.merge();
  f.state.now = start + 7 * 60_000 - 1;
  await f.merge();
  assert.deepEqual(f.mergedNumbers(), [1, 3]);
  f.state.now++;
  await f.merge();
  await f.merge();
  assert.deepEqual(f.mergedNumbers(), [1, 3, 2]);
  assert.equal(
    f.plans.length,
    3,
    "the original normal plan resumes without replanning",
  );
});

test("projects sharing a branch admit one fixed group and share its CI observation across restart", async (t) => {
  const f = setup(t, {
    siblings: [
      { id: "library", github: "OWNER/APP", project: "Library", team: "LIB" },
    ],
  });
  const sibling = f.machine.config.repositories[1];
  sibling.states.ready_to_merge = "Approved in Library";
  f.machine.config.maintenance.enabled = false;
  const start = f.state.now;
  f.candidate("library-first", 1, sibling);
  f.candidate("app-second", 2);
  await f.machine.tick(start);
  await f.machine.drain();
  assert.equal(
    f.state.targetReads,
    1,
    "the first poll reads their target once",
  );
  assert.equal(f.plans.length, 1);
  assert.match(f.plans[0].prompt, /"issueId":"library-first"/);
  assert.match(f.plans[0].prompt, /"issueId":"app-second"/);
  await f.merge();
  assert.deepEqual(f.mergedNumbers(), [1]);

  const reordered = structuredClone(f.machine.config);
  reordered.repositories.reverse();
  f.restart(reordered);
  f.state.now = start + 60_000;
  f.state.targetHealth = "success";
  await f.health(sibling);
  await f.merge(sibling);
  assert.deepEqual(f.mergedNumbers(), [1]);
  f.state.now = start + 6 * 60_000;
  await f.merge(sibling);
  assert.deepEqual(f.mergedNumbers(), [1, 2]);
  assert.equal(f.plans.length, 1);
});

test("a failed shared target keeps one repair issue while project order changes", async (t) => {
  const f = setup(t, {
    siblings: [
      { id: "library", github: "owner/app", project: "Library", team: "LIB" },
    ],
  });
  const sibling = f.machine.config.repositories[1];
  f.machine.config.maintenance.enabled = false;
  f.state.targetHealth = "failure";
  f.candidate("library-ordinary", 1, sibling);
  await f.machine.tick(f.state.now);
  await f.machine.drain();
  assert.equal(f.createdIssues.length, 1);
  const repairId = f.createdIssues[0].id;

  const reordered = structuredClone(f.machine.config);
  reordered.repositories.reverse();
  f.restart(reordered);
  f.state.now += 60_000;
  await f.health(sibling);
  assert.equal(f.createdIssues.length, 1);

  const repair = f.candidate(repairId, 2);
  await f.merge(sibling);
  await f.machine.drain();
  assert.match(f.plans.at(-1).prompt, /"issueId":"repair-1"/);
  await f.merge(sibling);
  assert.deepEqual(f.mergedNumbers(), [repair.pr.number]);
});

test("adding a second project preserves an existing target observation", async (t) => {
  const f = setup(t);
  const start = f.state.now;
  f.candidate("first", 1);
  f.candidate("second", 2);
  await f.plan();
  await f.merge();
  assert.deepEqual(f.mergedNumbers(), [1]);

  const expanded = structuredClone(f.machine.config);
  const sibling = {
    ...expanded.repositories[0],
    id: "library",
    project: "Library",
  };
  expanded.repositories.unshift(sibling);
  f.restart(expanded);
  f.state.targetHealth = "success";
  f.state.now = start + 60_000;
  await f.health(sibling);
  await f.merge(sibling);
  assert.deepEqual(f.mergedNumbers(), [1]);
  f.state.now = start + 6 * 60_000;
  await f.merge(sibling);
  assert.deepEqual(f.mergedNumbers(), [1, 2]);
  assert.equal(f.plans.length, 1);
});

test("a disconnected merge resumes the original operation before admitting any later merge", async (t) => {
  const operations: Array<{ node: string; id: string; existingOnly: boolean }> =
    [];
  let dispatched: string | undefined;
  let plans = 0;
  const nodeTransport = {
    status: () => ({ online: true }),
    hasCommand: (node: string, id: string) =>
      node === "runner-a" && id === dispatched,
    acknowledge() {},
    async dispatch(node: string, id: string, command: any, options: any) {
      if (command.kind === "run") {
        plans++;
        return {
          outcome: "completed",
          result: {
            decision: "done",
            issueIds: ["first", "second"],
            summary: "Plan",
          },
        };
      }
      assert.equal(command.kind, "merge");
      assert.equal(command.prNumber, 1);
      operations.push({
        node,
        id,
        existingOnly: options?.existingOnly === true,
      });
      if (!options?.existingOnly) {
        assert.equal(command.ciInitialized, true);
        assert.equal(command.expectedHead, f.prs.get(1)!.head);
        dispatched = id;
        throw new NodeUnavailableError("Disconnected after claim");
      }
      f.prs.get(1)!.state = "MERGED";
      f.state.targetSha = "target-after-remote-merge";
      f.state.targetHealth = "pending";
    },
  } as any;
  const { f } = setupPrCi(t, nodeTransport);
  f.repo.nodes = { merge: "runner-a" };
  f.machine.config.merge.group_interval_minutes = 1;
  const first = f.candidate("first", 1);
  f.candidate("second", 2);
  await f.plan();
  assert.equal(plans, 0);
  f.state.now += 60_000;
  await f.plan();
  assert.equal(plans, 1);
  await f.merge();
  assert.equal(operations.length, 1);
  first.issue.state = f.repo.states.done;

  const moved = structuredClone(f.machine.config);
  moved.repositories[0].nodes = { merge: "runner-b" };
  f.restart(moved);
  await f.merge(moved.repositories[0]);
  await f.merge(moved.repositories[0]);
  assert.deepEqual(operations, [
    { node: "runner-a", id: dispatched, existingOnly: false },
    { node: "runner-a", id: dispatched, existingOnly: true },
  ]);
  assert.equal(f.prs.get(2)!.state, "OPEN");
});

test("the Antigravity merge planner only returns order and cannot bypass the coordinator's head check", async (t) => {
  const f = setup(t);
  f.repo.agents = {
    merge: {
      provider: "antigravity",
      model: "gemini-4-hydrogen-low",
      reasoning: "low",
    },
  };
  const item = f.candidate();
  await f.plan();
  assert.equal(f.plans.length, 0);
  assert.equal(f.agyPlans.length, 1);
  assert.equal(f.merges.length, 0);
  item.pr.head = "new-unreviewed-head";
  await f.merge();
  assert.equal(f.merges.length, 0);
});
