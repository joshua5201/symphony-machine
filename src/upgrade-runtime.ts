import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { isAbsolute, join, resolve } from "node:path";

import { executableOnPath } from "./upgrade-agents.js";

type Options = {
  commands: Record<"codex" | "agy", string>;
  role: "run" | "worker";
  config: string;
  slug: string;
  nodes: string[];
  status: () => { busy: boolean; online: string[] };
  stopping: () => boolean;
  /** Stop admitting work synchronously, ahead of normal SIGINT handling. */
  stop: () => void;
};

type Request = {
  action: "status" | "stop" | "release";
  pid?: number;
  cron?: boolean;
};
type Result = "ready" | "busy" | "stopping" | "refused";

function parseRequest(line: string): Request | undefined {
  try {
    const request: Partial<Request> | null = JSON.parse(line);
    if (
      request &&
      (request.action === "status" ||
        request.action === "stop" ||
        request.action === "release") &&
      (request.cron === undefined || typeof request.cron === "boolean") &&
      (request.pid === undefined || Number.isSafeInteger(request.pid))
    )
      return request as Request;
  } catch {
    // A malformed request cannot trigger a signal.
  }
}

export async function startUpgradeRuntime(options: Options) {
  const configuredDirectory = process.env.SYMPHONY_UPGRADE_DIR;
  if (configuredDirectory === undefined) return;
  if (!isAbsolute(configuredDirectory))
    throw new Error(
      "SYMPHONY_UPGRADE_DIR must be an absolute private directory",
    );
  const directory = resolve(configuredDirectory);
  const path = join(directory, "control.sock");
  if (Buffer.byteLength(path) > (process.platform === "linux" ? 107 : 103))
    throw new Error("SYMPHONY_UPGRADE_DIR is too long for its Unix socket");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = lstatSync(directory);
  if (
    !info.isDirectory() ||
    info.uid !== process.getuid?.() ||
    info.mode & 0o077
  )
    throw new Error(
      "SYMPHONY_UPGRADE_DIR must be private and owned by this user",
    );

  const pid = process.pid;
  const cwd = process.cwd();
  const revision = execFileSync("git", ["rev-parse", "--verify", "HEAD"], {
    cwd,
    encoding: "utf8",
  }).trim();
  let held =
    options.role === "run" && process.env.SYMPHONY_UPGRADE_HOLD === "1";
  const identity = {
    commands: options.commands,
    installations: {
      codex: executableOnPath(options.commands.codex),
      agy: executableOnPath(options.commands.agy),
    },
    pid,
    pane: process.env.TMUX_PANE ?? "",
    cwd,
    role: options.role,
    config: options.config,
    slug: options.slug,
    revision,
    nodes: options.nodes,
    execPath: process.execPath,
    argv: process.argv.slice(1),
    execArgv: process.execArgv,
  };
  const marker = join(directory, `drained-${pid}`);
  let requested = false;
  let closing = false;
  const server = createServer((connection) => {
    let buffer = "";
    connection.setTimeout(2_000, () => connection.destroy());
    connection.on("error", () => connection.destroy());
    connection.setEncoding("utf8");
    const onData = (chunk: string) => {
      buffer += chunk;
      const end = buffer.indexOf("\n");
      if (end < 0 && buffer.length <= 1024) return;
      connection.off("data", onData);
      const request =
        end >= 0 && end <= 1024 && parseRequest(buffer.slice(0, end));
      const status = closing ? { busy: false, online: [] } : options.status();
      let result: Result = "refused";
      if (request && request.action === "status") {
        result =
          closing || requested || options.stopping()
            ? "stopping"
            : status.busy
              ? "busy"
              : "ready";
      } else if (request && request.pid === pid && !closing) {
        if (request.action === "release") {
          if (
            held &&
            !requested &&
            !options.stopping() &&
            options.nodes.every((n) => status.online.includes(n))
          ) {
            held = false;
            result = "ready";
          }
        } else if (requested) result = "stopping";
        else if (!options.stopping()) {
          if (request.cron && status.busy) result = "busy";
          else {
            options.stop();
            requested = true;
            process.kill(pid, "SIGINT");
            result = "stopping";
          }
        }
      }
      connection.end(
        JSON.stringify({ ...identity, ...status, held, result }) + "\n",
      );
    };
    connection.on("data", onData);
  });
  const close = () =>
    new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  // The listening server owns the socket. An existing path may be live.
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => {
      server.off("error", reject);
      resolve();
    });
  });
  try {
    rmSync(marker, { force: true });
  } catch (error) {
    await close();
    throw error;
  }
  return {
    get held() {
      return held;
    },
    get requested() {
      return requested;
    },
    async finish(clean: boolean) {
      closing = true;
      await close();
      if (requested && clean)
        writeFileSync(marker, revision + "\n", {
          flag: "wx",
          mode: 0o600,
          flush: true,
        });
    },
  };
}
