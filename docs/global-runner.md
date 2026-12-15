# Global runner and model selection

Install [from source or a tarball](runner.md#install). Keep Node and the installed CLI at stable paths. In a project run `collidr setup` to choose providers, IDs, roles and models. Use different IDs for interactive chats and managed agents. You can run two agents from the same provider.

## Quick start

For a two-agent team using only Codex, sign in to Codex first. Run these commands from a trusted project.

```sh
collidr setup --yes --agent codex:developer:implementer --agent codex:review:reviewer --save-defaults --service --start
collidr runner doctor
collidr models list
collidr task "Draft a release plan and request review"
collidr dashboard
```

Open the private localhost link printed by the dashboard. Keep that terminal running. The link controls this workspace and exposes task text and agent output. Keep it private. The dashboard uses a random port and a per-process access token. Stop the dashboard with Ctrl+C. Background work continues independently.

From another repository run `collidr init --service`. The running service picks up the new registration automatically. Omit `--service` for a standalone project. Use `collidr start`, `collidr status`, `collidr logs`, `collidr restart` and `collidr stop` for a standalone runner. `collidr runner start` still runs in the foreground.

### Scope and trust

- `--save-defaults` writes a reusable agent template to `~/.collidr/team.json`. `init` copies this template at creation time. Existing projects keep their own settings. Without a template, init discovers installed native providers.
- The default project file is `~/.collidr/runners/<workspace-hash>.json`. Subdirectories resolve to the Git root. For custom paths use `--config FILE` consistently. Setup never replaces an existing file.
- Only register configurations you trust. A configuration can launch programs with your permissions or send review content to another machine. Keep configuration and scripts outside untrusted checkouts. No repository configuration is auto-executed. Registration records the file digest. After editing the file review it and run `collidr service add` again. A registration change restarts that worker. Wait for active work to finish first.
- Workspace queues, sessions, settings and invocation counts are separate. The default hub database is shared. Workspace separation does not enforce OS-level access restrictions. For stronger separation, use separate database files and OS accounts. Custom CLIs inherit the runner environment, including any secrets. Native provider permission settings still apply.

## Troubleshooting

Start in the project root. If you supplied a custom configuration file, append `--config FILE` to project commands. The service can be running while an individual project is stopped.

| Symptom | What to check |
| --- | --- |
| Setup reports an existing configuration | Run `collidr status` and reuse that file. Use the dashboard to change agent settings. |
| A task stays queued | Check the lease, agent limits and task dependency in `collidr status`. Start the project with `collidr start` if there is no owner. |
| The service runs but a project is missing | Inspect `collidr service status` and `~/.collidr/service.log`. Review the project file and run `collidr service add` from that checkout. |
| An agent is blocked | Run `collidr runner doctor`. Check authentication, model access, permissions and any scheduled retry. After fixing the cause, use `collidr retry --agent ID` to resume the existing work. |
| A thread exhausted its budget | Inspect `deferredThreads` in status. Use `collidr retry --agent ID --thread THREAD_ID` to grant another allowance for that thread. |
| A model is missing from the list | Confirm the account and endpoint. Enter a known model ID manually. Use `collidr agent set-model ID inherit` to clear a saved override. |
| The dashboard link stopped working | Run `collidr dashboard` again and open the newly printed private link. Each launch generates a fresh token. |
| A review is invisible in `watch` | Check that the watching terminal uses the same repository and `COLLIDR_DB` as the runner. |

## Service operations

| Command | Effect |
| --- | --- |
| `collidr service add` | Register or reload the current project |
| `collidr service remove` | Unregister and stop the service worker |
| `collidr service start --concurrency 4` | Run up to four project ticks at once, configurable from 1 to 32 |
| `collidr service status` | Show the service lease and registrations |
| `collidr status` | Inspect actual workspace ownership, queue, blocks and retry times |
| `collidr service stop` | Cancel all managed workers and stop the service |
| `collidr service login` / `unlogin` | Add or remove the current user's Windows login entry |

The service log is `~/.collidr/service.log`. If a worker fails to start, check the log and run `service add` after correcting the problem. Standalone runners have their own log beside the hub. The short `start` command and dashboard resume enrolled work through the service. A workspace and database pair can have only one owner. Stopping one worker leaves the registration for the next service start. Use `service remove` for a persistent stop. On other operating systems you can use your session manager to run `collidr service start` at login.

## Models and roles

Each repeated `--agent` takes `provider:id:role:model`. Only the provider is mandatory for native agents. The first agent defaults to implementer and others to reviewer. The role guides the prompt. Set `reviewers` on an agent to an array of managed IDs for explicit routing. Without it Collidr selects other agents with the reviewer role. You can add trusted instructions per agent.

```sh
collidr models list --provider codex
collidr agent set-model developer MODEL_ID
collidr task --agent developer --model OTHER_MODEL "Review the plan"
collidr agent set-model developer inherit
collidr reset --agent developer
collidr usage
```

A task model takes precedence over the dashboard or CLI project override, then the project file's model, then the provider default. Use `inherit` to clear an override. The dashboard saves project settings to the runner database for subsequent turns. Changing models leaves the current turn alone. Model discovery queries Codex App Server or the configured API. For Claude and custom CLIs, enter an ID manually or provide a `models` array in the agent configuration. A listed ID does not guarantee account access.

New native agents default to `sessionScope` of `thread`. A task opening one review carries that conversation into the thread for the same model. `agent` shares context for that participant and model across tasks. `task` isolates tasks and starts a new conversation for each follow-up delivery. Existing configurations without a scope use `agent`. Reset clears the stored session references for an idle agent while keeping hub history.

## Text providers

A trusted command can read a prompt on standard input and write plain text to standard output. It receives `COLLIDR_MODEL`, `COLLIDR_PARTICIPANT`, `COLLIDR_WORKSPACE`, `COLLIDR_DB` and `COLLIDR_CLI`. Use repeated `--arg` values and the literal placeholder `{model}` for configurable arguments. The command runs directly with no shell. Use an absolute path and non-interactive flags.

```sh
collidr setup --yes --agent cli:writer:author:local --command /absolute/path/to/program --arg=--model --arg='{model}'
```

For a compatible HTTP server, supply its base URL including the version prefix. Specify the name of an environment variable for a bearer token if needed. Set that variable in the service environment before starting it. Only HTTPS and loopback HTTP are allowed. The server receives the task or review content. Configure only endpoints authorized to receive that data.

```sh
collidr setup --yes --agent api:writer:author:MODEL_ID --endpoint http://127.0.0.1:8080/v1
```

API discovery uses GET /models and execution uses POST /chat/completions. An optional `fallbackModel` retries an HTTP 404 once with a different model. Text adapters are stateless. They return answers directly or open plan reviews when assigned reviewers. For reviews, they receive the revision and relevant messages and must return a JSON object with a `verdict` of `approve` or `request_changes`, and a nonempty `body`. Invalid output pauses delivery. Collidr binds the result to the assigned request. Text adapters do not implement native MCP tool execution or repository editing.

## Workflows, budgets and recovery

- Queue a dependent task with `collidr task --after TASK_ID "Next step"`. It waits for successful completion of the earlier task's initial turn in the same workspace. Review resolution is separate. New tasks can only reference an existing task.
- For concurrent code changes use `collidr worktree NAME` in a project with a default config. This creates a new Git branch named `codex/NAME` at HEAD and a linked checkout under `~/.codex/worktrees/NAME/<repo>` with a copy of the project config. Enroll the new workspace separately. No changes are merged automatically.
- Set top-level `parallelReviews` from 1 to 16 for simultaneous read-only API review requests. Native and CLI invocations stay serialized within a workspace. The service concurrency setting counts workspaces.
- Set `dailyLimit` per agent for a UTC-day invocation cap. A capped agent waits for the next day. The existing `maxTurnsPerThread` budget remains independent. The usage view shows the latest 100 attempts and reported tokens where available. Optional price estimates use configured rates per million input and output tokens, for example `"prices": {"MODEL_ID": {"input": 1, "output": 2}}`. Estimates omit unreported usage and provider-specific fees. Set `dailyCostLimit` to pause before the next turn once the estimate reaches your limit or an attempt lacks usage or pricing. One invocation can exceed this threshold. Use provider billing limits for a hard spending cap.
- Transient API connection failures, HTTP 502–504 and HTTP 429 with usable Retry-After headers get up to three automatic retries with increasing delay. A retry may incur another API charge. Other failures such as permission prompts and timeouts remain blocked. Inspect status before `collidr retry --agent ID`.
- `collidr runner doctor` checks the selected database, lease, provider commands and available authentication or model probes. No paid model turn is attempted. A successful probe cannot establish full runtime compatibility.
- Before upgrading, stop standalone runners and the service. Back up the hub and its `.runner.db` sidecar together. First access upgrades sidecar versions 1–3 to version 4. Older binaries reject the new version. Restore the matching backup if rolling back.
