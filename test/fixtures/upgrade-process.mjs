import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { startUpgradeRuntime } from "./upgrade-runtime.js";

const role = process.argv[2];
const config = process.argv[4];
const { shared, paused, antigravity } = JSON.parse(
  readFileSync(config, "utf8"),
);
const worker = role === "worker";
const name = worker ? "worker" : "master";
const events = join(shared, "events");
const online = join(shared, "worker-online");
const active = join(shared, "active-task");
const taskReleased = join(shared, "release-task");
const version = execFileSync("git", ["rev-parse", "HEAD"], {
  encoding: "utf8",
}).trim();
const record = (event) => appendFileSync(events, `${name} ${event}\n`);
let stopping = false;
let signals = 0;
const keepAlive = setInterval(() => {}, 60_000);
process.on("SIGINT", () => {
  record("SIGINT");
  if (++signals === 1) void drain();
});

const upgrade = await startUpgradeRuntime({
  commands: {
    codex: "codex",
    agy:
      worker && existsSync(join(shared, "switch-on-start"))
        ? join(shared, "other agy")
        : antigravity.command,
  },
  role,
  config,
  slug: worker ? "test-worker" : "",
  nodes: worker ? [] : ["test-worker"],
  status: () => ({
    busy: !worker && existsSync(active),
    online: !worker && existsSync(online) ? ["test-worker"] : [],
  }),
  stopping: () => stopping,
  stop: () => {
    stopping = true;
    record("admission closed");
  },
});
if (!upgrade) throw new Error("Upgrade runtime did not start");
if (worker && !existsSync(join(shared, "disconnect")))
  writeFileSync(online, "");
if (!worker) {
  const waitForRelease = setInterval(() => {
    if (!upgrade.held) {
      clearInterval(waitForRelease);
      record("dispatch enabled " + version);
    }
  }, 20);
}
record(`ready ${version} ${paused ? "paused" : "unpaused"}`);

async function drain() {
  if (!worker && existsSync(active)) {
    while (!existsSync(taskReleased)) await sleep(20);
    if (!existsSync(online))
      throw new Error("Worker stopped before its result was recorded");
    record("task completed and recorded");
    rmSync(active);
  }
  if (worker) rmSync(online, { force: true });
  await upgrade?.finish(true);
  clearInterval(keepAlive);
}
