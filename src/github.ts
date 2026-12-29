import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { appendFile, lstat, mkdir, readFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { z } from "zod";
import { SharedAuthError } from "./recovery.js";
import { workflowExcludesDocsPush } from "./target-ci.js";

export type CheckStatus = "pending" | "success" | "failure" | "unknown";

export interface RepositoryConfig {
  id: string;
  path: string;
  github: string;
  branch: string;
  remote: string;
  worktreeRoot: string;
  /** Workflow names or file paths. */
  requiredWorkflows?: string[];
}

export interface TargetHealth {
  sha: string;
  status: CheckStatus;
  url?: string;
  /** Configured workflows with no run, or [] when no workflows are configured and no run exists. */
  missingRuns?: string[];
}

export interface PrInfo {
  number: number;
  url: string;
  head: string;
  base: string;
  branch: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  draft: boolean;
  mergeable: string;
  checks: CheckStatus | "none";
  reviewDecision: string;
  updatedAt: string;
}

export type PrCiInitialized = (
  pr: Pick<PrInfo, "number" | "head">,
  requestedAt: number,
) => boolean;

export function prChecksReady(pr: PrInfo): boolean {
  return pr.checks === "success" || pr.checks === "none";
}

export interface PrComment {
  id: number;
  author: string | null;
  body: string;
  url: string;
  createdAt: string;
  updatedAt: string;
}

export interface PrReview {
  id: number;
  author: string | null;
  body: string;
  url: string;
  state: string;
  commitId: string | null;
  // GitHub's reviews REST endpoint has no updated_at field.
  submittedAt: string | null;
}

export interface PrInlineComment extends PrComment {
  reviewId: number | null;
  inReplyToId: number | null;
  commitId: string | null;
  originalCommitId: string | null;
  path: string;
  line: number | null;
  originalLine: number | null;
  side: string | null;
  startLine: number | null;
  originalStartLine: number | null;
  startSide: string | null;
}

export interface PrReviewContext {
  /** Discussion only; the PR head is tracked separately through PrInfo. */
  fingerprint: string;
  reviews: PrReview[];
  comments: PrComment[];
  inlineComments: PrInlineComment[];
}

export interface Workspace {
  path: string;
  branch: string;
  baseline: string;
}

export interface CommandResult {
  stdout: string;
  stderr: string;
  code: number;
}

export type CommandRunner = (
  file: "git" | "gh",
  args: string[],
  cwd: string,
) => Promise<CommandResult>;

function checkAuthentication(file: "git" | "gh", result: CommandResult) {
  if (!result.code) return;
  const message = result.stderr || result.stdout;
  if (
    (file === "gh" &&
      (result.code === 4 ||
        /HTTP 401\b|\bbad credentials\b|gh auth login/i.test(message))) ||
    (file === "git" &&
      /authentication failed|could not read Username|permission denied \(publickey\)/i.test(
        message,
      ))
  )
    throw new SharedAuthError("GitHub");
}

/** Credentials stay in the caller's environment or existing Git/gh login. */
export const runCommand: CommandRunner = (file, args, cwd) =>
  new Promise((done, reject) => {
    execFile(
      file,
      args,
      { cwd, encoding: "utf8", maxBuffer: 10 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== "number") {
          reject(error);
          return;
        }
        done({ stdout, stderr, code: error ? Number(error.code) : 0 });
      },
    );
  });

interface RawPr {
  number: number;
  url: string;
  headRefOid: string;
  baseRefName: string;
  headRefName: string;
  state: PrInfo["state"];
  isDraft: boolean;
  mergeable: string;
  reviewDecision: string;
  updatedAt: string;
  statusCheckRollup:
    { status?: string; conclusion?: string; state?: string }[] | null;
}

interface RawComment {
  id: number;
  user: { login: string } | null;
  body: string | null;
  html_url: string;
  created_at: string;
  updated_at: string;
}

interface RawReview {
  id: number;
  user: { login: string } | null;
  body: string | null;
  html_url: string;
  state: string;
  commit_id: string | null;
  submitted_at: string | null;
}

interface RawInlineComment extends RawComment {
  pull_request_review_id: number | null;
  in_reply_to_id?: number;
  commit_id: string | null;
  original_commit_id: string | null;
  path: string;
  line?: number | null;
  original_line?: number | null;
  side?: string;
  start_line?: number | null;
  original_start_line?: number | null;
  start_side?: string | null;
}

interface WorkflowRun {
  workflowDatabaseId: number;
  status: string;
  conclusion: string;
  headSha: string;
  url: string;
}

interface WorkflowDefinition {
  name: string;
  path: string;
  state: string;
}

interface RefActivity {
  activity_type: string;
  ref: string;
  before: string;
  after: string;
}

interface Ownership {
  repo: string;
  path: string;
  baseline: string;
}
interface Worktree {
  path: string;
  branch?: string;
}

const prFields =
  "number,url,headRefOid,baseRefName,headRefName,state,isDraft,mergeable,reviewDecision,updatedAt,statusCheckRollup";
const runFields = "workflowDatabaseId,status,conclusion,headSha,url";
const issuePattern = /^[a-z0-9][a-z0-9_-]*$/;
const objectIdPattern = /^[0-9a-f]{40}$/;

// Git records canonical worktree paths (notably /private/tmp on macOS).
function canonicalPath(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return resolve(canonicalPath(dirname(absolute)), basename(absolute));
  }
}

function aggregate(statuses: CheckStatus[]): CheckStatus {
  if (!statuses.length) return "unknown";
  if (statuses.includes("failure")) return "failure";
  if (statuses.includes("pending")) return "pending";
  if (statuses.includes("unknown")) return "unknown";
  return "success";
}

function skipsPushChecks(message: string): boolean {
  if (/\[(?:skip ci|ci skip|no ci|skip actions|actions skip)\]/.test(message))
    return true;
  // GitHub requires two empty lines before the trailer block and skip-checks last.
  return /\n\n\n(?:[A-Za-z0-9-]+[ \t]*:[^\n]*\n(?:[ \t][^\n]*\n)*)*skip-checks: ?true$/.test(
    message.replaceAll("\r\n", "\n"),
  );
}

function checkStatus(check: {
  status?: string;
  conclusion?: string;
  state?: string;
}): CheckStatus {
  const state = (check.conclusion || check.state || "").toUpperCase();
  if (check.status && check.status.toUpperCase() !== "COMPLETED")
    return "pending";
  if (["SUCCESS", "NEUTRAL", "SKIPPED"].includes(state)) return "success";
  if (
    [
      "PENDING",
      "EXPECTED",
      "QUEUED",
      "IN_PROGRESS",
      "WAITING",
      "REQUESTED",
    ].includes(state)
  )
    return "pending";
  if (
    [
      "FAILURE",
      "ERROR",
      "CANCELLED",
      "TIMED_OUT",
      "ACTION_REQUIRED",
      "STARTUP_FAILURE",
      "STALE",
    ].includes(state)
  )
    return "failure";
  return "unknown";
}

function toComment(raw: RawComment): PrComment {
  return {
    id: raw.id,
    author: raw.user?.login ?? null,
    body: raw.body ?? "",
    url: raw.html_url,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
  };
}

export class GitHub {
  readonly repo: RepositoryConfig;
  private readonly runner: CommandRunner;

  constructor(
    repo: RepositoryConfig,
    runner: CommandRunner = runCommand,
    private readonly prCiInitialized?: PrCiInitialized,
  ) {
    this.repo = {
      ...repo,
      path: canonicalPath(repo.path),
      worktreeRoot: canonicalPath(repo.worktreeRoot),
    };
    this.runner = runner;
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(repo.remote))
      throw new Error("Invalid Git remote name");
    if (!repo.branch || repo.branch.startsWith("-"))
      throw new Error("Invalid target branch");
  }

  private toPr(raw: RawPr, requestedAt: number): PrInfo {
    const rollup = raw.statusCheckRollup;
    let checks: PrInfo["checks"] = Array.isArray(rollup)
      ? aggregate(rollup.map(checkStatus))
      : "unknown";
    if (
      this.prCiInitialized &&
      raw.state === "OPEN" &&
      raw.baseRefName === this.repo.branch &&
      raw.headRefOid
    ) {
      const initialized = this.prCiInitialized(
        { number: raw.number, head: raw.headRefOid },
        requestedAt,
      );
      if (!initialized && checks === "success") checks = "pending";
      if (initialized && Array.isArray(rollup) && rollup.length === 0)
        checks = "none";
    }
    return {
      number: raw.number,
      url: raw.url,
      head: raw.headRefOid,
      base: raw.baseRefName,
      branch: raw.headRefName,
      state: raw.state,
      draft: raw.isDraft,
      mergeable: raw.mergeable,
      checks,
      reviewDecision: raw.reviewDecision ?? "",
      updatedAt: raw.updatedAt,
    };
  }

  private async command(
    file: "git" | "gh",
    args: string[],
    cwd = this.repo.path,
  ): Promise<string> {
    const result = await this.runner(file, args, cwd);
    checkAuthentication(file, result);
    if (result.code !== 0)
      throw new Error(
        `${file} ${args[0]} failed: ${(result.stderr || result.stdout).trim()}`,
      );
    return result.stdout.trim();
  }

  private gh(args: string[]): Promise<string> {
    return this.command("gh", [...args, "--repo", this.repo.github]);
  }

  async worktreeStatus(path: string) {
    const head = await this.command("git", ["rev-parse", "HEAD"], path);
    const changes = await this.command(
      "git",
      ["status", "--porcelain", "--untracked-files=all"],
      path,
    );
    return { head, clean: changes.length === 0 };
  }

  private ghApi(endpoint: string, args: string[]): Promise<string> {
    const repository = this.repo.github
      .split("/")
      .map(encodeURIComponent)
      .join("/");
    return this.command("gh", [
      "api",
      `repos/${repository}/${endpoint}`,
      ...args,
    ]);
  }

  async workflowOverride(head: string): Promise<string | undefined> {
    // A non-recursive tree lists only the root, even for large repositories.
    const root = z
      .object({
        truncated: z.literal(false),
        tree: z.array(
          z.object({
            path: z.string().min(1),
            mode: z.string().optional(),
            sha: z.string().optional(),
          }),
        ),
      })
      .safeParse(
        JSON.parse(
          await this.ghApi(`git/trees/${encodeURIComponent(head)}`, []),
        ),
      );
    if (!root.success)
      throw new Error("Incomplete GitHub root tree for review");
    const file = root.data.tree.find(
      (entry) => entry.path === "WORKFLOW-OVERRIDE.md",
    );
    if (!file) return undefined;
    if (
      !file.sha ||
      !/^[0-9a-f]{40}$/.test(file.sha) ||
      !["100644", "100755"].includes(file.mode ?? "")
    )
      throw new Error("Expected a regular workflow override file");
    return this.ghApi(`git/blobs/${file.sha}`, [
      "-H",
      "Accept: application/vnd.github.raw+json",
    ]);
  }

  async targetCommit(): Promise<string> {
    await this.command("git", [
      "check-ref-format",
      `refs/heads/${this.repo.branch}`,
    ]);
    const ref = `refs/remotes/${this.repo.remote}/${this.repo.branch}`;
    await this.command("git", [
      "fetch",
      "--no-tags",
      this.repo.remote,
      `+refs/heads/${this.repo.branch}:${ref}`,
    ]);
    return this.command("git", ["rev-parse", "--verify", `${ref}^{commit}`]);
  }

  private async worktrees(): Promise<Worktree[]> {
    const output = await this.command("git", [
      "worktree",
      "list",
      "--porcelain",
      "-z",
    ]);
    const result: Worktree[] = [];
    let current: Worktree | undefined;
    for (const field of output.split("\0")) {
      if (field.startsWith("worktree ")) {
        current = { path: resolve(field.slice(9)) };
        result.push(current);
      } else if (current && field.startsWith("branch refs/heads/")) {
        current.branch = field.slice(18);
      }
    }
    return result;
  }

  private ownerKey(branch: string): string {
    return `branch.${branch}.symphony-owner`;
  }

  private async ownership(branch: string): Promise<Ownership | null> {
    const result = await this.runner(
      "git",
      ["config", "--local", "--get", this.ownerKey(branch)],
      this.repo.path,
    );
    if (result.code === 1) return null;
    if (result.code !== 0)
      throw new Error(
        `Cannot read workspace ownership: ${result.stderr.trim()}`,
      );
    return JSON.parse(result.stdout) as Ownership;
  }

  private async localHead(branch: string): Promise<string | null> {
    const result = await this.runner(
      "git",
      ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`],
      this.repo.path,
    );
    if (result.code === 1) return null;
    if (result.code !== 0)
      throw new Error(`Cannot read local branch: ${result.stderr.trim()}`);
    return result.stdout.trim();
  }

  private workspacePath(branch: string): string {
    const issue = branch.slice("symphony/".length);
    if (!branch.startsWith("symphony/") || !issuePattern.test(issue))
      throw new Error("Not a managed Symphony branch");
    return resolve(this.repo.worktreeRoot, issue);
  }

  async prepare(issueId: string): Promise<Workspace> {
    const issue = issueId.toLowerCase();
    if (!issuePattern.test(issue))
      throw new Error(
        "Issue ID must contain only letters, numbers, underscores, and hyphens",
      );
    const branch = `symphony/${issue}`;
    const path = this.workspacePath(branch);
    const baseline = await this.targetCommit();
    const owner = await this.ownership(branch);
    const head = await this.localHead(branch);
    const worktree = (await this.worktrees()).find(
      (entry) => entry.path === path,
    );
    if (owner && (owner.repo !== this.repo.id || owner.path !== path))
      throw new Error("Workspace ownership does not match");
    if ((head || worktree) && !owner)
      throw new Error(
        "Refusing to adopt an existing unmanaged branch or worktree",
      );
    if (worktree) {
      if (worktree.branch !== branch)
        throw new Error("Workspace is on a different branch");
      await lstat(path);
      return { path, branch, baseline: owner!.baseline };
    }
    try {
      await lstat(path);
      throw new Error(
        "Workspace path already exists outside the managed worktree",
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (
      this.repo.worktreeRoot === resolve(this.repo.path, ".symphony/worktrees")
    ) {
      // Keep nested runtime worktrees out of the shared checkout's Git status.
      const exclude = resolve(
        this.repo.path,
        await this.command("git", ["rev-parse", "--git-path", "info/exclude"]),
      );
      let contents = "";
      try {
        contents = await readFile(exclude, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      if (!contents.split(/\r?\n/).includes("/.symphony/")) {
        await mkdir(dirname(exclude), { recursive: true });
        await appendFile(
          exclude,
          `${contents && !contents.endsWith("\n") ? "\n" : ""}/.symphony/\n`,
        );
      }
    }
    await mkdir(this.repo.worktreeRoot, { recursive: true });
    const metadata: Ownership = owner ?? { repo: this.repo.id, path, baseline };
    // Record ownership before creating the worktree so a restart can resume it.
    await this.command("git", [
      "config",
      "--local",
      this.ownerKey(branch),
      JSON.stringify(metadata),
    ]);
    await this.command("git", [
      "worktree",
      "add",
      ...(head ? [] : ["-b", branch]),
      "--",
      path,
      head ? branch : metadata.baseline,
    ]);
    return { path, branch, baseline: metadata.baseline };
  }

  async pr(number: number): Promise<PrInfo> {
    if (!Number.isSafeInteger(number) || number < 1)
      throw new Error("Invalid pull request number");
    const requestedAt = Date.now();
    return this.toPr(
      JSON.parse(
        await this.gh(["pr", "view", String(number), "--json", prFields]),
      ) as RawPr,
      requestedAt,
    );
  }

  /** Read the GitHub-owned discussion without persisting review content. */
  async reviewContext(number: number): Promise<PrReviewContext> {
    if (!Number.isSafeInteger(number) || number < 1)
      throw new Error("Invalid pull request number");
    const list = async <T extends { id: number }>(
      endpoint: string,
    ): Promise<T[]> => {
      // gh api does not accept --repo. --slurp preserves all paginated arrays.
      const pages = JSON.parse(
        await this.ghApi(`${endpoint}?per_page=100`, ["--paginate", "--slurp"]),
      ) as T[][];
      return pages.flat().sort((a, b) => a.id - b.id);
    };
    const [rawReviews, rawComments, rawInlineComments] = await Promise.all([
      list<RawReview>(`pulls/${number}/reviews`),
      list<RawComment>(`issues/${number}/comments`),
      list<RawInlineComment>(`pulls/${number}/comments`),
    ]);
    const reviews = rawReviews.map((raw): PrReview => ({
      id: raw.id,
      author: raw.user?.login ?? null,
      body: raw.body ?? "",
      url: raw.html_url,
      state: raw.state,
      commitId: raw.commit_id ?? null,
      submittedAt: raw.submitted_at ?? null,
    }));
    const comments = rawComments.map(toComment);
    const inlineComments = rawInlineComments.map((raw): PrInlineComment => ({
      ...toComment(raw),
      reviewId: raw.pull_request_review_id ?? null,
      inReplyToId: raw.in_reply_to_id ?? null,
      commitId: raw.commit_id ?? null,
      originalCommitId: raw.original_commit_id ?? null,
      path: raw.path,
      line: raw.line ?? null,
      originalLine: raw.original_line ?? null,
      side: raw.side ?? null,
      startLine: raw.start_line ?? null,
      originalStartLine: raw.original_start_line ?? null,
      startSide: raw.start_side ?? null,
    }));
    const discussion = { reviews, comments, inlineComments };
    const fingerprint = createHash("sha256")
      .update(JSON.stringify(discussion))
      .digest("hex");
    return { fingerprint, ...discussion };
  }

  async findPr(branch: string): Promise<PrInfo | null> {
    const requestedAt = Date.now();
    const prs = JSON.parse(
      await this.gh([
        "pr",
        "list",
        "--head",
        branch,
        "--base",
        this.repo.branch,
        "--state",
        "all",
        "--limit",
        "100",
        "--json",
        prFields,
      ]),
    ) as RawPr[];
    const matches = prs.filter(
      (pr) => pr.headRefName === branch && pr.baseRefName === this.repo.branch,
    );
    const pr = matches.find((pr) => pr.state === "OPEN") ?? matches[0];
    return pr ? this.toPr(pr, requestedAt) : null;
  }

  async validateWorkflows(): Promise<void> {
    const required = this.repo.requiredWorkflows ?? [];
    if (!required.length) return;
    const workflows = JSON.parse(
      await this.gh([
        "workflow",
        "list",
        "--all",
        "--limit",
        "1000",
        "--json",
        "name,path,state",
      ]),
    ) as WorkflowDefinition[];
    const problems: string[] = [];
    for (const configured of required) {
      const workflow = workflows.find(
        (candidate) =>
          configured === candidate.name ||
          configured === candidate.path ||
          configured === basename(candidate.path),
      );
      if (!workflow)
        problems.push(`${JSON.stringify(configured)} does not exist`);
      else if (workflow.state !== "active") {
        problems.push(`${JSON.stringify(configured)} is ${workflow.state}`);
      }
    }
    if (problems.length) {
      const available =
        workflows
          .map(
            (workflow) =>
              `${workflow.name} (${workflow.path}, ${workflow.state})`,
          )
          .join("; ") || "none";
      throw new Error(
        `Invalid required_workflows for ${this.repo.github}: ${problems.join("; ")}. ` +
          `Available workflows: ${available}. Configure an existing active CI workflow name or path.`,
      );
    }
  }

  private async docsPushExcluded(sha: string): Promise<boolean> {
    if (!objectIdPattern.test(sha)) return false;
    const readGit = async (args: string[]) => {
      const result = await this.runner(
        "git",
        ["--no-replace-objects", ...args],
        this.repo.path,
      );
      // Missing local objects leave the proof incomplete.
      return result.code === 0 ? result.stdout : undefined;
    };
    const commit = await readGit(["cat-file", "commit", sha]);
    const headers = commit?.split("\n\n", 1)[0].split("\n") ?? [];
    const parents = headers.filter((line) => line.startsWith("parent "));
    const parent = parents[0]?.slice("parent ".length);
    if (parents.length !== 1 || !parent || !objectIdPattern.test(parent))
      return false;

    const diff = await readGit([
      "diff-tree",
      "--no-commit-id",
      "-r",
      "--raw",
      "-z",
      "--no-renames",
      "--ignore-submodules=none",
      parent,
      sha,
      "--",
    ]);
    const changed = diff?.split("\0") ?? [];
    if (changed.pop() !== "" || !changed.length || changed.length % 2)
      return false;
    const files: string[] = [];
    for (let i = 0; i < changed.length; i += 2) {
      if (
        !/^:(?:000000|100644) (?:000000|100644) [0-9a-f]+ [0-9a-f]+ [AMD]$/.test(
          changed[i],
        ) ||
        !changed[i + 1].startsWith("docs/") ||
        !changed[i + 1].endsWith(".md")
      )
        return false;
      files.push(changed[i + 1]);
    }

    // GitHub filters the entire branch update. Only the latest activity can
    // establish its range when a target SHA might have been pushed again later.
    const ref = `refs/heads/${this.repo.branch}`;
    const activity: unknown = JSON.parse(
      await this.ghApi(
        `activity?ref=${encodeURIComponent(ref)}&per_page=1&direction=desc`,
        [],
      ),
    );
    if (!Array.isArray(activity) || activity.length !== 1) return false;
    const [latest] = activity as (RefActivity | null)[];
    if (
      latest?.activity_type !== "pr_merge" ||
      latest.ref !== ref ||
      latest.before !== parent ||
      latest.after !== sha
    )
      return false;

    const tree = await readGit(["ls-tree", "-z", `${sha}:.github/workflows`]);
    const entries = tree?.split("\0") ?? [];
    if (entries.pop() !== "") return false;
    const workflows = entries.filter((entry) => /\.ya?ml$/i.test(entry));
    if (!workflows.length) return false;
    for (const entry of workflows) {
      const blob = /^100(?:644|755) blob ([0-9a-f]{40})\t/.exec(entry)?.[1];
      if (!blob) return false;
      const source = await readGit(["cat-file", "blob", blob]);
      if (source === undefined || !workflowExcludesDocsPush(source, files))
        return false;
    }
    return true;
  }

  async masterHealth(
    options: { sha?: string; checkSkip?: boolean } = {},
  ): Promise<TargetHealth> {
    const sha = options.sha ?? (await this.targetCommit());
    const workflows = this.repo.requiredWorkflows;
    let runs: WorkflowRun[];
    let noRunsReported = false;
    const missingRuns: string[] = [];
    const args = [
      "run",
      "list",
      "--branch",
      this.repo.branch,
      "--commit",
      sha,
      "--json",
      runFields,
    ];
    if (workflows?.length) {
      runs = [];
      for (const workflow of workflows) {
        const found = JSON.parse(
          await this.gh([...args, "--workflow", workflow, "--limit", "1"]),
        ) as WorkflowRun[];
        const run = found.find((run) => run.headSha === sha);
        if (run) runs.push(run);
        else missingRuns.push(workflow);
      }
    } else {
      const found = JSON.parse(
        await this.gh([...args, "--limit", "100"]),
      ) as WorkflowRun[];
      noRunsReported = Array.isArray(found) && found.length === 0;
      const latest = new Map<number, WorkflowRun>();
      for (const run of found)
        if (run.headSha === sha && !latest.has(run.workflowDatabaseId))
          latest.set(run.workflowDatabaseId, run);
      runs = [...latest.values()];
    }
    const states = runs.map((run) =>
      checkStatus({ status: run.status, conclusion: run.conclusion }),
    );
    const status = aggregate(states);
    const url =
      runs.find((_, index) => states[index] === status)?.url ?? runs[0]?.url;
    const health = { sha, status, ...(url ? { url } : {}) };
    if (!runs.length || (status === "success" && missingRuns.length)) {
      if (options.checkSkip) {
        const message = await this.ghApi(`commits/${encodeURIComponent(sha)}`, [
          "--jq",
          ".commit.message",
        ]);
        if (skipsPushChecks(message)) return { ...health, status: "success" };
        if (noRunsReported && (await this.docsPushExcluded(sha)))
          return { ...health, status: "success" };
      }
      return { ...health, status: "unknown", missingRuns };
    }
    return health;
  }

  private assertTarget(pr: PrInfo): void {
    if (pr.base !== this.repo.branch)
      throw new Error(
        `PR #${pr.number} targets ${pr.base}, expected ${this.repo.branch}`,
      );
  }

  async merge(number: number, expectedHead: string): Promise<void> {
    const pr = await this.pr(number);
    this.assertTarget(pr);
    if (pr.head !== expectedHead)
      throw new Error("PR head changed before merge");
    if (pr.state !== "OPEN" || pr.draft || pr.mergeable !== "MERGEABLE")
      throw new Error("PR is not ready to merge");
    if (!prChecksReady(pr)) throw new Error(`PR checks are ${pr.checks}`);
    if (["REVIEW_REQUIRED", "CHANGES_REQUESTED"].includes(pr.reviewDecision))
      throw new Error(`PR review decision is ${pr.reviewDecision}`);
    const required = await this.runner(
      "gh",
      [
        "pr",
        "checks",
        String(number),
        "--required",
        "--json",
        "bucket,name",
        "--repo",
        this.repo.github,
      ],
      this.repo.path,
    );
    if (required.code !== 0) {
      checkAuthentication("gh", required);
      const diagnostic = required.stderr.trim();
      // gh reports zero contexts before applying its required-check filter.
      const empty =
        pr.checks === "none" &&
        required.code === 1 &&
        diagnostic === `no checks reported on the '${pr.branch}' branch`;
      if (
        !empty &&
        !/^no required checks reported on the '.+' branch$/.test(diagnostic)
      ) {
        throw new Error(
          `Cannot verify required checks: ${(required.stderr || required.stdout).trim()}`,
        );
      }
    } else {
      const checks = JSON.parse(required.stdout) as { bucket: string }[];
      if (checks.some((check) => !["pass", "skipping"].includes(check.bucket)))
        throw new Error("Required checks have not passed");
    }
    await this.gh([
      "pr",
      "merge",
      String(number),
      "--squash",
      "--match-head-commit",
      expectedHead,
    ]);
  }

  async cleanup(
    workspace: { path: string; branch: string },
    prNumber: number,
  ): Promise<void> {
    const path = canonicalPath(workspace.path);
    if (path !== this.workspacePath(workspace.branch))
      throw new Error("Workspace path is outside its managed location");
    const pr = await this.pr(prNumber);
    this.assertTarget(pr);
    if (pr.state !== "MERGED" || pr.branch !== workspace.branch || !pr.head)
      throw new Error("Cleanup requires the matching merged pull request");
    const owner = await this.ownership(workspace.branch);
    const head = await this.localHead(workspace.branch);
    const worktree = (await this.worktrees()).find(
      (entry) => entry.path === path,
    );
    const remote = await this.command("git", [
      "ls-remote",
      "--heads",
      this.repo.remote,
      `refs/heads/${workspace.branch}`,
    ]);
    const remoteHead = remote.split(/\s+/)[0];
    if (!head && !worktree && !remoteHead && !owner) return;
    if (!owner || owner.repo !== this.repo.id || owner.path !== path)
      throw new Error("Cleanup requires owned workspace metadata");
    if (remoteHead && remoteHead !== pr.head)
      throw new Error("Remote branch changed since the merged PR");
    if (worktree) {
      if (worktree.branch !== workspace.branch)
        throw new Error("Workspace is on a different branch");
      const dirty = await this.command(
        "git",
        ["status", "--porcelain", "--untracked-files=all"],
        path,
      );
      if (dirty) throw new Error("Refusing to remove a dirty workspace");
    }
    if (head && head !== pr.head) {
      // Updating a PR on GitHub can leave the idle local worktree behind.
      // Fetch the retained PR ref, then prove all local work is in that PR.
      await this.command("git", [
        "fetch",
        "--no-tags",
        this.repo.remote,
        `refs/pull/${prNumber}/head`,
      ]);
      const fetched = await this.command("git", [
        "rev-parse",
        "--verify",
        "FETCH_HEAD^{commit}",
      ]);
      if (fetched !== pr.head)
        throw new Error("Fetched PR head does not match the merged PR");
      const ancestor = await this.runner(
        "git",
        ["merge-base", "--is-ancestor", head, pr.head],
        this.repo.path,
      );
      if (ancestor.code !== 0)
        throw new Error("Local branch changed since the merged PR");
    }
    if (remoteHead) {
      await this.command("git", [
        "push",
        `--force-with-lease=refs/heads/${workspace.branch}:${pr.head}`,
        this.repo.remote,
        `:refs/heads/${workspace.branch}`,
      ]);
    }
    if (worktree) await this.command("git", ["worktree", "remove", "--", path]);
    // Squash merges do not make the PR head an ancestor of the target branch.
    // The merged PR and head/ancestry checks above authorize deletion.
    if (head)
      await this.command("git", ["branch", "-D", "--", workspace.branch]);
    else
      await this.command("git", [
        "config",
        "--local",
        "--remove-section",
        `branch.${workspace.branch}`,
      ]);
  }
}
