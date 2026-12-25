import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  gitConfig,
  legacyStageRoute,
  loadConfig,
  loadWorkerConfig,
  stageRoute,
} from "../src/config.js";

test("worktrees default inside each repository while explicit roots retain config-relative resolution", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "symphony-config-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configPath = join(directory, "config.json");
  const explicitRoot = join(directory, "external-worktrees");
  await writeFile(
    configPath,
    JSON.stringify({
      data_dir: "runtime-data",
      repositories: [
        {
          id: "default",
          path: "projects/default",
          github: "demo/default",
          team: "Demo",
          project: "Default",
        },
        {
          id: "relative",
          path: "projects/relative",
          github: "demo/relative",
          team: "Demo",
          project: "Relative",
          worktree_root: "custom-worktrees",
          states: { ready_to_merge: "Merge queue" },
          concurrency: { execution_tickets: 1, reviews: 2 },
        },
        {
          id: "absolute",
          path: "projects/absolute",
          github: "demo/absolute",
          team: "Demo",
          project: "Absolute",
          worktree_root: explicitRoot,
          concurrency: { maintenance_scans: 2 },
        },
      ],
    }),
  );
  const config = loadConfig(configPath);
  assert.deepEqual(config.merge, {
    group_interval_minutes: 30,
    cooldown_minutes: 5,
  });
  const [defaultRepo, relativeRepo, absoluteRepo] = config.repositories;
  assert.equal(defaultRepo.path, join(directory, "projects", "default"));
  assert.equal(
    defaultRepo.worktree_root,
    join(defaultRepo.path, ".symphony", "worktrees"),
  );
  assert.equal(gitConfig(defaultRepo).worktreeRoot, defaultRepo.worktree_root);
  assert.equal(relativeRepo.worktree_root, join(directory, "custom-worktrees"));
  assert.equal(absoluteRepo.worktree_root, explicitRoot);
  assert.equal(config.data_dir, join(directory, "runtime-data"));
  assert.equal(defaultRepo.states.ready_to_merge, "Ready to merge");
  assert.equal(relativeRepo.states.ready_to_merge, "Merge queue");
  assert.equal(relativeRepo.states.review, "In Review");
  assert.deepEqual(defaultRepo.concurrency, {
    execution_tickets: 3,
    reviews: 1,
    maintenance_scans: 1,
  });
  assert.deepEqual(relativeRepo.concurrency, {
    execution_tickets: 1,
    reviews: 2,
    maintenance_scans: 1,
  });
  assert.deepEqual(absoluteRepo.concurrency, {
    execution_tickets: 3,
    reviews: 1,
    maintenance_scans: 2,
  });
  await writeFile(
    configPath,
    `merge:\n  group_interval_minutes: 15\n  cooldown_minutes: 2\nrepositories:\n  - id: app\n    path: .\n    github: demo/app\n    team: Demo\n    project: App\n`,
  );
  assert.deepEqual(loadConfig(configPath).merge, {
    group_interval_minutes: 15,
    cooldown_minutes: 2,
  });
});

test("project routes use configured node identities and one policy for a shared target", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "symphony-routes-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "master.json");
  const master = {
    slug: "linux",
    nodes: [{ slug: "mac", key: "example-key" }],
  };
  const common = {
    path: ".",
    github: "example/tracker",
    branch: "main",
    team: "Demo",
    target_ci_init_delay_seconds: 60,
  };
  const android = {
    ...common,
    id: "android",
    project: "Android",
    pr_ci_init_delay_seconds: 30,
  };
  const ios = {
    ...common,
    id: "ios",
    project: "iOS",
    pr_ci_init_delay_seconds: 90,
    nodes: { lead: "mac", merge: "linux" },
  };
  const write = (second: typeof ios) =>
    writeFile(
      file,
      JSON.stringify({ master, repositories: [android, second] }),
    );
  await write(ios);
  assert.equal(loadConfig(file).repositories[1].nodes?.lead, "mac");
  await write({ ...ios, nodes: { ...ios.nodes, lead: "missing" } });
  assert.throws(() => loadConfig(file), /Unknown node missing/);
  await write({ ...ios, nodes: { ...ios.nodes, merge: "mac" } });
  assert.throws(() => loadConfig(file), /same merge node/);
  await write({ ...ios, target_ci_init_delay_seconds: 90 });
  assert.throws(
    () => loadConfig(file),
    /target CI|target_ci_init_delay_seconds/,
  );
});

test("CI initialization delays are opt-in positive numbers of seconds", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "symphony-config-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configPath = join(directory, "config.yaml");
  const repository = `repositories:\n  - id: app\n    path: .\n    github: demo/app\n    team: Demo\n    project: App\n`;
  await writeFile(configPath, repository);
  const defaults = loadConfig(configPath).repositories[0];
  assert.equal(defaults.target_ci_init_delay_seconds, undefined);
  assert.equal(defaults.pr_ci_init_delay_seconds, undefined);
  await writeFile(
    configPath,
    `${repository}    target_ci_init_delay_seconds: 60\n    pr_ci_init_delay_seconds: 30\n`,
  );
  const configured = loadConfig(configPath).repositories[0];
  assert.equal(configured.target_ci_init_delay_seconds, 60);
  assert.equal(configured.pr_ci_init_delay_seconds, 30);
  for (const field of [
    "target_ci_init_delay_seconds",
    "pr_ci_init_delay_seconds",
  ]) {
    await writeFile(configPath, `${repository}    ${field}: 0\n`);
    assert.throws(() => loadConfig(configPath), new RegExp(field));
  }
});

const repo = {
  id: "app",
  path: ".",
  github: "demo/app",
  team: "Demo",
  project: "App",
};

test("existing defaults and per-project provider selections resolve independently by stage", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "symphony-agents-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "master.json");
  const codex = {
    lead: { model: "gpt-5.6-sol", reasoning: "high" },
    review: { model: "gpt-6.2-sol", reasoning: "xhigh" },
  };
  const antigravity = { command: "/opt/bin/agy", linear_mcp_server: "linear" };
  const neon = {
    provider: "antigravity",
    model: "gemini-4-neon-high",
    reasoning: "high",
  };
  await writeFile(
    file,
    JSON.stringify({
      codex,
      antigravity,
      repositories: [
        { ...repo, agents: { lead: { reasoning: "medium" }, review: neon } },
        {
          ...repo,
          id: "service",
          github: "demo/service",
          project: "Service",
          agents: {
            lead: neon,
            implementation: { model: "gemini-4-carbon-low" },
            merge: neon,
          },
        },
        { ...repo, id: "legacy", github: "demo/legacy", project: "Legacy" },
      ],
    }),
  );
  const config = loadConfig(file);
  const [app, service, legacy] = config.repositories;
  assert.deepEqual(config.antigravity, antigravity);
  assert.deepEqual(stageRoute(config, app, "lead"), {
    provider: "codex",
    model: "gpt-5.6-sol",
    reasoning: "medium",
    implementation: config.codex.implementation,
  });
  assert.deepEqual(stageRoute(config, app, "review"), neon);
  assert.deepEqual(stageRoute(config, app, "merge"), {
    provider: "codex",
    ...codex.review,
  });
  assert.deepEqual(stageRoute(config, service, "lead"), {
    ...neon,
    implementation: { model: "gemini-4-carbon-low", reasoning: "low" },
  });
  assert.deepEqual(stageRoute(config, service, "review"), {
    provider: "codex",
    ...codex.review,
  });
  assert.deepEqual(stageRoute(config, service, "merge"), neon);
  assert.deepEqual(stageRoute(config, legacy, "lead"), {
    provider: "codex",
    ...codex.lead,
    implementation: config.codex.implementation,
  });
  assert.deepEqual(legacyStageRoute(config, "merge"), {
    provider: "codex",
    ...codex.review,
  });

  const workerFile = join(directory, "worker.json");
  const worker = {
    master_url: "https://master.example.com",
    slug: "worker",
    key: "example-key",
    repositories: { app: { path: "." } },
  };
  await writeFile(workerFile, JSON.stringify({ ...worker, antigravity }));
  assert.deepEqual(loadWorkerConfig(workerFile).antigravity, antigravity);
  await writeFile(workerFile, JSON.stringify(worker));
  assert.equal(loadWorkerConfig(workerFile).antigravity, undefined);
});

test("Lead and Implementation labels override only selected fields on the original route", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "symphony-labels-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "master.json");
  await writeFile(
    file,
    JSON.stringify({
      repositories: [
        {
          ...repo,
          agents: {
            lead: {
              provider: "antigravity",
              model: "gemini-4-neon-high",
              reasoning: "high",
            },
            implementation: {
              model: "gemini-4-carbon-medium",
              reasoning: "medium",
            },
          },
        },
      ],
    }),
  );
  const config = loadConfig(file);
  const [app] = config.repositories;
  const pinned = stageRoute(config, app, "lead");
  const updated = { ...app, agents: { lead: { provider: "codex" as const } } };
  assert.deepEqual(stageRoute(config, updated, "lead", [], pinned), pinned);
  const labels = [
    "Lead model/gemini-4-argon-high",
    "Implementation model/gemini-4-hydrogen-medium",
  ];
  assert.deepEqual(stageRoute(config, updated, "lead", labels, pinned), {
    provider: "antigravity",
    model: "gemini-4-argon-high",
    reasoning: "high",
    implementation: { model: "gemini-4-hydrogen-medium", reasoning: "medium" },
  });
  assert.deepEqual(
    stageRoute(
      config,
      updated,
      "lead",
      labels.map((label) => label.replace("/", " › ")),
      pinned,
    ),
    stageRoute(config, updated, "lead", labels, pinned),
  );
  const badImplementationLabels = [
    "Implementation reasoning/high",
    "Implementation reasoning/ultra",
  ];
  for (const modes of [
    [],
    ["Symphony mode/Direct"],
    ["Symphony mode › Direct"],
    ["Symphony mode › Delegated"],
    ["Delegated"],
    ["Direct"],
    ["Symphony mode/Delegated"],
  ]) {
    assert.deepEqual(
      stageRoute(config, app, "lead", [...modes, ...labels]),
      stageRoute(config, app, "lead", labels),
    );
    const route = stageRoute(config, app, "lead", [
      ...modes,
      ...badImplementationLabels,
    ]);
    assert.equal(route.implementation, undefined);
    assert.match(
      route.unavailableImplementation!.reason,
      /Conflicting Implementation reasoning/,
    );
  }
  assert.throws(
    () => stageRoute(config, app, "lead", ["Lead reasoning/low"]),
    /Lead reasoning label conflicts.*agents\.lead\.model/,
  );
  assert.throws(
    () => stageRoute(config, app, "lead", ["Lead speed/fast"]),
    /Lead speed labels are unsupported/,
  );
  assert.deepEqual(legacyStageRoute(config, "lead", ["Lead reasoning/high"]), {
    provider: "codex",
    model: config.codex.lead.model,
    reasoning: "high",
    implementation: config.codex.implementation,
  });
});

test("project routing rejects unsupported settings and shared merge route conflicts", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "symphony-agent-conflicts-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "master.json");
  const neon = {
    provider: "antigravity",
    model: "gemini-4-neon-high",
    reasoning: "high",
  };
  const write = (agents: object, other?: object) =>
    writeFile(
      file,
      JSON.stringify({
        repositories: [
          { ...repo, agents },
          ...(other
            ? [{ ...repo, id: "other", project: "Other", agents: other }]
            : []),
        ],
      }),
    );
  await write({ lead: neon, implementation: { provider: "codex" } });
  const config = loadConfig(file);
  assert.match(
    stageRoute(config, config.repositories[0], "lead")
      .unavailableImplementation!.reason,
    /agents\.implementation\.provider.*agents\.lead\.provider/,
  );
  await write({ review: { ...neon, speed: "fast" } });
  assert.throws(() => loadConfig(file), /speed/);
  await write({ review: { ...neon, reasoning: "ultra" } });
  assert.throws(
    () => loadConfig(file),
    /agents\.review\.reasoning.*antigravity/,
  );
  await write({ review: { ...neon, reasoning: "medium" } });
  assert.throws(() => loadConfig(file), /agents\.review\.reasoning.*conflicts/);
  await write({ review: { provider: "antigravity" } });
  assert.throws(() => loadConfig(file), /agents\.review\.model/);

  // Default and explicit settings agree when they resolve to the same route.
  await write(
    {},
    { merge: { provider: "codex", model: "gpt-6.2-sol", reasoning: "xhigh" } },
  );
  assert.doesNotThrow(() => loadConfig(file));
  await write({}, { merge: neon });
  assert.throws(() => loadConfig(file), /same agents\.merge\.provider/);
  await write(
    { merge: neon },
    { merge: { ...neon, model: "gemini-4-argon-high" } },
  );
  assert.throws(() => loadConfig(file), /same agents\.merge\.model/);
  await write({}, { merge: { reasoning: "high" } });
  assert.throws(() => loadConfig(file), /same agents\.merge\.reasoning/);
});
