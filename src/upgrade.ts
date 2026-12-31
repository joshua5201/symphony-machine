// The master drives a single maintenance pass. Each host keeps the original
// helper loaded until the pass ends, even across a checkout/dependency update.
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { createInterface } from "node:readline";
import { z } from "zod";
import type { Phase, Report } from "./upgrade-host.js";

const absolute = z.string().regex(/^\/[^\0\r\n]+$/);
const name = z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/);
const host = z.strictObject({
  dir: absolute,
  control: absolute,
  session: name,
  config: absolute,
  path: absolute.refine((p) =>
    p.split(":").every((dir) => dir.startsWith("/")),
  ),
  agents: z.array(z.enum(["codex", "agy"])).default([]),
});
const fleet = z.strictObject({
  repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  branch: z.string().regex(/^[\w][\w./-]*$/),
  master: host,
  workers: z
    .array(host.extend({ ssh: z.string().regex(/^[\w][\w.-]*$/), slug: name }))
    .default([]),
});
type Fleet = z.infer<typeof fleet>;
export type Host = Fleet["master"] & { ssh?: string; slug?: string };
export type Request = {
  host: Host;
  repository: string;
  branch: string;
  cron: boolean;
  agents: boolean;
  symphony: boolean;
  phase: Phase;
  target?: string;
};

function connect(h: Host) {
  const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
  const args = ["--import", "tsx", "src/upgrade-host.ts"];
  const proc = h.ssh
    ? spawn(
        "ssh",
        [
          "-T",
          "-o",
          "BatchMode=yes",
          "-o",
          "ConnectTimeout=15",
          "-o",
          "ServerAliveInterval=15",
          "-o",
          "ServerAliveCountMax=3",
          "--",
          h.ssh,
          "cd " +
            quote(h.dir) +
            " && exec env PATH=" +
            quote(h.path) +
            " node " +
            args.join(" "),
        ],
        { stdio: ["pipe", "pipe", "ignore"] },
      )
    : spawn("node", args, {
        cwd: h.dir,
        env: { ...process.env, PATH: h.path },
        stdio: ["pipe", "pipe", "ignore"],
      });
  // SSH can exit before consuming the first request. EPIPE does not
  // guarantee stdout will deliver EOF to a waiting readline iterator.
  const lines = createInterface({ input: proc.stdout });
  const replies = lines[Symbol.asyncIterator]();
  proc.once("close", () => lines.close());
  proc.on("error", () => lines.close());
  proc.stdin.on("error", () => lines.close());
  return {
    close: () => proc.stdin.end(),
    async send(request: Request): Promise<Report> {
      const prefix = (h.slug ?? "master") + " " + request.phase;
      let report: Report;
      try {
        proc.stdin.write(JSON.stringify(request) + "\n");
        report = JSON.parse((await replies.next()).value ?? "");
      } catch {
        throw Error(prefix + " failed: check SSH, PATH and checkout");
      }
      if (report.error) throw Error(prefix + " failed: " + report.error);
      for (const message of report.messages ?? []) console.log(prefix, message);
      return report;
    },
  };
}

function verifiedTarget({ repository, branch }: Fleet, sha: string) {
  const api = (path: string, query: string) =>
    execFileSync(
      "gh",
      [
        "api",
        "--hostname",
        "github.com",
        "repos/" + repository + "/" + path,
        "--jq",
        query,
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 30000 },
    ).trim();
  try {
    if (
      /^[a-f0-9]{40}$/.test(sha) &&
      api("commits/" + encodeURIComponent(branch), ".sha") === sha &&
      api(
        "commits/" + sha + "/pulls",
        '.[] | select(.merged_at and .base.ref == "' +
          branch +
          '" and .base.repo.full_name == "' +
          repository +
          '") | .merge_commit_sha',
      )
        .split("\n")
        .includes(sha)
    )
      return;
  } catch {}
  throw Error("GitHub could not confirm a merged PR at the target branch tip");
}

async function main() {
  const { values } = parseArgs({
    options: {
      config: { type: "string" },
      agents: { type: "boolean" },
      all: { type: "boolean" },
      cron: { type: "boolean" },
    },
  });
  if (!values.config || (values.all && values.agents))
    throw Error(
      "Usage: npm run upgrade -- --config FILE [--agents | --all] [--cron]",
    );
  let f: Fleet;
  try {
    f = fleet.parse(JSON.parse(readFileSync(values.config, "utf8")));
  } catch {
    throw Error("Check the private upgrade JSON and absolute paths");
  }
  const lock = join(f.master.control, "upgrade.lock");
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST")
      return console.log(
        "Skipped: upgrade locked. Check for an active or interrupted pass.",
      );
    throw Error("Check master control directory permissions");
  }
  const hosts: ReturnType<typeof connect>[] = [];
  let stopped = false;
  try {
    const agents = !!(values.agents || values.all),
      symphony = !values.agents;
    const inventory = [f.master, ...f.workers];
    const slugs = f.workers.map((w) => w.slug).sort();
    if (new Set(slugs).size !== slugs.length)
      throw Error("Duplicate worker slug");
    if (agents && !inventory.some((h) => h.agents.length))
      throw Error("Select at least one CLI in the inventory");
    let target: string | undefined;
    const run = async (i: number, phase: Phase) => {
      const h = inventory[i];
      const conn = (hosts[i] ??= connect(h));
      return conn.send({
        host: h,
        repository: f.repository,
        branch: f.branch,
        cron: !!values.cron,
        agents,
        symphony,
        phase,
        target,
      });
    };
    let change = agents;
    for (const i of inventory.keys()) {
      const r = await run(i, "check");
      if (values.cron && r.busy)
        return console.log("Skipped: busy or idle status unknown");
      if (i === 0) {
        if (JSON.stringify(r.nodes?.sort()) !== JSON.stringify(slugs))
          throw Error("Worker inventory differs from master");
        target = r.target;
        if (!target) throw Error("Missing revision");
        if (symphony) verifiedTarget(f, target);
      }
      change ||= !!r.change;
    }
    if (!change) return console.log("Skipped: already running", target);
    for (const i of inventory.keys()) {
      stopped = true;
      const r = await run(i, "stop");
      if (i === 0 && r.busy) return console.log("Skipped: busy");
    }
    for (const i of inventory.keys()) {
      const r = await run(i, "apply");
      if (r.failed) process.exitCode = 1;
    }
    for (const i of inventory.keys()) await run(i, "verify");
    for (const i of [...inventory.keys()].reverse()) await run(i, "start");
    await run(0, "online");
    console.log(
      "Upgrade recovered",
      target,
      process.exitCode ? "with CLI errors" : "",
    );
  } catch (e) {
    if (stopped)
      console.error(
        "Check all sessions and revisions before manual recovery:",
        ["master", ...f.workers.map((w) => w.slug)].join(", "),
      );
    throw e;
  } finally {
    for (const h of hosts) h.close();
    rmdirSync(lock);
  }
}
main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
