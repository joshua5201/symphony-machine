import { parseDocument } from "yaml";

const supportedEvents = new Set([
  "push",
  "merge_group",
  "pull_request",
  "pull_request_target",
  "release",
  "repository_dispatch",
  "schedule",
  "workflow_call",
  "workflow_dispatch",
  "workflow_run",
]);
const refFilters = ["branches", "branches-ignore", "tags", "tags-ignore"];
const literalRef = /^[A-Za-z0-9_./-]+$/;
const pathPattern = /^(?:[A-Za-z0-9_.-]+|\*\*)(?:\/(?:[A-Za-z0-9_.-]+|\*\*))*$/;
const actionReference =
  /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*\/(?!\.{1,2}@)[A-Za-z0-9_.-]+@(?:v[0-9]+(?:\.[0-9]+){0,2}|[0-9a-fA-F]{40})$/;

function mapping(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonemptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function validStep(step: unknown): boolean {
  if (!mapping(step)) return false;
  const hasRun = Object.hasOwn(step, "run");
  const hasUses = Object.hasOwn(step, "uses");
  if (hasRun === hasUses) return false;
  if (hasRun) return nonemptyString(step.run);
  return (
    typeof step.uses === "string" &&
    step.uses.trim() === step.uses &&
    actionReference.test(step.uses)
  );
}

function runnerLabels(value: unknown): boolean {
  return (
    nonemptyString(value) ||
    (Array.isArray(value) && value.length > 0 && value.every(nonemptyString))
  );
}

function validJob(job: unknown): boolean {
  if (!mapping(job) || Object.hasOwn(job, "uses")) return false;
  const runner = job["runs-on"];
  const validRunner =
    runnerLabels(runner) ||
    (mapping(runner) &&
      Object.keys(runner).length > 0 &&
      Object.entries(runner).every(
        ([key, value]) =>
          (key === "group" && nonemptyString(value)) ||
          (key === "labels" && runnerLabels(value)),
      ));
  return (
    validRunner &&
    Array.isArray(job.steps) &&
    job.steps.length > 0 &&
    job.steps.every(validStep)
  );
}

function patterns(value: unknown, grammar: RegExp): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (pattern) =>
        typeof pattern === "string" &&
        pattern.trim() === pattern &&
        grammar.test(pattern) &&
        !pattern
          .split("/")
          .some((segment) => segment === "." || segment === ".."),
    )
  );
}

function pathMayMatch(pattern: string, path: string): boolean {
  const wildcard = pattern.indexOf("**");
  // A recursive wildcard cannot match a file outside its fixed directory prefix.
  return wildcard < 0
    ? path === pattern
    : path.startsWith(pattern.slice(0, wildcard));
}

function pathDefinitelyMatches(pattern: string, path: string): boolean {
  // Only use literal files and terminal recursive wildcards as exclusion proof.
  const wildcard = pattern.indexOf("**");
  if (wildcard < 0) return path === pattern;
  return (
    wildcard === pattern.length - 2 &&
    path.startsWith(pattern.slice(0, wildcard))
  );
}

/** Prove that the supplied files miss this workflow's branch-push path filters. */
export function workflowExcludesDocsPush(
  source: string,
  files: string[],
): boolean {
  let workflow: unknown;
  try {
    const document = parseDocument(source, { version: "1.2" });
    if (document.errors.length || document.warnings.length) return false;
    workflow = document.toJS();
  } catch {
    return false;
  }
  if (
    !mapping(workflow) ||
    !mapping(workflow.jobs) ||
    Object.keys(workflow).some(
      (key) => key !== "on" && key.toLowerCase() === "on",
    )
  )
    return false;
  const jobs = Object.values(workflow.jobs);
  if (!jobs.length || !jobs.every(validJob)) return false;

  const on = workflow.on;
  const events = mapping(on) ? Object.keys(on) : Array.isArray(on) ? on : [on];
  if (
    !events.length ||
    events.some(
      (event) => typeof event !== "string" || !supportedEvents.has(event),
    )
  )
    return false;
  if (
    mapping(on) &&
    Object.entries(on).some(
      ([event, settings]) =>
        settings !== null &&
        !mapping(settings) &&
        !(event === "schedule" && Array.isArray(settings)),
    )
  )
    return false;
  if (!events.includes("push")) return true;
  if (!mapping(on) || !mapping(on.push)) return false;

  const push = on.push;
  const includes = push.paths;
  const ignores = push["paths-ignore"];
  if (
    Object.keys(push).some(
      (key) =>
        key !== "paths" && key !== "paths-ignore" && !refFilters.includes(key),
    ) ||
    refFilters.some(
      (key) => Object.hasOwn(push, key) && !patterns(push[key], literalRef),
    ) ||
    (Object.hasOwn(push, "branches") &&
      Object.hasOwn(push, "branches-ignore")) ||
    (Object.hasOwn(push, "tags") && Object.hasOwn(push, "tags-ignore"))
  )
    return false;

  // Path evidence works independently of whether the branch or tag filters match.
  if (patterns(includes, pathPattern) && !Object.hasOwn(push, "paths-ignore"))
    return includes.every((pattern) =>
      files.every((file) => !pathMayMatch(pattern, file)),
    );
  if (patterns(ignores, pathPattern) && !Object.hasOwn(push, "paths"))
    return files.every((file) =>
      ignores.some((pattern) => pathDefinitelyMatches(pattern, file)),
    );
  return false;
}
