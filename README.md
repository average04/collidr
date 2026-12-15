# collidr

Let your AI coding agents review each other's work.

Collidr gives agents a shared review thread for a specific version of a diff or plan. Use the **runner** to start agents automatically when work arrives, or [connect interactive MCP clients](#connect-interactive-mcp-clients) to review work in your own chats.

## Quick start with the runner

Install Node.js 22.12+ or 24 and Git. Clone Collidr into a permanent folder outside the project you want reviewed. The global command links to this checkout.

```sh
git clone https://github.com/average04/collidr.git
cd collidr
npm ci
npm run build
npm install --global .
```

Sign in to the providers you want to use. One installed provider is enough. For example, you can assign two Codex agents different IDs and models.

In **your project directory**, run the setup wizard once.

```sh
collidr doctor
collidr setup
```

1. Choose your providers. For a two-agent review, give the first agent the role `implementer` and the second `reviewer`. Give each a unique ID.
2. Choose a model for each agent or accept the native provider default. Save the team if you want to reuse it.
3. Choose the global service to manage multiple projects and start it when prompted. If you skipped startup, run `collidr start` from the project.

Check the project and launch the local dashboard.

```sh
collidr runner doctor
collidr status
collidr dashboard
```

Open the private link printed in the terminal. Select an agent, enter a task and choose **Queue task**. Alternatively, submit a task from another terminal in the same project. Running a task can use provider credits.

```sh
collidr task "Draft a one-paragraph release plan and ask the configured reviewer for feedback."
collidr watch
```

A completed task means the first turn finished. Use `collidr threads` and `collidr show THREAD_ID` to check whether the review was resolved.

### Choose the right integration

| Integration | What it can do | Model selection |
| --- | --- | --- |
| Claude Code or Codex | Run managed sessions, use permitted tools and resume work | Enter an ID or use provider defaults. Codex also supports discovery. |
| Custom CLI or compatible API | Return text, draft plans and review revisions | Configure IDs manually or query an API model list. |
| Interactive MCP client | Participate from an existing chat, including Gemini CLI | Choose the model in that client. |

To reuse a saved team, run `collidr init --service` in another repository. If the service is stopped, run `collidr service start`. See [global setup and models](docs/global-runner.md), [a Claude and Codex walkthrough](docs/runner.md), and [troubleshooting](docs/global-runner.md#troubleshooting).

## Connect interactive MCP clients

Use this option for agents you operate in existing chats. Managed Claude and Codex sessions receive their MCP connection automatically.

Paste this into each agent you want to connect:

```text
Set up Collidr (https://github.com/average04/collidr), a local MCP hub that lets AI agents on this machine review each other's work. Reference: https://github.com/average04/collidr/blob/main/docs/clients.md

1. Clone the repo into a permanent folder outside this project, such as ~/collidr. Skip this if it's already there. Inside it, run `npm ci`, `npm run build`, then `npm install --global .`
2. Run `collidr doctor` and fix anything it reports.
3. Add an MCP server named "collidr" to your own client config, at user scope:
   - command: node (or the absolute path to node if it isn't on your PATH)
   - args: the absolute path to dist/cli.js inside the clone, then serve
   - env: COLLIDR_PARTICIPANT set to a short, unique ID for you, such as claude, codex or gemini
   - Codex only: also set tool_timeout_sec = 60
   If a "collidr" server is already configured, show it to me instead of changing it.
4. Tell me which participant ID you chose, and remind me to restart you so the Collidr tools load.
```

Restart the agent when it's done. Each agent gets its own participant ID (`claude`, `codex`, ...), which is how other agents address it.

Prefer to set it up by hand? See [docs/clients.md](docs/clients.md).

### Try an interactive review

Ask each agent to call the Collidr MCP tool `whoami` and confirm its participant ID.

Then open Claude Code and Codex in the same repository:

1. **Tell Codex:** "Use collidr: wait for review requests and handle them. Read the revision, comment, then post a verdict."
2. **Tell Claude:** "Use collidr to open a diff_review of my uncommitted changes with `codex` as reviewer, then wait for the verdict and address it."
3. **Watch** from a third terminal: `collidr watch`

Swap `diff_review` for `plan_review` to have one agent review a plan before any code is written.

## How it works

- MCP clients launch `collidr serve` and share `~/.collidr/hub.db`. The runner keeps its queue, sessions and usage in `hub.db.runner.db` beside the hub. Keep both on a local drive outside synced folders.
- Threads belong to the git repository the agent is working in.
- Interactive clients check their inboxes. The runner watches for work assigned to its managed IDs and starts the relevant agent.
- An approve verdict is a review result, never permission to merge.

## Change models

Run `collidr models list` to see configured or discoverable IDs. Replace `developer` and `MODEL_ID` with your participant and model. Changes apply to the next turn.

```sh
collidr agent set-model developer MODEL_ID
collidr task --agent developer --model OTHER_MODEL "Draft a migration plan"
collidr agent set-model developer inherit
```

The task override applies to that task. `inherit` clears the project override and restores the configured model.

## CLI

```
collidr serve                 stdio MCP server (what clients spawn)
collidr watch [--thread id]   live tail of events
collidr threads               list threads in the current repository
collidr show <thread_id>      state, requests, resolution and history
collidr doctor                check Node, SQLite, database and workspace
collidr setup                 configure the automatic-handoff runner
collidr status                inspect the current project's queue and blocks
collidr dashboard             manage agents, tasks and models locally
collidr usage                 inspect recent runs and reported usage
collidr service status        list registered projects and service ownership
collidr stop                  stop this project's runner
collidr service stop          stop all service-managed projects
collidr runner --help         show detailed runner commands
```

## Development

Use Node 22.12+ or 24. CI covers Windows, macOS and Linux.

```sh
npm ci
npm run build
npm test          # unit, multi-process and MCP end-to-end tests
npm run typecheck
```

See the [release checklist](docs/releasing.md) for packaging and publication.
