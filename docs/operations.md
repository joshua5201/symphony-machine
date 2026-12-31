# Operations

Start with the [README quick start](../README.md#quick-start). This guide covers setup variations and operating an existing installation. Settings live in the gitignored `symphony.yaml`; use the [annotated example](../symphony.example.yaml) as the configuration reference.

## Unattended decisions

Symphony sets `approvalPolicy.granular.mcp_elicitations` to `false` on Codex thread creation, resume and turn start. Codex rejects MCP prompts and returns control to the agent. Other approval categories retain automatic review. Update and restart each execution host to apply the policy.

Codex declines unattended command and file approvals, grants no additional permissions and cancels MCP prompts. The agent can continue independently authorized work. A blocking user question still requires the owner.

Both providers can recover from individual tool errors. The runner checks the final turn and the required delivery evidence. A failed read, denied operation or diagnostic from an earlier step cannot invalidate a successful handoff. A Lead that still lacks a required MCP operation reports `SYMPHONY_BLOCKED_MCP` on the final line. A reviewer must report any unresolved prerequisite and may only advance a review with the required evidence. Both reviewers must publish a GitHub COMMENT review with the requested attempt marker and decision on the current PR head before a non-blocked handoff. Update the master and assigned workers to apply these changes. Requeue an older review that lacks the marker in In Review after checking the published decision.

For a stopped execution or review, check the node and provider in the Linear comment. Known Linear MCP failures include the recognized operation and HTTP status when available. Unknown details stay unknown. Check the indicated node's diagnostics before requeuing. For review failures, compare any published GitHub review with the current head and decision before resuming. A stopped attempt grants no approval.

When a decision is required, Lead records the question, impact and recovery condition in Linear and marks the issue Blocked with the configured human label. If the agent cannot write to Linear, a final line beginning with `SYMPHONY_BLOCKED_HUMAN ` supplies the ticket-safe text to the coordinator. This fallback requires a completed turn. A provider interruption before handoff may still require inspection of the saved session.

## Agent installation

The installer links `symphony-intake` and `symphony-execute` individually under `~/.agents/skills`, and `WORKFLOW.md` and `LINEAR-CONTRACT.md` under `~/.agents/workflows`. Parent directories must be real directories so unrelated skills can coexist. Reinstalling keeps correct links and refuses conflicting content; it checks all destinations before changing anything.

To inspect or install into a different home directory:

```sh
node scripts/install-agent-assets.mjs --dry-run /path/to/home
node scripts/install-agent-assets.mjs /path/to/home
```

On Windows, skill directories use junctions and Markdown files use symbolic links. Enable Developer Mode or run with symbolic-link privileges for those files. Installed links follow this checkout's contents, including branch changes. Start a fresh agent session to discover newly installed skills; the installer does not configure Codex, logins, plugins, or services.

### Antigravity stages

The default for Lead, independent review and merge planning is Codex. Set `agents` under one entry in `repositories` to switch individual stages. For example, this keeps Lead, Implementation and merge planning on Codex and assigns review to Neon High.

```yaml
    agents:
      review:
        provider: antigravity
        model: gemini-4-neon-high
        reasoning: high
```

- `lead`, `review` and `merge` can each select a provider, model and reasoning effort. Merge planning defaults to the global Codex review settings. Projects sharing a GitHub target must agree on the merge node and resolved planner settings. The coordinator still owns actual merges and cleanup.
- The Lead decides whether and when to assign work to Implementation workers. When it assigns work, `implementation` specifies the workers' model and reasoning on the Lead provider. Codex defaults to the global Implementation settings. Antigravity defaults to the project's Lead settings. Lead and Implementation ticket labels can override the corresponding settings. If a model slug encodes effort, keep the two consistent. The Lead verifies assigned work and its evidence before handing off a PR for independent review.
- Antigravity Lead sessions start with swarm tools available. When the Lead uses them to assign work, the runner checks the roster and completion reports on the board before recording the review handoff. If worker verification is incomplete, check the saved session and return the issue to Todo to resume the Lead once the problem is resolved.
- Stage selection is independent of `nodes`. Run setup on each assigned host under the account running the master or worker. The worker uses its own optional top-level `antigravity.command` and `antigravity.linear_mcp_server`. Update workers before routing tasks to them. Maintenance and the existing Codex startup checks still require Codex.

Install the [official Antigravity CLI](https://antigravity.google/docs/getting-started/) (tested with 1.6.1). Set `antigravity.command` to the absolute executable path if `agy` is outside the runner's PATH. Check the existing login and available model slugs on that host.

```sh
agy login --status
agy models
agy mcp list
```

For an SSH login, use `agy login --no-browser` if necessary. If the official Linear server is missing, run `agy mcp add linear https://mcp.linear.app/mcp`. Start `agy` from the project, open `/mcp`, select the server and choose **Authenticate** with the arrow keys. Complete OAuth in that terminal. Confirm the server shows **Authed**. Keep authorization codes and login stores private. The controller and Codex retain their own Linear sessions. The master's `doctor` checks the local Google login and probes Auto for local stages with a CLI-only command. Verify Linear access separately.

Selecting Antigravity sends that stage's task context and relevant repository and tool data to Google. The runner launches the official CLI in Auto mode with the terminal sandbox and per-run permissions. Reviewers read Linear, post their conclusions to GitHub and return a structured decision to the master for Linear handoff. Lead and merge planning may also update Linear within the workflow. Auto requires a working [terminal sandbox](https://antigravity.google/docs/sandbox/?tab=cli). If the CLI warns that Auto is unavailable and falls back to its default mode, the runner stops before submitting the task. On Linux, check whether AppArmor permits the CLI to use user namespaces. Auto can still deny an operation. Check the saved session and assigned host's permissions before requeuing a blocked task. Do not enable global tool bypass or trust the whole home directory.

Review and Merge planning start in a temporary directory. The CLI reads the repository by path and uses explicit GitHub repository arguments. Its file policy denies edits to the checkout and the terminal sandbox keeps ordinary commands outside the checkout's write scope. Auto still evaluates tool calls, including requests to run commands outside the sandbox. Keep those authorization decisions in mind when choosing a host. A Review handoff requires a GitHub COMMENT review on the assigned head with the current attempt marker and decision. A missing review stops promotion. A read-only reviewer can report an unresolved human question to the coordinator, which records the question and adds `needs-human` in the blocked state.

The reviewer’s per-run allow list includes the `gh pr review` prefix so either order of `--repo` and `--comment` works. The prompt requires `--comment` only. The CLI permission also covers approval and change requests. The coordinator accepts only matching COMMENT evidence for delivery and cannot undo an incorrect GitHub write.

When an Antigravity review ends unsuccessfully due to a tool confirmation denial, the master can resume the saved Antigravity review conversation up to twice on subsequent review polls. Update both the master and any worker assigned to Antigravity review to use this behavior. It checks the current PR and looks for the same attempt marker before retrying. When the review is already present it denies the review command and requests the structured handoff only. A human question still needs the owner. After repeated denial, check the host’s tool permissions before clearing `needs-human` and returning the ticket to review. Keep the existing conversation unless you explicitly want a new session.

Antigravity task launch requires a POSIX `/bin/sh` (Linux or macOS). The launcher registers the child PID before authorizing it to execute the CLI in the same process. The host keeps temporary job and conversation ownership records for detached CLI processes. If the launcher crashes while a child is still working, the restarted runner declines an overlapping dispatch. Check the original host and session before requeuing a blocked attempt. Keep the same OS account and temporary directory across restarts.

Changing stage settings requires an operator restart. Existing conversations retain their original provider, defaults and host, including pre-upgrade Codex threads. To apply new routing to an existing ticket, request `new-session` when requeuing it. To roll back routing for new work, remove the override. Keep the original executable and login available while sessions are still in use. An Antigravity sign-in failure pauses the affected project. Restore the Google or Linear login on the assigned host and use project Resume. Remote workers verify the login on the next turn.

## Migrating a linked .agents directory

If `~/.agents` or its `skills`/`workflows` parent is a whole-directory link (for example, into dotfiles), inspect the target and preserve unrelated assets before replacing the link with a real directory. Then rerun the installer. It refuses linked parents to avoid writing into another repository. Dotfiles is not a Symphony dependency.

## Tuning the runner

Polling, merge timing, per-repository concurrency, and maintenance settings reload while running. Invalid edits leave the previous configuration active. Repository, runtime, authentication-path, and dashboard bind changes require a restart. Lowering concurrency lets active jobs finish. Source changes take effect on the next start; editing or publishing source does not restart a running process.

| Setting                        | Default | Purpose                                               |
| ------------------------------ | ------- | ----------------------------------------------------- |
| `polling.linear_seconds`       | 120     | Todo, dependencies, and interrupted executions        |
| `polling.review_seconds`       | 180     | Review candidates                                     |
| `polling.github_seconds`       | 120     | PR, CI, merge, and cleanup tracking                   |
| `polling.master_ci_seconds`    | 300     | Target-branch CI                                      |
| `polling.dashboard_seconds`    | 300     | Dashboard's Linear snapshot                           |
| `merge.group_interval_minutes` | 30      | New merge group admission per repository              |
| `merge.cooldown_minutes`       | 5       | Observation after successful target CI for each merge |
| `maintenance.interval_hours`   | 24      | Maintenance scans                                     |

Each `repositories` entry has its own `concurrency` limits: 3 execution tickets, 1 combined review/merge-planning agent, and 1 maintenance scan by default. There is no global cap. Merge operations run serially per repository. Dependency waiting consumes no agent slot.

Scheduled merge groups contain the eligible PRs at admission time; later PRs wait for another group. After each merge, the runner waits for successful target CI and the observation window before continuing. Conflicts, required branch updates, failed checks, or missing current-head verification return work to the original Lead. Ready to merge does not bypass GitHub protections.

### Maintenance and CI repair

Maintenance starts when due, including first startup. By default it starts only when an execution slot is free and no review or merge is running in that repository. It investigates one theme per round, such as duplicate implementations or documentation drift, and creates bounded tickets under `maintenance.policy`. Set `maintenance.enabled: false` to disable scans. Existing work is not interrupted when product work arrives; maintenance tickets use the normal execution pool behind product work.

Before creating Todo work, the maintenance agent counts open `[Maintenance]` tickets in the project against `maintenance.max_open_tickets` (default 5). Backlog tickets are excluded. Concrete proposals awaiting a human decision go to Backlog with the question to resolve. When the limit is full, additional justified findings go to Backlog for a scheduling decision.

A completed agent turn reporting at least one newly created ticket advances the scan checkpoint, even if the agent also reports a blocker. Check the summary for remaining scope. With no new tickets, only a completed investigation and triage advances the checkpoint. Failed or interrupted turns do not advance it.

A failed target-branch CI run pauses ordinary merges and creates a deduplicated `[CI repair]` ticket. Repair PRs take priority and still require review and passing candidate checks. When a repair needs no PR, the Lead can close the incident after confirming that required GitHub checks passed on the original failing SHA while it remains the target, and recording the evidence in Linear. Ordinary merges resume after successful target CI and observation. Configure `required_workflows` to identify the workflows that establish target health. By default, a missing run keeps the target health unknown.

When target CI evidence is missing, the runner gives each new target SHA 15 minutes for workflow discovery and remembers the first observation across restarts. Set `target_ci_init_delay_seconds` to customize the window. An explicitly configured window also delays green results until a fresh query after expiry. Once the window expires, a successful GitHub query must show the configured workflows, or at least one run when no workflows are configured. If required evidence is absent, the runner checks the actual target commit message for a GitHub Actions skip instruction.

When `required_workflows` is empty and the fresh query returns zero runs, the runner can also accept a documentation-only merge. The latest GitHub activity for the configured branch must record a PR merge from the target commit's sole parent to the exact target SHA. The complete branch update must contain only regular Markdown files under `docs/`, including both paths of any rename. The runner checks the workflow definitions at that SHA and requires every workflow's trigger rules to rule out a push run for those files. It recognizes literal paths and simple recursive directory filters. For `uses` steps, it accepts literal `owner/repo` action references pinned to a `vN`, `vN.N`, or `vN.N.N` tag or a full 40-character commit SHA. Unsupported syntax, reusable workflow jobs, or incomplete evidence leave target CI unknown. Verified documentation-only merges follow the normal post-merge cooldown and live rechecks.

If target CI evidence is still missing, the runner moves otherwise eligible Ready to merge tickets to Blocked and posts one `TARGET_CI_MISSING` comment per ticket and target SHA. The comment identifies the branch, commit and missing runs. After resolving the target CI condition, return the ticket to Ready to merge. Pending runs continue to be polled and API errors are retried.

For path-filtered PR checks, set `pr_ci_init_delay_seconds` on the repository (for example, 120). The runner tracks each PR head separately and retains its discovery time across restarts. After the window, a fresh GitHub response with an empty check list can admit the head to review and merge. A new commit starts its own window. Reported checks, required branch checks, independent review and the final head verification still apply.

## Dashboard access

The dashboard runs inside the foreground runner and closes with it. Its controls pause/resume Symphony-managed work; independent intake sessions remain available.

Keep actual bind settings in private local configuration:

```yaml
dashboard:
  enabled: true
  host: 127.0.0.1
  port: 4310
```

| Access       | Configuration                                      |
| ------------ | -------------------------------------------------- |
| This machine | Keep `host: 127.0.0.1`.                            |
| Direct LAN   | Set `host: 0.0.0.0` or a local interface address.  |
| Tailnet      | Keep loopback and forward it with Tailscale Serve. |

Anyone who can reach the listener can read ticket/session information and pause/resume work. There is no application authentication. Set `enabled: false` to disable the dashboard; bind changes apply on the next runner start.

For [Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve):

```bash
tailscale serve --bg http://127.0.0.1:4310
```

Use the returned address. Tailscale is configured separately; keep personal addresses and domains out of tracked source.

### Reading the board and taking over a session

Each project has a tab. Columns reflect Linear state separately from agent activity. Todo shows all current project Todo tickets. In Progress, Review, Ready to merge, Blocked, and Done show tickets handled by Symphony or recorded as maintenance-created issues. Completion and Blocked timestamps come from Linear. Unavailable historical times stay unknown. Maintenance findings and history appear below the board.

The visible browser normally refreshes local state every 30 seconds. The runner fetches Linear snapshots at `polling.dashboard_seconds` for unpaused repositories. During a global or repository pause, the dashboard displays the last successful in-memory snapshot when available. Resuming makes the repository eligible for a refresh on the next runner tick, subject to any active backoff. A failed snapshot retains the last successful data with a stale indicator.

Expand a ticket's session section to copy the provider-specific resume command. Run it on the indicated host. Copying does not run it or interrupt an agent. Check agent status before taking over: do not drive an active thread from two clients. Plain LAN HTTP may require copying selected text manually instead of using the clipboard button.

## Troubleshooting and recovery

The controller discovers the official Linear MCP tools on connection. It supports the hosted `ListIssues` and `RetrieveEntities` interface and the earlier `list_issues` and `get_issue` interface. For the hosted interface, use a team key or UUID and the project's UUID or full slug from its Linear URL. The controller resolves the project within the configured team. If a name matches multiple projects, use the UUID. Missing tools or ambiguous configuration prevent startup. Keep the existing OAuth store when the tool names change.

Run `npm start -- doctor --config symphony.yaml` after setup or connection changes. It checks Git/gh availability, repository paths, configured GitHub workflows, Codex ChatGPT login and Linear MCP availability, and controller Linear reads. It does not execute an agent task or prove GitHub write privileges; Git and gh must already have access to the configured remote.

| Symptom                            | What to check                                                                                                                                                     |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Linear authorization fails         | Authorize both clients using the [README commands](../README.md#3-authorize-linear), against the same workspace. A Desktop connection is not a runner credential. |
| Todo ticket is not picked up       | Check project/state mappings, dependencies, control labels, pause flags, capacity, and the polling interval.                                                      |
| Resolved Blocked ticket stays idle | Record the decision, remove `needs-human` when resolved, then return it to Todo or In Review as appropriate. Waiting alone does not resume it.                    |
| Ready PR is not merging            | Check `auto_merge`, pause flags, `no-auto-pickup`, merge timing, dependencies, current-head checks, target CI, and GitHub protections.                            |
| Merged ticket is not Done          | Check the Linear–GitHub integration and PR linkage. Symphony does not set Done.                                                                                   |
| A dependency remains waiting       | Check its Linear state and linked PR targets. Historical/superseded PR links can hold it; clarify obsolete links rather than guessing which PR counts.            |
| Cleanup keeps a worktree           | Check for active agents, dirty files, or local commits not contained in the merged PR. Resolve retained work before expecting cleanup.                            |

An execution or independent review failure that requires intervention moves the issue to Blocked with a recovery comment. An identified transient agent failure gets one retry after the relevant polling interval. Once resolved, put execution work back in Todo or review-only work in In Review. `status` shows saved jobs and `retry --issue TEAM-123` can also requeue a failed job.

The next eligible attempt resumes the recorded thread. If you want a fresh conversation or the saved thread is unavailable, apply `new-session` before requeuing. The runner removes the label after recording the new thread, and continues from the current worktree, branch and PR. Control labels, dependencies and review checks still determine eligibility.

A shared Codex or controller Linear auth failure suspends dispatch globally. Git or gh auth failures suspend the affected repository. The dashboard names the affected service. After signing in, use its Resume control or `resume --repo all` for global auth and `resume --repo <id>` for repository auth. Resume reloads the Codex or Linear connection as needed. If the runner process exited, start it with the same data directory and resume any remaining auth hold.

Pause interrupts managed turns and keeps sessions/worktrees for resumption; already-issued external operations may finish settling. Global pause overrides per-repository flags, and resuming globally preserves individually paused repositories. CLI controls apply on the next runner poll; dashboard controls apply immediately.

The maintenance control pauses scans across all repositories and saves any interrupted scan for resumption with the same session and commit range. The flag survives restart and is independent of global and repository pauses. Resuming scans makes them eligible at the next runner poll, subject to the usual configuration and capacity checks.

On shutdown, first `Ctrl+C` drains work and a second interrupts it. After a crash or app-server exit, restart the same `run` command with the same data directory to reconcile saved work. Execution checkpoints reuse their thread/worktree; interrupted reviews are scheduled again. Cleanup failures do not repeat implementation or merging. Only one runner can use a data directory at a time; stale process locks are reclaimed on restart.

## Private runtime data

Runtime data defaults to `~/.local/state/symphony-machine`, including execution/recovery records, `events.jsonl`, and the controller's `linear-auth/linear-oauth.json`. Codex keeps its own normal authentication and conversation storage. Pending Linear updates survive restart; a crash can repeat a comment whose successful delivery had not yet been recorded.

Worktrees default to `<repository>/.symphony/worktrees/<issue>`, with `worktree_root` available as an override. Recovery preserves saved workspaces. Cleanup removes only owned resources after verified merge and preserves dirty worktrees or unmerged local work.

Keep credentials, OAuth stores, local configuration, logs, databases, worktrees, and screenshots of private runtime state out of Git. Use the same OS user and Codex session home if you want clients to discover runner conversations. Client conversation discovery does not guarantee concurrent control of an active turn.

## Development

```bash
npm run check
npm test
npm run build
```

Tests use fake external services, temporary Git repositories, real SQLite, and loopback MCP/OAuth interactions. They do not create Linear tickets or push/merge GitHub PRs. Restricted environments must allow loopback sockets for the integration tests.

## Static runner nodes

An existing Mac installation can continue using the same command, YAML, data directory, checkout and sessions after a normal operator-initiated restart. The master provides an embedded runner. Omitting `master` and all stage assignments keeps every stage local. No worker listener starts in that configuration.

For a Linux master and an additional Mac node, put this in the master's private `symphony.yaml`. Use an address on the trusted LAN for the worker listener. The dashboard has its own bind setting.

```yaml
master:
  slug: linux
  host: 192.168.1.10
  port: 4311
  nodes:
    - { slug: mac, key: REPLACE_WITH_PRIVATE_RANDOM_KEY }
repositories:
  - id: tracker-android
    team: TEAM-ID
    project: ANDROID-PROJECT-ID
    github: OWNER/KhinSangFitTracker
    path: ~/projects/KhinSangFitTracker
    branch: main
    nodes: { lead: linux, review: linux, merge: linux }
  - id: tracker-ios
    team: TEAM-ID
    project: IOS-PROJECT-ID
    github: OWNER/KhinSangFitTracker
    path: ~/projects/KhinSangFitTracker
    branch: main
    nodes: { lead: mac, review: linux, merge: linux }
```

A missing stage assignment defaults to the embedded runner. Each project has a unique configuration ID and Linear team/project mapping. Each project keeps a checkout accessible to the master for GitHub checks and maintenance. A shared target uses one merge node, one required workflow policy and one merge order. Keep per-project concurrency and pause settings on the master. Scheduled maintenance runs on the master. A new shared-target CI repair ticket goes to the first eligible auto-merge project in configuration order when available.

On the Mac create a private `worker.yaml`. Use the matching project configuration ID and the checkout path on this machine:

```yaml
master_url: http://192.168.1.10:4311
slug: mac
key: REPLACE_WITH_PRIVATE_RANDOM_KEY
repositories:
  tracker-ios:
    path: ~/projects/KhinSangFitTracker
```

Install the agent assets, configure the node's own Codex, agent Linear MCP, git and gh credentials, and start `npm start -- worker --config worker.yaml` in the foreground or tmux. Keep both private configuration files outside version control. The opaque key authenticates that node on each request. Use this listener only on the trusted LAN or an encrypted private network. Plain HTTP carries the credential in transit. Changing slugs, keys or routing requires an operator-initiated restart.

The master owns Linear polling, dispatch, merge order, SQLite and dashboard controls. The worker initiates connections and keeps its checkout, agent sessions and pending turn results locally. If disconnected, it can finish its current turn and deliver the result after reconnection. Stage assignments are static. An offline node's work waits for it. Keep the worker data directory with the checkout and Codex sessions. The local journal identifies which commands this installation accepted. Replacing it allows new work under the same slug and key, but outstanding results from the old installation require its journal. Existing worktrees and sessions stay pinned to their original node. Drain outstanding merges before removing a project mapping. For a worker credential failure, restore that service login on the affected node and restart the worker if its Codex process exited.

The master and assigned nodes must run the same Symphony revision for optional delegation. Before upgrading, drain active turns and let the master record their results. Upgrade the master and nodes together before resuming pickup.

For the later master cutover, first let the old Mac master finish the Todo backlog and drain active turns and merge observations. Stop that master before enabling pickup on another host. Keep the stopped installation and its data directory available for rollback. Moving a live SQLite database or resuming a Mac-local Codex thread on Linux is outside this switch. Configure and authorize the Linux checkout and test its configuration with `doctor` before starting pickup.

## Manual and scheduled upgrades

Use a private inventory on the master and one dedicated tmux pane per installation. This is opt-in. No cron job is installed for you. The updater runs as the existing account, requires Node 24+, a current tmux with `respawn-pane -e`, noninteractive Git on every machine, and authenticated `gh` on the master. Configure SSH aliases and known hosts in advance. The master must be able to run `ssh -T -o BatchMode=yes ALIAS true` without interaction. Use the default tmux server for that account.

### One-time setup

First deploy a version with upgrade support to every host by the existing manual procedure. Drain the old master and workers before switching. In a fresh pane on each machine, run the following after selecting the account and PATH that should run Symphony. Use `worker` and the absolute worker YAML path on each worker. Keep secrets in private configuration. Recreated panes inherit the tmux environment, so do not rely on interactive shell setup.

```sh
cd /srv/symphony-machine
tmux set-option -p remain-on-exit on
export SYMPHONY_UPGRADE_DIR="$HOME/.local/state/symphony-upgrade"
exec node --import tsx src/cli.ts run --config "$HOME/.config/symphony/master.yaml"
```

Use `exec` in the pane's original shell so the Node PID owns the pane. Set a unique short absolute control directory per installation, owned by the runner account with mode 0700. The local Unix socket exposes status, graceful shutdown and release of the startup hold after node verification. The updater checks the running PID, pane, role, command, checkout, config path and worker slug. It will decline a different launch command or an unmanaged pane.

Save an inventory like this outside Git at `~/.config/symphony/upgrade.json` with mode 0600. Use real absolute paths, including the complete PATH for Node, Git, tmux and the selected CLIs. Specify all remote node slugs declared by the master, or an empty workers array for a local installation. The session name identifies the existing session on that machine. Each checkout must be on the configured target branch with a standard GitHub HTTPS or SSH origin and installed dependencies.

```json
{
  "repository": "joshua5201/symphony-machine",
  "branch": "main",
  "master": {
    "dir": "/srv/symphony-machine",
    "control": "/home/me/.local/state/symphony-upgrade",
    "session": "symphony",
    "config": "/home/me/.config/symphony/master.yaml",
    "path": "/home/me/.local/bin:/usr/local/bin:/usr/bin:/bin",
    "agents": ["codex"]
  },
  "workers": [{
    "slug": "mac",
    "ssh": "build-mac",
    "dir": "/Users/me/symphony-machine",
    "control": "/Users/me/.local/state/symphony-upgrade",
    "session": "worker",
    "config": "/Users/me/.config/symphony/worker.yaml",
    "path": "/Users/me/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
    "agents": ["codex", "agy"]
  }]
}
```

### Running an upgrade

```sh
inventory="$HOME/.config/symphony/upgrade.json"
npm run upgrade -- --config "$inventory"
npm run upgrade -- --config "$inventory" --agents
npm run upgrade -- --config "$inventory" --all
```

Choose one invocation. The first checks the target tip against a merged GitHub PR, fast-forwards clean checkouts to that exact commit and runs `npm ci` for changed package files. It skips when every installation is already running that revision. The second leaves Git revisions unchanged and requires matching running checkouts. The third combines both operations in one shutdown. Either CLI mode can restart even when versions are unchanged. Only select required tools resolved through the inventory PATH. Each selected executable must match the real path of the running process’s configured command, including absolute YAML paths. Before shutdown, the updater also checks the commands on disk that a restart would use. It checks the new processes against the verified installations before releasing dispatch. Resolve any path mismatch before retrying. Codex must match the global npm install. Antigravity must support `agy update`. Unsupported installations are reported and skipped. There is no privilege escalation or login automation.

For example, this optional crontab entry checks daily at 04:15 local time. Set PATH and authentication for the cron account, including access to the SSH agent if needed.

```cron
PATH=/home/me/.local/bin:/usr/local/bin:/usr/bin:/bin
15 4 * * * cd /srv/symphony-machine && node --import tsx src/upgrade.ts --config /home/me/.config/symphony/upgrade.json --all --cron
```

Scheduled runs skip when busy or unable to establish idle status. Manual runs stop admission and wait for active work. One SIGINT per process lets the master collect results before workers stop. The updater checks every revision before starting workers and then the master in their original panes. The restarted master holds dispatch until the coordinator confirms all configured workers have reconnected. This startup hold leaves existing pause flags intact.

Exit zero indicates success or an explicit skip, including lock contention. A failed CLI update returns nonzero even if the tool still starts and services recover. If a required CLI cannot start, drain evidence is missing, or a host fails during rollout, inspect the reported host and all panes. Do not send another interrupt. Restore tools and dependencies, verify the same merged revision everywhere and restart stopped installations with the original settings before resuming work. If a worker misses the reconnection window, the master stays up with dispatch held. Check the reported node, fix connectivity and verify the worker versions. Drain the held master with one Ctrl+C and start it again with the original one-time setup command. After a crash, check for live processes on all hosts before removing a stale `upgrade.lock` directory or `control.sock` in the private control directory. Never delete the SQLite store or worker journal to recover.
