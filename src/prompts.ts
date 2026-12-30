import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Config, Repo } from "./config.js";
import type { LinearIssue } from "./linear.js";
import type { Job } from "./store.js";
import { maintenanceDirections, type MaintenanceScan } from "./maintenance.js";

export function blockedQuestion(text?: string): string | undefined {
  return text
    ?.trim()
    .split(/\r?\n/)
    .at(-1)
    ?.match(/^SYMPHONY_BLOCKED_HUMAN (.+)$/)?.[1]
    .trim();
}

export const executionSkill = {
  name: "symphony-execute",
  path: join(homedir(), ".agents", "skills", "symphony-execute", "SKILL.md"),
};

export function renderPrompt(
  name: string,
  values: Record<string, string | number | undefined> = {},
): string {
  const file = new URL(import.meta.resolve(`#prompts/${name}.md`));
  const template = readFileSync(file, "utf8").trimEnd();
  if (!template.trim()) throw new Error(`Empty prompt: ${name}`);
  const unused = new Set(Object.keys(values));
  // Check the template only. Substituted data may itself contain braces.
  const result = template.replace(
    /\{\{(\w+)\}\}|\{\{|\}\}/g,
    (_, key?: string) => {
      if (!key || !Object.hasOwn(values, key) || values[key] === undefined)
        throw new Error(
          `Invalid prompt variable in ${name}: ${key ?? "malformed placeholder"}`,
        );
      unused.delete(key);
      return String(values[key]);
    },
  );
  if (unused.size)
    throw new Error(
      `Missing placeholders in ${name}: ${[...unused].join(", ")}`,
    );
  return result;
}

export function contract(c: Config, r: Repo): string {
  return (
    renderPrompt("common", {
      workflow: JSON.stringify(c.codex.workflow),
      agents: JSON.stringify(`${r.path}/AGENTS.md`),
      override: JSON.stringify(`${r.path}/WORKFLOW-OVERRIDE.md`),
      blocked: r.states.blocked,
      needsHuman: JSON.stringify(c.linear.needs_human_label),
      review: r.states.review,
      done: r.states.done,
      noAutoPickup: JSON.stringify(c.linear.no_auto_pickup_label),
      github: r.github,
      branch: r.branch,
      team: r.team,
      project: r.project,
      states: JSON.stringify(r.states),
    }) + "\n"
  );
}

export function executionPrompt(
  c: Config,
  r: Repo,
  issue: LinearIssue,
  j: Job,
): string {
  const workspace = j.workspace!;
  return renderPrompt("execution", {
    identifier: issue.identifier,
    url: issue.url,
    skill: JSON.stringify(executionSkill.path),
    workflow: JSON.stringify(c.codex.workflow),
    states: JSON.stringify(r.states),
    repo: JSON.stringify(r.path),
    workspace: JSON.stringify(workspace.path),
    branch: workspace.branch,
    baseline: workspace.baseline,
  });
}

export function reviewPrompt(
  common: string,
  issue: LinearIssue,
  pr: number,
  head: string,
  previousHead?: string,
): string {
  return (
    renderPrompt("review", {
      common,
      identifier: issue.identifier,
      url: issue.url,
      pr,
      head,
      scope: previousHead
        ? renderPrompt("review-incremental", { previousHead })
        : renderPrompt("review-first"),
    }) + "\n"
  );
}

export function maintenancePrompt(
  common: string,
  c: Config,
  r: Repo,
  scan: MaintenanceScan,
): string {
  const direction = maintenanceDirections.find((d) => d.id === scan.direction)!;
  return renderPrompt("maintenance", {
    common,
    focus: direction.focus,
    direction: direction.id,
    guidance: renderPrompt(`maintenance/${direction.id}`),
    to: scan.to,
    history: scan.from
      ? renderPrompt("maintenance-incremental", {
          from: scan.from,
          to: scan.to,
        })
      : renderPrompt("maintenance-first"),
    model: c.codex.maintenance.model,
    reasoning: c.codex.maintenance.reasoning,
    policy: c.maintenance.policy,
    limit: c.maintenance.max_open_tickets,
    todo: r.states.todo,
    backlog: r.states.backlog,
  });
}
