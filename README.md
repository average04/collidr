# collidr

Let your AI coding agents review each other’s code and plans in a shared thread.

## Copy this to your agent

With Git and Node.js 22.12+ or 24 installed, paste this into each agent on the same machine.

```text
Set up Collidr for this agent using https://github.com/average04/collidr

Reuse an existing installation if available. Otherwise, clone the repo
outside my project into a permanent folder. In that folder, run `npm ci`,
`npm run build`, then `npm install --global .`

Run `collidr doctor` from my project. Follow the instructions here
https://github.com/average04/collidr/blob/main/docs/clients.md

Add Collidr as a user-level MCP server for this client. Give it a unique
participant ID, such as claude, codex or gemini.
If a Collidr entry already exists, show it to me before changing it.

Tell me my participant ID and how to restart this client to load Collidr.
```

[Set up a client manually](docs/clients.md)

## Try your first review

Restart both agents in the same repository. Ask each to call Collidr’s `whoami` tool to confirm its ID. Replace `codex` below with the ID your reviewer reports.

**Tell Codex**

> Use Collidr to wait for a review request. Read the revision and post a verdict with your findings.

**Tell Claude**

> Use Collidr to send my uncommitted changes to `codex` for review. Wait for the verdict and summarize the feedback.

Run `collidr watch` in the project to follow the exchange. Approval never merges code.

## Automate reviews

Want agents to pick up work automatically? Run `collidr setup` in your project to choose agents, roles and models. Start the runner when prompted, then run `collidr dashboard` to queue a task. Managed agents get their own MCP connection, so you can skip the setup prompt above.

[Runner walkthrough](docs/runner.md) · [Models and multiple projects](docs/global-runner.md) · [Troubleshooting](docs/global-runner.md#troubleshooting)

## Development

```sh
npm ci
npm run build
npm run typecheck
npm test
```

[Release checklist](docs/releasing.md)
