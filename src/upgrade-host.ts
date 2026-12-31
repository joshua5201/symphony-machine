import { execFileSync } from "node:child_process";
import { existsSync, unlinkSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { executableOnPath, updateAgents } from "./upgrade-agents.js";
import { loadAgentCommands } from "./config.js";
import type { Request, Host } from "./upgrade.js";

export type Phase = "check" | "stop" | "apply" | "verify" | "start" | "online";
export type Report = {
  error?: string;
  messages?: string[];
  busy?: boolean;
  nodes?: string[];
  target?: string;
  change?: boolean;
  failed?: boolean;
};
type Status = {
  held: boolean;
  commands: Record<"codex" | "agy", string>;
  installations: Partial<Record<"codex" | "agy", string>>;
  execPath: string;
  argv: string[];
  execArgv: string[];
  pid: number;
  pane: string;
  cwd: string;
  role: string;
  config: string;
  slug: string;
  revision: string;
  nodes: string[];
  online: string[];
  busy: boolean;
  result: string;
};
function requireState(ok: unknown, reason: string): asserts ok {
  if (!ok) throw Error(reason);
}
function exec(cmd: string, ...args: string[]) {
  try {
    return execFileSync(cmd, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_SSH_COMMAND: "ssh -o BatchMode=yes",
      },
      timeout: cmd === "npm" ? 600000 : 60000,
    }).trim();
  } catch {
    if (cmd === "git" && args[0] === "merge-base")
      throw Error("cannot verify fast-forward ancestry");
    throw Error(cmd + " " + args[0] + " failed");
  }
}
const git = (...args: string[]) => exec("git", ...args);
const head = () => git("rev-parse", "HEAD");
function clean(r: Request) {
  requireState(
    process.cwd() === r.host.dir &&
      git("rev-parse", "--show-toplevel") === r.host.dir,
    "wrong checkout",
  );
  requireState(
    git("symbolic-ref", "--short", "HEAD") === r.branch,
    "wrong branch",
  );
  requireState(
    !git("status", "--porcelain", "--untracked-files=all"),
    "dirty checkout",
  );
  const origin = git("config", "--get", "remote.origin.url").replace(
    /\.git$/,
    "",
  );
  requireState(
    origin === "https://github.com/" + r.repository ||
      origin === "git@github.com:" + r.repository,
    "wrong origin",
  );
}
function pane(h: Host, expected = initial.pane) {
  const [id, pid, dead, remain, session] = exec(
    "tmux",
    "display-message",
    "-p",
    "-t",
    expected,
    "#{pane_id} #{pane_pid} #{pane_dead} #{remain-on-exit} #{session_name}",
  ).split(" ");
  requireState(
    session === h.session &&
      id === expected &&
      (remain === "on" || remain === "1"),
    "need one dedicated pane with remain-on-exit on",
  );
  return { id, pid: Number(pid), dead: dead === "1" };
}

function control(
  h: Host,
  request?:
    | { action: "stop"; pid: number; cron: boolean }
    | { action: "release"; pid: number },
): Promise<Status> {
  return new Promise((resolve, reject) => {
    const s = createConnection(join(h.control, "control.sock"));
    let data = "";
    s.on("error", () => reject(Error("runtime control unavailable")));
    s.setTimeout(15000, () => s.destroy(Error("runtime timeout")));
    s.on("connect", () =>
      s.write(JSON.stringify(request ?? { action: "status" }) + "\n"),
    );
    s.on("data", (chunk) => {
      data += chunk;
      if (data.includes("\n")) {
        s.destroy();
        try {
          resolve(JSON.parse(data));
        } catch {
          reject(Error("invalid control reply"));
        }
      }
    });
    s.on("close", () => reject(Error("runtime control closed")));
  });
}

function owned(h: Host, s: Status) {
  const p = pane(h, s.pane);
  requireState(
    !p.dead &&
      p.id === s.pane &&
      p.pid === s.pid &&
      s.cwd === h.dir &&
      s.config === h.config &&
      s.role === (h.ssh ? "worker" : "run") &&
      (!h.slug || s.slug === h.slug) &&
      s.execPath === process.execPath &&
      JSON.stringify(s.execArgv) === JSON.stringify(["--import", "tsx"]) &&
      JSON.stringify(s.argv) ===
        JSON.stringify([
          join(h.dir, "src/cli.ts"),
          s.role,
          "--config",
          h.config,
        ]) &&
      (s.result === "ready" || s.result === "busy"),
    "wrong runtime, tmux pane, config or role",
  );
}
const verified: Status["installations"] = {};
function checkTools(h: Host, runtime?: Status) {
  if (!h.agents.length) return;
  const restart = loadAgentCommands(h.config);
  for (const agent of h.agents) {
    const selected = executableOnPath(agent);
    requireState(
      selected &&
        selected === executableOnPath(initial.commands[agent]) &&
        selected === executableOnPath(restart[agent]) &&
        (!runtime ||
          (selected === runtime.installations[agent] &&
            selected === executableOnPath(runtime.commands[agent]))) &&
        (!verified[agent] || selected === verified[agent]),
      agent +
        " installation mismatch: check active and restart commands and inventory PATH",
    );
    if (!runtime) verified[agent] = selected;
  }
}
let initial: Status;
let base: string;
let target: string;
async function phase(r: Request): Promise<Report> {
  const h = r.host;
  switch (r.phase) {
    case "check": {
      clean(r);
      base = head();
      if (r.symphony) {
        git("fetch", "--no-tags", "origin", "refs/heads/" + r.branch);
        target = git("rev-parse", "FETCH_HEAD");
        git("merge-base", "--is-ancestor", base, target);
      } else target = base;
      requireState(
        !r.target || target === r.target,
        "revision differs from master",
      );
      try {
        initial = await control(h);
      } catch (e) {
        if (r.cron) return { busy: true };
        throw e;
      }
      owned(h, initial);
      requireState(
        initial.held === false,
        "previous upgrade recovery still pending",
      );
      if (r.agents) checkTools(h, initial);
      requireState(
        /^[0-9a-f]{40}$/.test(initial.revision),
        "unknown running revision",
      );
      if (!r.symphony)
        requireState(
          initial.revision === base,
          "checkout differs from running code, use --all",
        );
      git("merge-base", "--is-ancestor", initial.revision, target);
      requireState(
        initial.nodes.every((n) => initial.online.includes(n)),
        "worker offline",
      );
      return {
        target,
        change: base !== target || initial.revision !== target,
        nodes: initial.nodes,
        busy: initial.busy !== false,
        messages: [initial.revision + " -> " + target],
      };
    }
    case "stop": {
      clean(r);
      requireState(head() === base, "checkout changed");
      owned(h, initial);
      if (r.agents) checkTools(h, initial);
      const marker = join(h.control, "drained-" + initial.pid);
      requireState(!existsSync(marker), "stale drain marker");
      const result = await control(h, {
        action: "stop",
        pid: initial.pid,
        cron: !h.ssh && r.cron,
      });
      if (result.result === "busy" && r.cron && !h.ssh) return { busy: true };
      requireState(result.result === "stopping", "stop refused");
      for (;;) {
        const p = pane(h);
        requireState(
          p.id === initial.pane && (p.dead || p.pid === initial.pid),
          "pane replaced during shutdown",
        );
        if (p.dead) break;
        await sleep(500);
      }
      requireState(
        existsSync(marker),
        "drain not confirmed, inspect session and outstanding work",
      );
      unlinkSync(marker);
      return { messages: ["drained"] };
    }
    case "apply": {
      clean(r);
      requireState(
        head() === base && pane(h).dead,
        "checkout or session changed",
      );
      if (base !== target) git("merge", "--ff-only", target);
      if (
        git(
          "diff",
          "--name-only",
          initial.revision,
          target,
          "--",
          "package.json",
          "package-lock.json",
        )
      )
        exec("npm", "ci");
      if (!r.agents || !h.agents.length) return {};
      checkTools(h, initial);
      const result = updateAgents([...new Set(h.agents)]);
      if (!result.usable)
        throw Error(
          result.messages.join(", ") + " — repair required CLI before restart",
        );
      checkTools(h);
      return result;
    }
    case "verify":
      clean(r);
      requireState(
        head() === target && pane(h).dead,
        "revision or session changed",
      );
      return { messages: [target] };
    case "start": {
      clean(r);
      if (r.agents) checkTools(h);
      const p = pane(h);
      requireState(
        head() === target && p.dead && p.id === initial.pane,
        "revision or pane changed",
      );
      exec(
        "tmux",
        "respawn-pane",
        "-t",
        p.id,
        "-c",
        h.dir,
        "-e",
        "PATH=" + h.path,
        "-e",
        "SYMPHONY_UPGRADE_DIR=" + h.control,
        "-e",
        "SYMPHONY_UPGRADE_HOLD=" + (h.ssh ? "0" : "1"),
        process.execPath,
        "--import",
        "tsx",
        "src/cli.ts",
        initial.role,
        "--config",
        h.config,
      );
    }
    // fall through to readiness check
    case "online": {
      let missing = initial.nodes;
      for (let i = 0; i < (r.phase === "start" ? 180 : 10); i++) {
        await sleep(1000);
        requireState(!pane(h).dead, "startup failed, inspect tmux pane");
        const s = await control(h).catch(() => undefined);
        if (!s) continue;
        owned(h, s);
        requireState(
          s.revision === target && s.slug === initial.slug,
          "unexpected runtime revision or slug",
        );
        if (r.agents) checkTools(h, s);
        requireState(s.held === !h.ssh, "unexpected dispatch hold");
        if (r.phase === "start") return { messages: ["ready " + s.revision] };
        requireState(
          JSON.stringify(s.nodes.sort()) ===
            JSON.stringify(initial.nodes.sort()),
          "configured nodes changed",
        );
        missing = s.nodes.filter((n) => !s.online.includes(n));
        if (!missing.length) {
          const released = await control(h, { action: "release", pid: s.pid });
          requireState(
            released.result === "ready" && !released.held,
            "fleet changed before dispatch release, check " +
              s.nodes.join(", "),
          );
          return { messages: ["online", ...s.nodes] };
        }
      }
      throw Error("check startup and node connections: " + missing.join(", "));
    }
  }
}
for await (const line of createInterface({ input: process.stdin })) {
  try {
    const report = await phase(JSON.parse(line));
    console.log(JSON.stringify(report));
  } catch (error) {
    console.log(
      JSON.stringify({
        error: error instanceof Error ? error.message : "host operation failed",
      }),
    );
    break;
  }
}
