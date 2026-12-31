import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import type { RunResult } from "../src/codex.js";
import { NodeTransport } from "../src/node-transport.js";
import { NodeWorker } from "../src/node-worker.js";
import { startUpgradeRuntime } from "../src/upgrade-runtime.js";

function temporary(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "symphony-upgrade-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function request(directory: string, payload: object) {
  return new Promise<{
    result: string;
    pid: number;
    busy: boolean;
    revision: string;
  }>((resolve, reject) => {
    const socket = createConnection(join(directory, "control.sock"));
    socket.on("error", reject);
    socket.on("connect", () => socket.end(JSON.stringify(payload) + "\n"));
    socket.setEncoding("utf8");
    let reply = "";
    socket.on("data", (chunk) => {
      reply += chunk;
    });
    socket.on("end", () => {
      try {
        assert.equal(reply.trimEnd().split("\n").length, 1);
        resolve(JSON.parse(reply));
      } catch (error) {
        reject(error);
      }
    });
  });
}

test(
  "upgrade socket verifies ownership, skips a cron race, and signals a manual drain once",
  { timeout: 5000 },
  async (t) => {
    const directory = temporary(t);
    const marker = join(directory, `drained-${process.pid}`);
    const revision = execFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    const pid = process.pid;
    const kill = t.mock.method(
      process,
      "kill",
      (target: number, signal: NodeJS.Signals) => {
        assert.equal(target, pid);
        assert.equal(signal, "SIGINT");
        assert.equal(stopping, true);
        return true;
      },
    );
    const oldDirectory = process.env.SYMPHONY_UPGRADE_DIR;
    process.env.SYMPHONY_UPGRADE_DIR = directory;
    t.after(() => {
      if (oldDirectory === undefined) delete process.env.SYMPHONY_UPGRADE_DIR;
      else process.env.SYMPHONY_UPGRADE_DIR = oldDirectory;
    });
    const config = join(directory, "master.yaml");
    let busy = false;
    let stopping = false;
    const options = {
      commands: { codex: process.execPath, agy: "/absent-test-agy" },
      role: "run" as const,
      config,
      slug: "master",
      nodes: ["worker"],
      status: () => ({ busy, online: ["worker"] }),
      stopping: () => stopping,
      stop: () => {
        stopping = true;
      },
    };
    writeFileSync(marker, "old proof");
    const runtime = await startUpgradeRuntime(options);
    assert(runtime);
    let finished = false;
    t.after(async () => {
      if (!finished) await runtime.finish(false);
    });
    assert.equal(existsSync(marker), false);
    await assert.rejects(startUpgradeRuntime(options), { code: "EADDRINUSE" });
    assert.deepEqual(await request(directory, { action: "status" }), {
      pid,
      commands: options.commands,
      installations: { codex: process.execPath },
      held: false,
      cwd: process.cwd(),
      pane: process.env.TMUX_PANE ?? "",
      role: "run",
      config,
      slug: "master",
      revision,
      nodes: ["worker"],
      online: ["worker"],
      execPath: process.execPath,
      argv: process.argv.slice(1),
      execArgv: process.execArgv,
      busy: false,
      result: "ready",
    });
    assert.equal(
      (await request(directory, { action: "stop", pid: pid + 1 })).result,
      "refused",
    );
    busy = true;
    assert.equal(
      (await request(directory, { action: "stop", pid, cron: true })).result,
      "busy",
    );
    assert.equal(stopping, false);

    for (let i = 0; i < 2; i++)
      assert.equal(
        (await request(directory, { action: "stop", pid })).result,
        "stopping",
      );
    assert.equal(kill.mock.callCount(), 1);
    assert.equal(existsSync(marker), false);
    busy = false;
    await runtime.finish(true);
    finished = true;
    assert.equal(readFileSync(marker, "utf8"), revision + "\n");
    assert.equal(existsSync(join(directory, "control.sock")), false);
  },
);

test(
  "remote work stays busy until the master records the result and the worker confirms its receipt",
  { timeout: 5000 },
  async (t) => {
    const directory = temporary(t);
    const master = new NodeTransport({
      path: join(directory, "state.sqlite"),
      nodes: [{ id: "worker", token: "test-key", repositories: ["repo"] }],
      port: 0,
    });
    t.after(() => master.close());
    const { port } = await master.start();
    let complete!: (result: RunResult) => void;
    const turn = new Promise<RunResult>((resolve) => {
      complete = resolve;
    });
    const worker = new NodeWorker({
      masterUrl: `http://127.0.0.1:${port}`,
      nodeId: "worker",
      token: "test-key",
      dataDir: directory,
      repositories: { repo: { path: directory } },
      codex: { failure: undefined, run: () => turn },
      workflow: join(directory, "WORKFLOW.md"),
    });
    await worker.pollOnce();
    const result = master.dispatch("worker", "drain-turn", {
      kind: "run",
      repoId: "repo",
      github: "example/repo",
      branch: "main",
      input: { prompt: "Continue assigned work" },
      paths: {
        repository: directory,
        workflow: join(directory, "WORKFLOW.md"),
      },
    });
    await worker.pollOnce();
    assert(worker.busy);
    assert(master.hasPendingCommands());
    complete({ threadId: "thread-1", outcome: "completed", text: "finished" });
    await settle();
    assert(worker.busy);
    await worker.pollOnce();
    assert.equal((await result).text, "finished");
    assert(master.hasPendingCommands());
    master.acknowledge("worker", "drain-turn");
    assert.equal(master.hasPendingCommands(), false);
    assert(master.awaitingReceipts);
    assert.equal(worker.busy, false);
    const receipts = master.waitForReceipts();
    await worker.pollOnce();
    await receipts;
    assert.equal(master.awaitingReceipts, false);
  },
);
