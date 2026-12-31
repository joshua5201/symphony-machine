import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";

type Agent = "codex" | "agy";

function run(
  command: string,
  args: string[],
  output: "stdout" | "both" | "none",
) {
  return spawnSync(command, args, {
    encoding: "utf8",
    env: {
      ...process.env,
      CI: "true",
      ...(command === "agy" &&
        output !== "none" && { AGY_CLI_DISABLE_AUTO_UPDATE: "true" }),
    },
    stdio: [
      "ignore",
      output === "none" ? "ignore" : "pipe",
      output === "both" ? "pipe" : "ignore",
    ],
    timeout: output === "none" ? 300_000 : 10_000,
    killSignal: "SIGKILL",
    maxBuffer: 64 * 1024,
  });
}

function failure(result: SpawnSyncReturns<string>) {
  const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT") return "command missing";
  if (code === "ETIMEDOUT") return "timed out";
  if (code === "EACCES") return "permission denied";
  if (result.error) return "could not run command";
  if (result.signal) return "interrupted";
  if (result.status !== 0) return `exit ${result.status ?? "unknown"}`;
}

export function executableOnPath(name: string) {
  for (const directory of name.includes("/")
    ? [process.cwd()]
    : (process.env.PATH ?? "").split(delimiter)) {
    const candidate = resolve(directory, name);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return realpathSync(candidate);
    } catch {
      // Continue the PATH search past inaccessible entries.
    }
  }
}

function isGlobalCodex(root: string) {
  if (!isAbsolute(root) || /[\r\n]/.test(root)) return false;
  try {
    const expected = join(
      realpathSync(root),
      "@openai",
      "codex",
      "bin",
      "codex.js",
    );
    return executableOnPath("codex") === expected;
  } catch {
    return false;
  }
}

function install(command: string, args: string[]) {
  const problem = failure(run(command, args, "none"));
  if (problem) return `Update command failed (${problem}).`;
}

function updateCodex() {
  const root = run("npm", ["root", "--global"], "stdout");
  const problem = failure(root);
  if (problem)
    return `Update skipped because npm could not identify its global install (${problem}).`;
  if (!isGlobalCodex(root.stdout.trim())) {
    return "Update skipped because Codex on PATH does not match the global npm installation.";
  }
  return install("npm", ["install", "--global", "@openai/codex@latest"]);
}

function updateAgy() {
  const help = run("agy", ["update", "--help"], "both");
  if (
    failure(help) ||
    !/^Usage:\s+agy update(?:\s|$)/m.test(`${help.stdout}\n${help.stderr}`)
  ) {
    return "Update skipped because agy does not advertise its built-in updater.";
  }
  const path = executableOnPath("agy");
  try {
    if (path) accessSync(dirname(path), constants.W_OK);
    else
      return "Update skipped because the agy executable was not found on PATH.";
  } catch {
    return "Update skipped because the agy install directory is not writable by the current account.";
  }
  return install("agy", ["update"]);
}

const agentsByName = {
  codex: {
    prefix: "codex-cli ",
    update: updateCodex,
    hint: "Check the Codex installation and npm permissions.",
  },
  agy: {
    prefix: "",
    update: updateAgy,
    hint: "Check the Antigravity CLI installation and updater permissions.",
  },
} satisfies Record<
  Agent,
  { prefix: string; update: () => string | undefined; hint: string }
>;

function checkVersion(agent: Agent) {
  const result = run(agent, ["--version"], "stdout");
  const problem = failure(result);
  if (problem) return { problem };
  const output = result.stdout.trim();
  const { prefix } = agentsByName[agent];
  const version = output.slice(prefix.length);
  // Only release versions may cross into the maintenance output.
  if (
    output.startsWith(prefix) &&
    /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-(?:alpha|beta|rc)(?:\.\d{1,6})?)?$/.test(
      version,
    )
  ) {
    return { version };
  }
  return {};
}

export function updateAgents(agents: Agent[]): {
  messages: string[];
  failed: boolean;
  usable: boolean;
} {
  const result = { messages: [] as string[], failed: false, usable: true };
  for (const agent of new Set(agents)) {
    const { update, hint } = agentsByName[agent];
    try {
      const before = checkVersion(agent);
      const updateProblem = before.version
        ? update()
        : "Update skipped because the original version could not be verified.";
      const after = before.version ? checkVersion(agent) : before;
      const version = `${before.version ?? "unknown"} -> ${after.version ?? "unknown"}`;
      const startup = after.problem
        ? `startup failed (${after.problem})`
        : "startup passed";
      const status = [
        updateProblem,
        after.problem
          ? `Restore ${agent} before restarting services that require it.`
          : undefined,
        !after.problem && !after.version
          ? "Version could not be verified."
          : undefined,
      ]
        .filter(Boolean)
        .join(" ");
      if (status) {
        result.failed = true;
        result.messages.push(
          `${agent} ${version}, ${startup}. ${status} ${hint}`,
        );
      } else {
        result.messages.push(
          `${agent} ${version}, ${startup}. ${before.version === after.version ? "Version unchanged after update." : "Updated."}`,
        );
      }
      result.usable &&= !after.problem;
    } catch {
      result.failed = true;
      result.usable = false;
      result.messages.push(
        `${agent} unknown -> unknown, startup could not be verified. ${hint}`,
      );
    }
  }
  return result;
}
