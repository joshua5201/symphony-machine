# Symphony Machine

A personal, foreground workflow runner. The repository is public; the runtime and credentials are private.

- Keep the workflow in Chinese and explanatory documentation in English. The Linear interface contract defines statuses and issue handoffs; workflow modes, roles and procedures belong in the workflow, not a duplicate contract specification.
- Keep scheduling, SQLite and the dashboard in one foreground master with an embedded runner. Optional static nodes execute assigned project stages. Use TypeScript, Node 24+, SQLite, Codex app-server, Linear MCP, system git and gh.
- Never commit credentials, OAuth stores, local configuration, logs, databases, or worktrees. Never print tokens. Use existing Codex/gh login and supported MCP OAuth flows.
- Track all development automation and development environment work in the Dev Automation (`DEV`) Linear team. Use the [Symphony Machine project](https://linear.app/khinsang-fit/project/symphony-machine-59f5b645dc9a/overview) (`P-DEV-9`) for this repository's issues.
- Linear is the authority for requirements and human decisions. GitHub is the authority for PR/CI/merge facts. SQLite tracks execution and recovery, not a second requirements database.
- Poll external state with code; invoke agents only for meaningful work. Preserve user-configurable concurrency and foreground/tmux operation.
- Use execFile/spawn argument arrays, never interpolate issue content into shell commands.
- No bypass of branch protection. Merge only the reviewed head into the configured target. Cleanup only owned resources after verified merge, with no active agent or dirty worktree.
- Execution may not change requirements or silently grant human approval. Escalate through Linear. Automated maintenance must follow the configured policy.
- Keep implementations proportional to this single-user system. Keep the node protocol limited to master-assigned operations. No speculative distributed queues, public API, multi-tenant auth, or product UI beyond the dashboard and its pause/resume controls.
- Keep the dashboard in the foreground runner's Node process. Its only control route pauses/resumes runner work; it has no ticket-editing routes, login or application authentication. Bind to loopback by default; LAN bind settings and Tailscale Serve belong to private local configuration.
- Dashboard columns reflect Linear state, separately from agent status. Show completion/blocked timestamps only from Linear evidence; unknown historical times stay unknown. Keep ticket projections in memory and use SQLite execution references for history, not a second requirements store.
- Render ticket titles and findings as text, accept only HTTP(S) links, and keep resume commands shell-quoted and copy-only. Use project tabs, desktop Kanban and vertically stacked phone sections; preserve maintenance history and session disclosures during polling.
- For this repository, finish an authorized manual delivery by merging the reviewed PR head locally into the configured target after required checks and approvals, pushing normally, and verifying the remote merge. Then soft-restart the foreground master in its original session. Send one SIGINT, wait for active work to drain and the process to exit, restart with the same command and configuration, and verify recovery. Never force an interruption or restart for an edit alone.
- Run npm run check and npm test for behavioral changes. Tests should cover requirements and actual regression risks, not mirror implementation.
- Use GPT-6.2 Sol with xhigh reasoning for delegated development when subagents are useful (user-authorized for this repository).
