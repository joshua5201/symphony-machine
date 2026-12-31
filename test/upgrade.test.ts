import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

const project = resolve(import.meta.dirname, "..");
const fixtures = join(import.meta.dirname, "fixtures");
const repository = "owner/repo";
const origin = `https://github.com/${repository}.git`;
const loader = ["--import", "tsx"];
const commandTimeout = 30_000;

function shellQuote(value: string) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function fleet(t: TestContext, alternateAgy = false) {
  const tmuxBinary = execFileSync("sh", ["-c", "command -v tmux"], {
    encoding: "utf8",
    timeout: 5_000,
  }).trim();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "symphony-upgrade-")));
  const bare = join(root, "remote.git");
  const seed = join(root, "seed");
  const bin = join(root, "bin");
  const socket = root.split("/").at(-1)!;
  const env = {
    HOME: root,
    PATH: `${bin}:${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`,
    GIT_CONFIG_NOSYSTEM: "1",
    UPGRADE_TEST_ROOT: root,
    UPGRADE_TEST_TMUX: tmuxBinary,
    UPGRADE_TEST_SOCKET: socket,
  };
  const tmux = (...args: string[]) =>
    execFileSync("tmux", args, {
      env,
      encoding: "utf8",
      timeout: 5_000,
    }).trim();
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      env,
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const file = (name: string) => join(root, name);
  const set = (name: string, value = "") => writeFileSync(file(name), value);
  const remove = (name: string) => rmSync(file(name), { force: true });
  const events = () =>
    readFileSync(file("events"), "utf8").trim().split("\n").filter(Boolean);
  const signals = () => events().filter((event) => event.endsWith(" SIGINT"));
  t.after(() => {
    spawnSync(tmuxBinary, ["-L", socket, "kill-server"], {
      env,
      stdio: "ignore",
      timeout: 5_000,
    });
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(bin);
  const tool = join(fixtures, "upgrade-tool.sh");
  for (const name of ["tmux", "ssh", "gh", "npm", "agy"]) {
    writeFileSync(join(bin, name), readFileSync(tool), { mode: 0o755 });
  }
  const other = file("other agy");
  writeFileSync(other, "#!/bin/sh\necho 1.0.0\n", { mode: 0o755 });
  const codex = file("npm/@openai/codex/bin/codex.js");
  mkdirSync(dirname(codex), { recursive: true });
  writeFileSync(codex, readFileSync(tool), { mode: 0o755 });
  symlinkSync(codex, join(bin, "codex"));
  set("events");
  set("codex-version", "1.0.0\n");
  set("agy-version", "1.0.0\n");

  git(root, "config", "--global", "user.name", "Upgrade Test");
  git(root, "config", "--global", "user.email", "upgrade@example.invalid");
  git(root, "config", "--global", `url.file://${bare}.insteadOf`, origin);
  git(root, "init", "--bare", "--initial-branch=main", bare);
  git(root, "init", "--initial-branch=main", seed);
  mkdirSync(join(seed, "src"));
  for (const name of readdirSync(join(project, "src")).filter(
    (name) => name === "config.ts" || /^upgrade.*\.ts$/.test(name),
  )) {
    copyFileSync(join(project, "src", name), join(seed, "src", name));
  }
  copyFileSync(join(fixtures, "upgrade-process.mjs"), join(seed, "src/cli.ts"));
  writeFileSync(join(seed, "package.json"), '{"type":"module"}\n');
  writeFileSync(join(seed, ".gitignore"), "node_modules\n");
  writeFileSync(join(seed, "revision"), "base");
  git(seed, "add", ".");
  git(seed, "commit", "-m", "fixture baseline");
  git(seed, "remote", "add", "origin", origin);
  git(seed, "push", "origin", "main");
  const base = git(seed, "rev-parse", "HEAD");
  set("verified", base);

  function host(name: "master" | "worker", agents: ("codex" | "agy")[]) {
    const dir = file(`${name} checkout`);
    const control = file(`${name} control`);
    const config = file(`${name} settings.json`);
    const session = name;
    mkdirSync(control, { mode: 0o700 });
    writeFileSync(
      config,
      JSON.stringify({
        shared: root,
        paused: name === "master",
        antigravity: { command: alternateAgy ? other : join(bin, "agy") },
      }),
      { mode: 0o600 },
    );
    git(root, "clone", origin, dir);
    symlinkSync(join(project, "node_modules"), join(dir, "node_modules"));
    const launch = [
      "node",
      ...loader,
      "src/cli.ts",
      name === "master" ? "run" : "worker",
      "--config",
      config,
    ];
    tmux(
      "new-session",
      "-d",
      "-s",
      session,
      "-c",
      dir,
      "-e",
      `SYMPHONY_UPGRADE_DIR=${control}`,
      "-e",
      `PATH=${env.PATH}`,
      `exec ${launch.map(shellQuote).join(" ")}`,
    );
    tmux("set-option", "-t", session, "remain-on-exit", "on");
    return { dir, control, config, path: env.PATH, session, agents };
  }
  const master = host("master", ["codex"]);
  const worker = {
    ...host("worker", ["agy"]),
    ssh: "fixture-worker",
    slug: "test-worker",
  };
  const config = file("upgrade.json");
  writeFileSync(
    config,
    JSON.stringify({ repository, branch: "main", master, workers: [worker] }),
    { mode: 0o600 },
  );

  function pane(session: string) {
    const [id, pid, dead] = tmux(
      "display-message",
      "-p",
      "-t",
      `=${session}:`,
      "#{pane_id} #{pane_pid} #{pane_dead}",
    ).split(" ");
    return { id, pid, dead: dead === "1" };
  }
  function diagnostic() {
    return `${events().join("\n")}\n${[master, worker]
      .map(({ session }) => {
        try {
          return tmux("capture-pane", "-p", "-t", `=${session}:`);
        } catch {
          return `Cannot capture ${session} pane`;
        }
      })
      .join("\n")}`;
  }
  async function waitFor(event: string) {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (events().includes(event)) return;
      await sleep(20);
    }
    assert.fail(`Missing ${event}\n${diagnostic()}`);
  }
  function advance(verified = true) {
    writeFileSync(join(seed, "revision"), "new revision");
    git(seed, "commit", "-am", "fixture next version");
    git(seed, "push", "origin", "main");
    const head = git(seed, "rev-parse", "HEAD");
    if (verified) set("verified", head);
    return head;
  }
  function run(...flags: string[]) {
    const child = spawn(
      process.execPath,
      [...loader, "src/upgrade.ts", "--config", config, ...flags],
      {
        cwd: project,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: commandTimeout,
      },
    );
    let output = "";
    for (const stream of [child.stdout, child.stderr])
      stream.setEncoding("utf8").on("data", (data: string) => {
        output += data;
      });
    return new Promise<{ code: number | null; output: string }>(
      (resolveResult, reject) => {
        child.on("error", reject);
        child.on("close", (code, signal) => {
          if (signal)
            reject(
              new Error(
                `Upgrade exited with ${signal}\n${output}\n${diagnostic()}`,
              ),
            );
          else resolveResult({ code, output });
        });
      },
    );
  }
  await Promise.all([
    waitFor(`master ready ${base} paused`),
    waitFor(`worker ready ${base} unpaused`),
  ]);
  return {
    file,
    set,
    remove,
    events,
    signals,
    master,
    worker,
    pane,
    git,
    base,
    advance,
    run,
    waitFor,
  };
}

function expectResult(
  result: { code: number | null; output: string },
  code: number,
  text: RegExp,
) {
  assert.equal(result.code, code, result.output);
  assert.match(result.output, text);
}

test("preflight distinguishes no update from offline, dirty, divergent or unverified checkouts", async (t) => {
  const f = await fleet(t);
  expectResult(await f.run(), 0, /skip|current|same|up.to.date/i);
  const head = f.advance(false);
  expectResult(await f.run(), 1, /verif|merged|github/i);
  f.set("verified", head);

  f.set("offline");
  expectResult(await f.run(), 1, /ssh|fixture-worker|test-worker|offline/i);
  f.remove("offline");
  writeFileSync(join(f.worker.dir, "dirty"), "keep me");
  expectResult(await f.run(), 1, /dirty|clean/i);
  rmSync(join(f.worker.dir, "dirty"));
  f.git(
    f.worker.dir,
    "commit",
    "--allow-empty",
    "-m",
    "local diverged revision",
  );
  expectResult(await f.run(), 1, /fast.forward|diverg/i);
  assert.deepEqual(f.signals(), []);
  assert.equal(f.git(f.master.dir, "rev-parse", "HEAD"), f.base);
});

test("manual upgrade drains and accounts for an active result before restarting the same paused fleet", async (t) => {
  const f = await fleet(t);
  const masterPane = f.pane("master");
  const workerPane = f.pane("worker");
  const head = f.advance();
  f.set("active-task");
  const first = f.run();
  let result;
  try {
    await f.waitFor("master SIGINT");
    assert.deepEqual(f.signals(), ["master SIGINT"]);
    expectResult(await f.run(), 0, /another|overlap|running|lock/i);
  } finally {
    f.set("release-task");
    result = await first;
  }
  expectResult(result, 0, /upgrad|updated|restart/i);
  await f.waitFor("master dispatch enabled " + head);
  const events = f.events();
  assert.ok(events.includes("master admission closed"), events.join("\n"));
  assert.ok(
    events.indexOf("master admission closed") < events.indexOf("master SIGINT"),
    events.join("\n"),
  );
  assert.ok(
    events.includes("master task completed and recorded"),
    events.join("\n"),
  );
  assert.ok(
    events.indexOf("master task completed and recorded") <
      events.indexOf("worker SIGINT"),
    events.join("\n"),
  );
  assert.deepEqual(f.signals(), ["master SIGINT", "worker SIGINT"]);
  await Promise.all([
    f.waitFor(`master ready ${head} paused`),
    f.waitFor(`worker ready ${head} unpaused`),
  ]);
  for (const [session, before] of [
    ["master", masterPane],
    ["worker", workerPane],
  ] as const) {
    const after = f.pane(session);
    assert.equal(after.id, before.id);
    assert.notEqual(after.pid, before.pid);
    assert.equal(after.dead, false);
  }
});

test("noninteractive cron skips a busy fleet then updates Symphony and both selected tools in one drain", async (t) => {
  const f = await fleet(t);
  const head = f.advance();
  f.set("active-task");
  expectResult(await f.run("--cron", "--all"), 0, /busy|idle|skip/i);
  assert.deepEqual(f.signals(), []);
  assert.ok(!f.events().some((event) => event.endsWith("updater")));
  f.remove("active-task");

  const socket = join(f.master.control, "control.sock");
  renameSync(socket, `${socket}.hidden`);
  try {
    expectResult(await f.run("--cron", "--all"), 0, /busy|idle|skip/i);
    assert.deepEqual(f.signals(), []);
  } finally {
    renameSync(`${socket}.hidden`, socket);
  }

  const result = await f.run("--cron", "--all");
  expectResult(result, 0, /upgrad|updated|restart/i);
  expectResult(result, 0, /codex.*1\.0\.0.*2\.0\.0/i);
  expectResult(result, 0, /agy.*1\.0\.0.*2\.0\.0/i);
  assert.deepEqual(f.signals(), ["master SIGINT", "worker SIGINT"]);
  for (const tool of ["codex", "agy"]) {
    assert.equal(
      f.events().filter((event) => event === `${tool} updater`).length,
      1,
    );
  }
  await Promise.all([
    f.waitFor(`master ready ${head} paused`),
    f.waitFor(`worker ready ${head} unpaused`),
  ]);
});

test("partial Git update leaves both panes stopped and identifies the host needing recovery", async (t) => {
  const f = await fleet(t);
  const head = f.advance();
  const hooks = f.file("hooks");
  mkdirSync(hooks);
  writeFileSync(
    join(hooks, "reference-transaction"),
    `#!/bin/sh
if [ "$1" = prepared ]; then
  while read -r old new ref; do
    if [ "$ref" = refs/heads/main ]; then exit 1; fi
  done
fi
`,
    { mode: 0o755 },
  );
  f.git(f.worker.dir, "config", "core.hooksPath", hooks);
  const result = await f.run();
  expectResult(result, 1, /worker/i);
  expectResult(result, 1, /recover|remain|stopped/i);
  assert.deepEqual(f.signals(), ["master SIGINT", "worker SIGINT"]);
  assert.equal(f.git(f.master.dir, "rev-parse", "HEAD"), head);
  assert.equal(f.git(f.worker.dir, "rev-parse", "HEAD"), f.base);
  assert.equal(f.pane("master").dead, true);
  assert.equal(f.pane("worker").dead, true);
});

test("manual tool-only update recovers from a failed updater while the old tool still runs", async (t) => {
  const f = await fleet(t);
  f.advance();
  f.set("codex-update-fails");
  const result = await f.run("--agents");
  expectResult(result, 1, /codex.*1\.0\.0/i);
  expectResult(result, 1, /agy.*1\.0\.0.*2\.0\.0/i);
  assert.deepEqual(f.signals(), ["master SIGINT", "worker SIGINT"]);
  assert.equal(f.pane("master").dead, false);
  assert.equal(f.pane("worker").dead, false);
  assert.equal(f.git(f.master.dir, "rev-parse", "HEAD"), f.base);
  assert.equal(f.git(f.worker.dir, "rev-parse", "HEAD"), f.base);
});

test("cron tool-only update leaves the fleet stopped if a required tool cannot launch", async (t) => {
  const f = await fleet(t);
  f.set("agy-update-breaks");
  const result = await f.run("--cron", "--agents");
  expectResult(result, 1, /agy/i);
  expectResult(result, 1, /recover|remain|stopped/i);
  assert.deepEqual(f.signals(), ["master SIGINT", "worker SIGINT"]);
  assert.equal(f.pane("master").dead, true);
  assert.equal(f.pane("worker").dead, true);
});

test("a different configured CLI fails preflight before touching either installation", async (t) => {
  const f = await fleet(t, true);
  expectResult(await f.run("--agents"), 1, /agy.*mismatch.*PATH/i);
  assert.deepEqual(f.signals(), []);
  assert.ok(!f.events().some((event) => event.endsWith("updater")));
});

test("a running worker that fails to reconnect leaves the restarted master holding dispatch", async (t) => {
  const f = await fleet(t);
  const head = f.advance();
  f.set("disconnect");
  const result = await f.run();
  expectResult(result, 1, /connections.*test-worker/i);
  assert.equal(f.pane("master").dead, false);
  assert.equal(f.pane("worker").dead, false);
  assert.ok(f.events().includes("master ready " + head + " paused"));
  assert.ok(!f.events().includes("master dispatch enabled " + head));
});

test("a pending worker YAML command change blocks the update before shutdown", async (t) => {
  const f = await fleet(t);
  const file = f.worker.config;
  const settings = JSON.parse(readFileSync(file, "utf8"));
  settings.antigravity.command = f.file("other agy");
  writeFileSync(file, JSON.stringify(settings));
  expectResult(await f.run("--agents"), 1, /agy.*mismatch/i);
  assert.deepEqual(f.signals(), []);
  assert.ok(!f.events().some((event) => event.endsWith("updater")));
});

test("a restarted worker using a different CLI prevents dispatch recovery", async (t) => {
  const f = await fleet(t);
  f.set("switch-on-start");
  expectResult(
    await f.run("--agents"),
    1,
    /test-worker start failed.*agy.*mismatch/i,
  );
  assert.equal(f.pane("master").dead, true);
});
