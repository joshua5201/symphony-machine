import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { parse } from "yaml";
import { z } from "zod";

const positive = z.number().int().positive();
const concurrency = z.object({
  execution_tickets: positive.default(3),
  reviews: positive.default(1),
  maintenance_scans: positive.default(1),
});
const codexReasoning = z.enum([
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
]);
const antigravityReasoning = z.enum([
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
const role = z.object({
  model: z.string().default("gpt-6.2-sol"),
  reasoning: codexReasoning.default("xhigh"),
});
const provider = z.enum(["codex", "antigravity"]);
const agentRole = z.strictObject({
  provider: provider.optional(),
  model: z.string().optional(),
  reasoning: z.string().optional(),
});
const agentStages = z.strictObject({
  lead: agentRole.optional(),
  implementation: agentRole.optional(),
  review: agentRole.optional(),
  merge: agentRole.optional(),
});
const antigravitySettings = z.strictObject({
  command: z.string().min(1).default("agy"),
  linear_mcp_server: z
    .string()
    .regex(/^[a-zA-Z0-9_-]+$/)
    .default("linear"),
});
const slug = z.string().regex(/^[a-zA-Z0-9_-]+$/);
const secret = z
  .string()
  .min(1)
  .regex(/^[\x21-\x7e]+$/, "Node keys must be printable HTTP credentials");
const masterSchema = z.object({
  slug,
  host: z.string().min(1).default("127.0.0.1"),
  port: positive.max(65535).default(4311),
  nodes: z.array(z.object({ slug, key: secret })).default([]),
});
const stages = z
  .object({
    lead: slug.optional(),
    review: slug.optional(),
    merge: slug.optional(),
  })
  .strict();
const codexSettings = z
  .object({
    command: z.string().default("codex"),
    linear_mcp_server: z.string().default("linear"),
    args: z.array(z.string()).default(["app-server", "--listen", "stdio://"]),
    workflow: z.string().default("~/.agents/workflows/WORKFLOW.md"),
    lead: role.prefault({}),
    implementation: role
      .extend({ reasoning: z.string().default("xhigh") })
      .prefault({}),
    review: role.prefault({}),
    maintenance: role.prefault({}),
  })
  .prefault({});
const schema = z.object({
  master: masterSchema.optional(),
  data_dir: z.string().default("~/.local/state/symphony-machine"),
  dashboard: z
    .object({
      enabled: z.boolean().default(true),
      host: z.string().min(1).default("127.0.0.1"),
      port: positive.max(65535).default(4310),
    })
    .prefault({}),
  linear: z
    .object({
      url: z.string().url().default("https://mcp.linear.app/mcp"),
      needs_human_label: z.string().default("needs-human"),
      no_auto_pickup_label: z.string().default("no-auto-pickup"),
    })
    .prefault({}),
  codex: codexSettings,
  antigravity: antigravitySettings.optional(),
  polling: z
    .object({
      linear_seconds: positive.default(120),
      review_seconds: positive.default(180),
      github_seconds: positive.default(120),
      master_ci_seconds: positive.default(300),
      dashboard_seconds: positive.default(300),
    })
    .prefault({}),
  merge: z
    .object({
      group_interval_minutes: z.number().positive().default(30),
      cooldown_minutes: z.number().nonnegative().default(5),
    })
    .prefault({}),
  maintenance: z
    .object({
      enabled: z.boolean().default(true),
      interval_hours: z.number().positive().default(24),
      idle_only: z.boolean().default(true),
      max_open_tickets: positive.default(5),
      policy: z
        .string()
        .default(
          "Only bounded maintenance that preserves public behavior, has concrete evidence and clear acceptance criteria. No speculative abstractions or stylistic rewrites. Other proposals remain Backlog.",
        ),
    })
    .prefault({}),
  repositories: z
    .array(
      z.object({
        id: slug,
        nodes: stages.optional(),
        agents: agentStages.optional(),
        path: z.string(),
        github: z.string().regex(/^[^/\s]+\/[^/\s]+$/),
        branch: z.string().default("master"),
        remote: z.string().default("origin"),
        team: z.string(),
        project: z.string(),
        worktree_root: z.string().optional(),
        required_workflows: z.array(z.string()).default([]),
        target_ci_init_delay_seconds: positive.optional(),
        pr_ci_init_delay_seconds: positive.optional(),
        auto_merge: z.boolean().default(true),
        concurrency: concurrency.prefault({}),
        states: z
          .object({
            todo: z.string().default("Todo"),
            in_progress: z.string().default("In Progress"),
            review: z.string().default("In Review"),
            ready_to_merge: z.string().default("Ready to merge"),
            blocked: z.string().default("Blocked"),
            done: z.string().default("Done"),
            backlog: z.string().default("Backlog"),
          })
          .prefault({}),
      }),
    )
    .min(1),
});
export type Config = z.infer<typeof schema>;
export type Repo = Config["repositories"][number];
type AgentStage = "lead" | "review" | "merge";
type AgentSelection = { model: string; reasoning: string };
export type AgentRoute = AgentSelection & {
  provider: z.infer<typeof provider>;
  implementation?: AgentSelection;
  // Keep an invalid default available for a per-ticket correction on resume.
  unavailableImplementation?: {
    reason: string;
    settings: AgentSelection & { provider?: AgentRoute["provider"] };
  };
};
export function expand(p: string, base = process.cwd()): string {
  return resolve(
    base,
    p === "~"
      ? homedir()
      : p.startsWith("~/")
        ? resolve(homedir(), p.slice(2))
        : p,
  );
}
function readConfigFile(file: string) {
  const source = readFileSync(file, "utf8");
  try {
    return parse(source, { prettyErrors: false });
  } catch {
    throw new Error(`Invalid YAML in ${file}`);
  }
}
// Reuse both runners' defaults when checking which installations a restart
// would select. Never include validation inputs in the SSH response.
export function loadAgentCommands(file: string) {
  try {
    const settings = schema
      .pick({ codex: true, antigravity: true })
      .parse(readConfigFile(file));
    return {
      codex: settings.codex.command,
      agy: settings.antigravity?.command ?? "agy",
    };
  } catch {
    throw Error("Cannot verify configured CLI commands for restart");
  }
}
export function loadConfig(file: string): Config {
  const c = schema.parse(readConfigFile(file));
  const base = dirname(resolve(file));
  c.data_dir = expand(c.data_dir, base);
  c.codex.workflow = expand(c.codex.workflow, base);
  const ids = new Set<string>(),
    projects = new Set<string>();
  const local = c.master?.slug ?? "local";
  const nodeIds = new Set([local]);
  const keys = new Set<string>();
  for (const node of c.master?.nodes ?? []) {
    if (nodeIds.has(node.slug) || keys.has(node.key))
      throw new Error("Each node requires a unique slug and key");
    nodeIds.add(node.slug);
    keys.add(node.key);
  }
  const targets = new Map<
    string,
    {
      mergeNode: string;
      mergeRoute: AgentRoute;
      workflows: string;
      targetDelay?: number;
    }
  >();
  for (const r of c.repositories) {
    for (const node of Object.values(r.nodes ?? {})) {
      if (!nodeIds.has(node))
        throw new Error(`Unknown node ${node} for ${r.id}`);
    }
    const target = r.github.toLowerCase() + ":" + r.branch;
    const mergeNode = r.nodes?.merge ?? local;
    const mergeRoute = stageRoute(c, r, "merge");
    stageRoute(c, r, "lead");
    stageRoute(c, r, "review");
    const previous = targets.get(target);
    const workflows = JSON.stringify([...new Set(r.required_workflows)].sort());
    if (previous && previous.mergeNode !== mergeNode)
      throw new Error(
        `Projects sharing ${target} must use the same merge node`,
      );
    for (const field of ["provider", "model", "reasoning"] as const) {
      if (previous && previous.mergeRoute[field] !== mergeRoute[field])
        throw new Error(
          `Projects sharing ${target} must use the same agents.merge.${field}`,
        );
    }
    if (previous && previous.workflows !== workflows)
      throw new Error(
        `Projects sharing ${target} must use the same required workflows`,
      );
    if (previous && previous.targetDelay !== r.target_ci_init_delay_seconds)
      throw new Error(
        `Projects sharing ${target} must use the same target_ci_init_delay_seconds`,
      );
    targets.set(target, {
      mergeNode,
      mergeRoute,
      workflows,
      targetDelay: r.target_ci_init_delay_seconds,
    });
    if (ids.has(r.id) || projects.has(`${r.team}/${r.project}`))
      throw new Error(
        "Repository IDs and team/project mappings must be unique",
      );
    ids.add(r.id);
    projects.add(`${r.team}/${r.project}`);
    r.path = expand(r.path, base);
    r.worktree_root = expand(
      r.worktree_root ?? `${r.path}/.symphony/worktrees`,
      base,
    );
  }
  return c;
}
export function gitConfig(r: Repo) {
  return {
    id: r.id,
    path: r.path,
    github: r.github,
    branch: r.branch,
    remote: r.remote,
    worktreeRoot: r.worktree_root!,
    requiredWorkflows: r.required_workflows,
  };
}
function labelValue(labels: string[], prefix: string) {
  const found = labels.flatMap((label) => {
    for (const separator of ["/", " › "]) {
      const start = prefix + separator;
      if (label.startsWith(start)) return [label.slice(start.length)];
    }
    return [];
  });
  if (found.length > 1) throw new Error(`Conflicting ${prefix} labels`);
  return found[0];
}

function antigravityModelEffort(model: string): string | undefined {
  return /-(none|low|medium|high|xhigh|max)$/.exec(model)?.[1];
}

function roleDefaults(
  provider: AgentRoute["provider"],
  configured?: Partial<AgentSelection>,
  fallback?: AgentSelection,
): AgentSelection {
  const model = configured?.model ?? fallback?.model ?? "";
  const suffix =
    provider === "antigravity" && configured?.model
      ? antigravityModelEffort(model)
      : undefined;
  return {
    model,
    reasoning: configured?.reasoning ?? suffix ?? fallback?.reasoning ?? "",
  };
}

function validateSelection(
  provider: AgentRoute["provider"],
  settings: AgentSelection,
  path: string,
  labels: string[],
  labelPrefix?: "Lead" | "Implementation",
): AgentSelection {
  const modelOverride =
    labelPrefix && labelValue(labels, `${labelPrefix} model`);
  const reasoningOverride =
    labelPrefix && labelValue(labels, `${labelPrefix} reasoning`);
  if (labelPrefix && labelValue(labels, `${labelPrefix} speed`) !== undefined)
    throw new Error(`${labelPrefix} speed labels are unsupported`);
  const model = modelOverride ?? settings.model;
  const reasoning = reasoningOverride ?? settings.reasoning;
  const modelField =
    modelOverride === undefined
      ? `${path}.model`
      : `${labelPrefix} model label`;
  const reasoningField =
    reasoningOverride === undefined
      ? `${path}.reasoning`
      : `${labelPrefix} reasoning label`;
  if (
    !model.trim() ||
    (provider === "antigravity" && !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(model))
  )
    throw new Error(`${modelField} requires a valid ${provider} model`);
  const efforts =
    provider === "antigravity" ? antigravityReasoning : codexReasoning;
  if (!efforts.safeParse(reasoning).success)
    throw new Error(
      `${reasoningField} requires a ${provider} effort (${efforts.options.join(", ")})`,
    );
  if (provider === "antigravity") {
    const modelEffort = antigravityModelEffort(model);
    if (modelEffort && reasoning !== modelEffort)
      throw new Error(
        `${reasoningField} conflicts with the ${modelEffort} effort in ${modelField}`,
      );
  }
  return { model, reasoning };
}

function resolveStage(
  c: Config,
  stage: AgentStage,
  labels: string[],
  r?: Repo,
  pinned?: AgentRoute,
): AgentRoute {
  const configured = pinned ?? r?.agents?.[stage];
  const provider = configured?.provider ?? "codex";
  const path = r ? `${r.id}.agents` : "codex";
  const fallback =
    provider === "codex"
      ? c.codex[stage === "merge" ? "review" : stage]
      : undefined;
  const defaults = roleDefaults(provider, configured, fallback);
  const selection = validateSelection(
    provider,
    defaults,
    `${path}.${stage}`,
    labels,
    stage === "lead" ? "Lead" : undefined,
  );
  if (stage !== "lead") return { provider, ...selection };

  const impl = pinned
    ? pinned.unavailableImplementation?.settings
    : r?.agents?.implementation;
  const implementation = roleDefaults(
    provider,
    pinned?.implementation ?? impl,
    provider === "codex" ? c.codex.implementation : defaults,
  );
  // Invalid worker settings must not prevent a Lead from completing the work.
  try {
    if (impl?.provider && impl.provider !== provider)
      throw new Error(
        `${path}.implementation.provider must match ${path}.lead.provider`,
      );
    return {
      provider,
      ...selection,
      implementation: validateSelection(
        provider,
        implementation,
        `${path}.implementation`,
        labels,
        "Implementation",
      ),
    };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return {
      provider,
      ...selection,
      unavailableImplementation: {
        reason: error.message,
        settings: { ...implementation, provider: impl?.provider },
      },
    };
  }
}

export function stageRoute(
  c: Config,
  r: Repo,
  stage: AgentStage,
  labels: string[] = [],
  pinned?: AgentRoute,
): AgentRoute {
  return resolveStage(c, stage, labels, r, pinned);
}

export function legacyStageRoute(
  c: Config,
  stage: AgentStage,
  labels: string[] = [],
): AgentRoute {
  return resolveStage(c, stage, labels);
}

const workerSchema = z.object({
  master_url: z.url({ protocol: /^https?$/ }),
  slug,
  key: secret,
  data_dir: z.string().default("~/.local/state/symphony-worker"),
  codex: codexSettings,
  antigravity: antigravitySettings.optional(),
  repositories: z.record(
    slug,
    z.object({
      path: z.string().min(1),
      worktree_root: z.string().optional(),
      remote: z.string().optional(),
    }),
  ),
});
export function loadWorkerConfig(file: string) {
  const c = workerSchema.parse(readConfigFile(file));
  const base = dirname(resolve(file));
  c.data_dir = expand(c.data_dir, base);
  c.codex.workflow = expand(c.codex.workflow, base);
  const repositories = Object.fromEntries(
    Object.entries(c.repositories).map(([id, r]) => [
      id,
      {
        path: expand(r.path, base),
        worktreeRoot: r.worktree_root
          ? expand(r.worktree_root, base)
          : undefined,
        remote: r.remote,
      },
    ]),
  );
  return { ...c, repositories };
}
