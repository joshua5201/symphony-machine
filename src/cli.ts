#!/usr/bin/env node
import {
  appendFileSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { execFileSync } from "node:child_process";
import {
  loadConfig,
  gitConfig,
  loadWorkerConfig,
  stageRoute,
} from "./config.js";
import { GitHub } from "./github.js";
import { Store, type AuthHold } from "./store.js";
import { LinearClient } from "./linear.js";
import { AntigravityRunner } from "./antigravity.js";
import { CodexRunner } from "./codex.js";
import { Machine } from "./machine.js";
import { executionSkill } from "./prompts.js";
import { startupErrorCodes } from "./startup-errors.js";
import { startDashboard } from "./dashboard.js";

import { targetStateId } from "./targets.js";
import { NodeTransport } from "./node-transport.js";
import { NodeWorker } from "./node-worker.js";
import { startUpgradeRuntime } from "./upgrade-runtime.js";

const args = process.argv.slice(2);
const command = args[0] ?? "help";
const option = (name: string, fallback: string) => {
  const i = args.indexOf(name);
  if (i < 0) return fallback;
  if (!args[i + 1]) throw new Error(`Missing ${name} value`);
  return args[i + 1];
};
function acquireLock(directory: string) {
  const lock = resolve(directory, "runner.lock");
  const create = () => {
    const fd = openSync(lock, "wx", 0o600);
    try {
      writeFileSync(fd, String(process.pid));
    } finally {
      closeSync(fd);
    }
  };
  try {
    create();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const pid = Number(readFileSync(lock, "utf8"));
    try {
      process.kill(pid, 0);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
      unlinkSync(lock);
      create();
      return () => unlinkSync(lock);
    }
    throw new Error(
      `Runner already active (PID ${pid}); use the existing tmux process`,
    );
  }
  return () => unlinkSync(lock);
}

async function checkAgent(runner: CodexRunner, linearServer: string) {
  await runner.start();
  const servers = await runner.mcpStatus();
  if (!servers.some((s) => s.name === linearServer && s.toolCount > 0))
    throw new Error(
      `Codex MCP server ${linearServer} is unavailable. Run codex mcp add/login as documented.`,
    );
}

async function work(file: string) {
  const c = loadWorkerConfig(file);
  mkdirSync(c.data_dir, { recursive: true, mode: 0o700 });
  const releaseLock = acquireLock(c.data_dir);
  const codex = new CodexRunner({
    command: c.codex.command,
    args: c.codex.args,
  });
  const stop = new AbortController();
  const interrupt = new AbortController();
  let upgrade: Awaited<ReturnType<typeof startUpgradeRuntime>>;
  let drained = false;
  let signals = 0;
  const onStop = () => {
    if (++signals > 1) interrupt.abort();
    stop.abort();
  };
  process.on("SIGINT", onStop);
  process.on("SIGTERM", onStop);
  try {
    for (const repo of Object.values(c.repositories)) {
      execFileSync("git", ["-C", repo.path, "rev-parse", "--show-toplevel"], {
        stdio: "ignore",
      });
    }
    readFileSync(c.codex.workflow, "utf8");
    readFileSync(executionSkill.path, "utf8");
    await checkAgent(codex, c.codex.linear_mcp_server);
    let lastError = "";
    const worker = new NodeWorker({
      onError: (error) => {
        const message =
          error instanceof Error ? error.message : "Worker connection failed";
        if (message !== lastError) console.error(message);
        lastError = message;
      },
      masterUrl: c.master_url,
      resumeCommand: c.codex.command,
      antigravityCommand: c.antigravity?.command ?? "agy",
      antigravity: new AntigravityRunner(
        c.antigravity?.command ?? "agy",
        c.antigravity?.linear_mcp_server ?? "linear",
      ),
      nodeId: c.slug,
      token: c.key,
      dataDir: c.data_dir,
      repositories: c.repositories,
      codex,
      workflow: c.codex.workflow,
    });
    upgrade = await startUpgradeRuntime({
      commands: {
        codex: c.codex.command,
        agy: c.antigravity?.command ?? "agy",
      },
      role: "worker",
      config: file,
      slug: c.slug,
      nodes: [],
      status: () => ({ busy: worker.busy, online: [] }),
      stopping: () => stop.signal.aborted,
      stop: () => stop.abort(),
    });
    console.log(`Runner ${c.slug} polling master. Ctrl+C drains current work.`);
    await worker.run(stop.signal, interrupt.signal);
    drained = !interrupt.signal.aborted && !worker.busy;
    if (upgrade?.requested && !drained)
      throw new Error(
        "Worker upgrade drain incomplete. Check the worker journal.",
      );
  } finally {
    stop.abort();
    process.removeListener("SIGINT", onStop);
    process.removeListener("SIGTERM", onStop);
    try {
      await codex.close();
      releaseLock();
    } catch (error) {
      drained = false;
      throw error;
    } finally {
      await upgrade?.finish(drained);
    }
  }
}

async function main() {
  if (command === "help" || args.includes("--help")) {
    console.log(
      `Symphony Machine — personal foreground runner\n\n  npm start -- run --config symphony.yaml\n  npm start -- worker --config worker.yaml\n  npm start -- doctor --config symphony.yaml\n  npm start -- linear-login --config symphony.yaml\n  npm start -- status --config symphony.yaml\n  npm start -- pause|resume --repo all --config symphony.yaml\n  npm start -- pause|resume --maintenance --config symphony.yaml\n  npm start -- retry --issue TEAM-123 --config symphony.yaml\n\nFirst Ctrl+C drains active work. Second Ctrl+C interrupts and saves resumable state.\nPolling, merge timing, concurrency and maintenance settings reload automatically; other changes need restart.`,
    );
    return;
  }
  const file = resolve(
    option("--config", command === "worker" ? "worker.yaml" : "symphony.yaml"),
  );
  if (command === "worker") return work(file);
  let config = loadConfig(file);
  mkdirSync(config.data_dir, { recursive: true, mode: 0o700 });
  const log = (event: string, details?: unknown) => {
    const row = JSON.stringify({
      time: new Date().toISOString(),
      event,
      ...(details && typeof details === "object" ? details : { details }),
    });
    console.log(row);
    appendFileSync(resolve(config.data_dir, "events.jsonl"), row + "\n", {
      mode: 0o600,
    });
  };
  const linear = new LinearClient({
    url: config.linear.url,
    authDir: resolve(config.data_dir, "linear-auth"),
    onAuthUrl: (url) =>
      console.log(`Open this URL to authorize Linear:\n${url}`),
  });
  if (command === "linear-login") {
    try {
      await linear.login();
      console.log(
        "Linear OAuth is configured for the controller. Configure Codex MCP separately as described in README.",
      );
    } finally {
      await linear.close();
    }
    return;
  }
  const store = new Store(resolve(config.data_dir, "state.sqlite"));
  if (command === "status") {
    console.log(
      JSON.stringify(
        {
          paused: store.get("pause:all") ?? false,
          maintenancePaused: store.maintenancePaused,
          auth: store.get<AuthHold>("auth:all") ?? undefined,
          repositories: config.repositories.map((r) => ({
            id: r.id,
            paused: store.get(`pause:${r.id}`) ?? false,
            auth: store.get<AuthHold>(`auth:${r.id}`) ?? undefined,
            health: store.get(`health:${targetStateId(config, r, store)}`),
          })),
          jobs: store.jobs(),
          pendingSync: (store.get<unknown[]>("outbox") ?? []).length,
        },
        null,
        2,
      ),
    );
    store.close();
    return;
  }
  if (command === "pause" || command === "resume") {
    const repo = option("--repo", "all");
    if (repo !== "all" && !config.repositories.some((r) => r.id === repo))
      throw new Error(`Unknown repository ${repo}`);
    const maintenanceOnly = args.includes("--maintenance");
    store.setPaused(repo, command === "pause", maintenanceOnly);
    const scope = maintenanceOnly ? "maintenance scans" : repo;
    console.log(
      command === "pause"
        ? `pause: ${scope} (the runner will interrupt active agents on its next poll)`
        : `resume: ${scope} (work continues on the runner's next poll)`,
    );
    store.close();
    return;
  }
  if (command === "retry") {
    const identifier = option("--issue", "");
    const jobs = store
      .jobs()
      .filter(
        (j) =>
          j.identifier === identifier &&
          ["execution", "review"].includes(j.role),
      );
    if (!jobs.length) throw new Error(`No job found for ${identifier}`);
    if (jobs.some((j) => j.status === "running"))
      throw new Error("Cannot retry an active job");
    const repo = config.repositories.find((r) => r.id === jobs[0].repo)!;
    try {
      await linear.connect();
      const issue = await linear.getIssue(jobs[0].issueId);
      const job =
        issue.state === repo.states.blocked
          ? jobs
              .filter((j) => j.status === "blocked" || j.status === "failed")
              .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]
          : [
                repo.states.todo,
                repo.states.in_progress,
                repo.states.review,
              ].includes(issue.state)
            ? jobs.find(
                (j) =>
                  j.role ===
                  (issue.state === repo.states.review ? "review" : "execution"),
              )
            : undefined;
      if (!job || job.status === "done")
        throw new Error(
          `No retryable job found for ${identifier} in ${issue.state}`,
        );
      await linear.updateIssue(job.issueId, {
        state: job.role === "execution" ? repo.states.todo : repo.states.review,
      });
      store.requestRetry(job);
      console.log(`Retry requested for ${identifier}`);
    } finally {
      await linear.close();
      store.close();
    }
    return;
  }
  if (command !== "run" && command !== "doctor")
    throw new Error(`Unknown command ${command}`);
  const releaseLock =
    command === "run" ? acquireLock(config.data_dir) : undefined;
  const runner = new CodexRunner({
    command: config.codex.command,
    args: config.codex.args,
    onEvent: (event) => {
      // Do not persist raw prompts, tool output, auth responses or stderr.
      const e = event as {
        method?: string;
        params?: { threadId?: string };
      };
      if (e.method !== "turn/completed") return;
      const threadId = e.params?.threadId;
      const job = threadId
        ? store
            .jobs()
            .find(
              (j) => j.threadId === threadId || j.workerThreadId === threadId,
            )
        : undefined;
      log("codex_turn_completed", {
        job: job?.id,
        issue: job?.identifier,
        role: job?.role,
        thread: threadId,
      });
    },
  });
  let transport: NodeTransport | undefined;
  let machine: Machine | undefined;
  let dashboard: Awaited<ReturnType<typeof startDashboard>> | undefined;
  let upgrade: Awaited<ReturnType<typeof startUpgradeRuntime>>;
  let stop = false;
  let signals = 0;
  let ticking = false;
  let drained = false;
  const onSignal = () => {
    signals++;
    stop = true;
    machine?.stop(signals > 1);
    console.log(
      signals === 1
        ? "Stopping new work; waiting for active agents. Ctrl+C again to interrupt."
        : "Interrupting active agents and preserving worktrees.",
    );
  };
  let stage:
    | { step: string; started: number; context: Record<string, string> }
    | undefined;
  const begin = (step: string, context: Record<string, string> = {}) => {
    stage = { step, started: performance.now(), context };
    log("startup_step", { command, step, ...context });
  };
  try {
    begin("local_tools");
    for (const executable of ["git", "gh"])
      execFileSync(executable, ["--version"], { stdio: "ignore" });
    for (const r of config.repositories) {
      begin("repository", { repo: r.id });
      execFileSync("git", ["-C", r.path, "rev-parse", "--show-toplevel"], {
        stdio: "ignore",
      });
      readFileSync(config.codex.workflow, "utf8");
      readFileSync(executionSkill.path, "utf8");
      begin("github_workflows", { repo: r.id });
      await new GitHub(gitConfig(r)).validateWorkflows();
    }
    const host = new URL(config.linear.url).hostname;
    begin("linear_connect", { host });
    await linear.connect();
    // Validate real issue shapes before any background agent can be dispatched.
    for (const r of config.repositories) {
      for (const state of [
        r.states.todo,
        r.states.review,
        r.states.ready_to_merge,
      ]) {
        begin("linear_list_issues", { host, repo: r.id, state });
        await linear.listIssues({ team: r.team, project: r.project, state });
      }
    }
    begin("codex_mcp_check", { server: config.codex.linear_mcp_server });
    await checkAgent(runner, config.codex.linear_mcp_server);
    const agy = new AntigravityRunner(
      config.antigravity?.command ?? "agy",
      config.antigravity?.linear_mcp_server ?? "linear",
    );
    if (command === "doctor") {
      const local = config.master?.slug ?? "local";
      let checkedLogin = false;
      for (const repo of config.repositories) {
        for (const stage of ["lead", "review", "merge"] as const) {
          if ((repo.nodes?.[stage] ?? local) !== local) continue;
          const route = stageRoute(config, repo, stage);
          if (route.provider !== "antigravity") continue;
          if (!checkedLogin) {
            begin("antigravity_login_check");
            await agy.checkAuth();
            checkedLogin = true;
          }
          begin("antigravity_auto_check", { repo: repo.id, stage });
          await agy.checkAuto(repo.path, route.model, route.reasoning);
        }
      }
      if (checkedLogin)
        console.log(
          "Local Antigravity login and Auto mode verified. Check Linear authorization in agy /mcp separately.",
        );
      console.log(
        "Ready: configured GitHub workflows verified, Todo/review/ready-to-merge issues parsed, Codex ChatGPT OAuth active, controller Linear MCP and Codex Linear MCP connected. No agent turn or repository mutation was started.",
      );
      return;
    }
    if (config.master?.nodes.length) {
      begin("node_listener");
      const { host, port, nodes } = config.master;
      transport = new NodeTransport({
        path: resolve(config.data_dir, "state.sqlite"),
        host,
        port,
        nodes: nodes.map((n) => ({
          id: n.slug,
          token: n.key,
          repositories: config.repositories
            .filter((r) => Object.values(r.nodes ?? {}).includes(n.slug))
            .map((r) => r.id),
        })),
      });
      await transport.start();
      log("node_listener_started", { host, port });
    }
    begin("runner_recovery");
    machine = new Machine(
      config,
      store,
      linear,
      runner,
      log,
      undefined,
      transport,
      agy,
    );
    machine.recover();
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    if (config.dashboard.enabled) {
      const runningMachine = machine;
      begin("dashboard_listen");
      dashboard = await startDashboard(
        config.dashboard,
        () => runningMachine.dashboard(),
        (repo, paused, maintenanceOnly) =>
          runningMachine.setPaused(repo, paused, maintenanceOnly),
      );
      log("dashboard_listening", { url: dashboard.url });
    }
    if (process.env.SYMPHONY_UPGRADE_DIR !== undefined)
      begin("upgrade_control_listen");
    const runningMachine = machine;
    const nodes = config.master?.nodes.map(({ slug }) => slug) ?? [];
    const pendingSync = () => Boolean(store.get<unknown[]>("outbox")?.length);
    upgrade = await startUpgradeRuntime({
      commands: {
        codex: config.codex.command,
        agy: config.antigravity?.command ?? "agy",
      },
      role: "run",
      config: file,
      slug: config.master?.slug ?? "local",
      nodes,
      status: () => ({
        busy: Boolean(
          ticking ||
          runningMachine.busy ||
          runner.failure ||
          transport?.hasPendingCommands() ||
          transport?.awaitingReceipts ||
          pendingSync(),
        ),
        online: nodes.filter((node) => transport?.status(node).online),
      }),
      stopping: () => stop,
      stop: () => {
        stop = true;
        runningMachine.stop();
      },
    });
    stage = undefined;
    let mtime = statSync(file).mtimeMs;
    let reloadError = "";
    if (upgrade?.held) log("upgrade_waiting_for_fleet");
    while (!stop) {
      if (runner.failure)
        throw new Error(
          `Codex app-server unavailable: ${runner.failure}. Restart the runner to resume preserved work.`,
        );
      try {
        if (upgrade?.held) {
          await sleep(250);
          continue;
        }
        const next = statSync(file).mtimeMs;
        if (next !== mtime) {
          const updated = loadConfig(file);
          machine.reload(updated);
          config = updated;
          mtime = next;
          reloadError = "";
          log("config_reloaded");
        }
      } catch (e) {
        if (String(e) !== reloadError) {
          reloadError = String(e);
          log("config_reload_rejected", { error: reloadError });
        }
      }
      try {
        ticking = true;
        await machine.tick();
      } catch (error) {
        log("tick_error", { error: String(error) });
      } finally {
        ticking = false;
      }
      if (!stop) await sleep(1000);
    }
    await machine.drain();
    if (upgrade?.requested) {
      if (!transport?.hasPendingCommands()) await transport?.waitForReceipts();
      drained =
        signals <= 1 &&
        !runner.failure &&
        !pendingSync() &&
        !transport?.hasPendingCommands() &&
        !transport?.awaitingReceipts;
      if (!drained)
        throw new Error(
          "Master upgrade drain incomplete. Check pending synchronization or remote work.",
        );
    }
  } catch (error) {
    if (stage) {
      log("startup_failed", {
        command,
        step: stage.step,
        ...stage.context,
        elapsedMs: Math.round(performance.now() - stage.started),
        codes: startupErrorCodes(error),
      });
    }
    throw error;
  } finally {
    stop = true;
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    try {
      machine?.stop(!drained);
      await runner.close();
      try {
        await machine?.drain();
      } catch (error) {
        drained = false;
        log("shutdown_sync_pending", { error: String(error) });
      }
      await dashboard?.close();
      await linear.close();
      await transport?.close();
      store.close();
      releaseLock?.();
    } catch (error) {
      drained = false;
      throw error;
    } finally {
      await upgrade?.finish(drained);
    }
  }
}
main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
