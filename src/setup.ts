import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, lstatSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { defaultDatabasePath, openDatabase } from "./db.js";
import { defaultConfigPath, agentSchema, configSchema, createConfig, writeConfig } from "./runner/config.js";
import { validateCommand } from "./runner/process.js";
import { findProviderLaunch, type DiscoveryOptions, type ProviderLaunch } from "./runner/discovery.js";
import { runnerMain } from "./runner/cli.js";
import { nativeProviders, type NativeProvider as Provider, type RunnerAgent } from "./runner/types.js";
export { defaultConfigPath };

const HELP = `collidr setup — configure managed AI agents and models

  collidr setup [--yes] [--workspace PATH] [--config FILE] [--database FILE] [--start]

--yes        Accept defaults without prompts (does not start the runner)
--workspace  Project directory (default current project)
--config     New config file (default ~/.collidr/runners/<workspace-hash>.json)
--database   Hub database (default COLLIDR_DB or ~/.collidr/hub.db)
--agent      Repeat provider:id:role:model (fields after provider optional)
--endpoint   API base URL for api agents, including /v1
--key-env    Name of API token environment variable
--command    Absolute executable for cli agents, repeat --arg for arguments
--save-defaults   Save team for future collidr init
--service    Enroll this workspace in the global service
--login      Enable Windows login startup for the service
--start      Explicitly start the background runner after setup
--help, -h   Show this help

Select installed providers or configure an API or custom executable.
Setup checks --version only; authentication is not checked.
Authenticate separately: claude auth login / codex login
`;
export interface SetupOptions {
  cwd?: string; home?: string; cliPath?: string; isTTY?: boolean;
  discovery?: DiscoveryOptions; output?: (text: string) => void;
}
/** Printed Windows commands target PowerShell; POSIX commands target sh/bash. */
export function quoteArgument(value: string, platform: NodeJS.Platform = process.platform): string {
  return `'${value.replace(/'/g, platform === "win32" ? "''" : `'"'"'`)}'`;
}
function commands(file: string, agent = "claude-managed"): string {
  const config = `--config ${quoteArgument(file)}`;
  return `collidr runner start ${config} --background\ncollidr runner status ${config}\ncollidr runner task ${config} --agent ${agent} --prompt ${quoteArgument("Describe your task")}\n`;
}
function refuseExisting(file: string): void {
  let present = false;
  try { lstatSync(file); present = true; } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (present) throw new Error(`Configuration already exists: ${file}. It has not been changed.\n${commands(file)}`);
}
function guidance(provider: Provider): string {
  return provider === "claude"
    ? "Install Claude Code (https://code.claude.com/docs/en/setup), then run claude auth login."
    : "Install Codex (npm install -g @openai/codex), then run codex login.";
}
function checkProvider(provider: Provider, options?: DiscoveryOptions): ProviderLaunch {
  const launch = findProviderLaunch(provider, options);
  if (!launch) throw new Error(`Missing ${provider} provider. ${guidance(provider)}`);
  const result = spawnSync(launch.command, [...launch.args, "--version"], {
    shell: false, windowsHide: true, timeout: 15000, encoding: "utf8", maxBuffer: 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error || result.status !== 0) throw new Error(`${provider} --version failed: ${result.error?.message ?? (result.stderr?.trim() || `exit code ${result.status}`)}. ${guidance(provider)}`);
  return launch;
}
function selfTest(): void {
  if (Number(process.versions.node.split(".")[0]) < 22) throw new Error("Setup requires Node.js 22 or newer.");
  const root = mkdtempSync(join(tmpdir(), "collidr-setup-check-"));
  try {
    const db = openDatabase(join(root, "self-test.db"));
    try { db.prepare("SELECT 1").get(); } finally { db.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
}
export async function setupMain(argv: string[], options: SetupOptions = {}): Promise<number> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    yes: { type: "boolean" }, workspace: { type: "string" }, config: { type: "string" }, database: { type: "string" },
    agent: { type: "string", multiple: true }, arg: { type: "string", multiple: true },
    endpoint: { type: "string" }, "key-env": { type: "string" }, command: { type: "string" },
    "save-defaults": { type: "boolean" }, inherit: { type: "boolean" },
    service: { type: "boolean" }, login: { type: "boolean" },
    start: { type: "boolean" }, help: { type: "boolean", short: "h" },
  } });
  const output = options.output ?? ((text: string) => { process.stdout.write(text); });
  if (positionals.length) throw new Error(`Unexpected setup arguments: ${positionals.join(" ")}`);
  for (const name of ["workspace", "config", "database"] as const) if (values[name] !== undefined && !values[name]!.trim()) throw new Error(`--${name} must not be empty`);
  if (values.help) { output(HELP); return 0; }
  if (!values.yes && !(options.isTTY ?? (process.stdin.isTTY && process.stdout.isTTY))) throw new Error("Non-interactive setup requires --yes. Use collidr setup --help.");
  let workspace = resolve(options.cwd ?? process.cwd(), values.workspace ?? ".");
  let configFile: string;
  let database = values.database ?? defaultDatabasePath();
  let start = Boolean(values.start);
  const template = join(options.home ?? homedir(), ".collidr", "team.json");
  const detected = nativeProviders.filter(p => findProviderLaunch(p, options.discovery));
  const specs = values.agent ?? [];
  const inherited = values.inherit && existsSync(template) ? agentSchema.array().min(1).parse(JSON.parse(readFileSync(template,"utf8"))) : [];
  if (values.login && process.platform !== "win32") throw new Error("--login requires Windows");
  if (!values.yes) {
    const input = createInterface({ input: process.stdin, output: process.stdout });
    try {
      if (!values.workspace) workspace = resolve((await input.question(`Workspace [${workspace}]: `)).trim() || workspace);
      const defaultFile = defaultConfigPath(workspace, options.home);
      configFile = resolve(values.config ?? ((await input.question(`Configuration [${defaultFile}]: `)).trim() || defaultFile));
      refuseExisting(configFile);
      if (!values.database) database = (await input.question(`Database [${database}]: `)).trim() || database;
      if (!specs.length && !inherited.length) {
        const names = (await input.question("Providers (claude, codex, cli, api, comma separated) [" + detected.join(",") + "]: ")).trim() || detected.join(",");
        for (const provider of names.split(",").map(s => s.trim()).filter(Boolean)) {
          const id = (await input.question(provider + " participant [" + provider + "-managed]: ")).trim();
          const role = (await input.question("Role [" + (specs.length ? "reviewer" : "implementer") + "]: ")).trim();
          if (provider === "api") {
            values.endpoint ??= (await input.question("API base URL: ")).trim();
            values["key-env"] ??= (await input.question("Key environment variable [none]: ")).trim() || undefined;
          }
          if (provider === "cli") values.command ??= (await input.question("Trusted executable path: ")).trim();
          if (provider === "api" || provider === "codex") {
            const discover = await input.question("Query this provider for its model list? [y/N]: ");
            if (/^(y|yes)$/i.test(discover.trim())) {
              try {
                const agent = createConfig(workspace,process.execPath).agents[1]!;
                const { listModels } = await import("./runner/providers.js");
                const ids = await listModels({...agent,provider,endpoint:values.endpoint,keyEnv:values["key-env"]},workspace);
                output("Models " + ids.join(", ") + "\n");
              } catch { output("Model discovery failed. Enter a model ID manually.\n"); }
            }
          }
          const model = (await input.question(provider === "api" ? "Model ID: " : "Model ID [provider default]: ")).trim();
          specs.push([provider,id,role,model].join(":"));
        }
      }
      const yes = async (label: string) => /^(y|yes)$/i.test((await input.question(label + " [y/N]: ")).trim());
      if (!existsSync(template)) values["save-defaults"] ??= await yes("Save team as defaults for new projects?");
      values.service ??= await yes("Manage with global service?");
      if (values.service && process.platform === "win32") values.login ??= await yes("Start service at login?");
      if (!values.start) {
        const answer = (await input.question("Start background runner now? [y/N]: ")).trim();
        if (answer && !/^(y|yes|n|no)$/i.test(answer)) throw new Error("Start choice must be yes or no.");
        start = /^(y|yes)$/i.test(answer);
      }
    } finally { input.close(); }
  } else configFile = resolve(values.config ?? defaultConfigPath(workspace, options.home));
  refuseExisting(configFile);
  if (!existsSync(workspace) || !statSync(workspace).isDirectory()) throw new Error(`Workspace is not a directory: ${workspace}`);
  const cliPath = resolve(options.cliPath ?? fileURLToPath(new URL("./cli.js", import.meta.url)));
  if (!existsSync(cliPath) || !statSync(cliPath).isFile()) throw new Error(`Installed Collidr CLI missing: ${cliPath}; build or reinstall Collidr.`);
  if ([cliPath, realpathSync.native(cliPath)].some(path => path.split(/[\\/]/).some(part => part.toLowerCase() === "_npx"))) {
    throw new Error("Cannot persist a Collidr CLI in an npm _npx cache. Install Collidr globally from a package or tarball, then rerun setup.");
  }
  selfTest();
  if (!specs.length && !inherited.length) specs.push(...detected);
  if (!specs.length && !inherited.length) throw new Error("No Claude or Codex provider found. " + guidance("claude") + " " + guidance("codex"));
  const config = createConfig(workspace, cliPath, resolve(database));
  if (values["save-defaults"]) refuseExisting(template);
  const agents: RunnerAgent[] = specs.length ? [] : inherited;
  const checked = new Map<Provider, ProviderLaunch>();
  for (const spec of specs) {
    const [provider, name, role, ...parts] = spec.split(":");
    const base = config.agents[agents.length ? 1 : 0]!;
    const model = parts.join(":") || inherited.find(a => a.id === (name || provider + "-managed") && a.provider === provider)?.model;
    const agent = agentSchema.parse({ ...base, provider, role: role || base.role, model, id: name || provider + "-managed",
      sessionScope: "thread" });
    if (agent.provider === "cli") {
      if (!values.command || !existsSync(values.command)) throw new Error("Provide --command with an installed executable");
      agent.command = resolve(values.command);
      validateCommand(agent.command);
      agent.args = values.arg ?? [];
    } else if (agent.provider === "api") {
      if (!model || !values.endpoint) throw new Error("Provide an API model and --endpoint");
      agent.endpoint = values.endpoint;
      agent.keyEnv = values["key-env"];
      agent.command = "api";
      agent.args = [];
      (await import("./runner/providers.js")).apiBase(agent);
    } else {
      if (!checked.has(agent.provider)) checked.set(agent.provider, checkProvider(agent.provider, options.discovery));
      Object.assign(agent, checked.get(agent.provider));
    }
    agents.push(agent);
  }
  config.agents = configSchema.shape.agents.parse(agents);
  if (new Set(agents.map(a => a.id)).size !== agents.length) throw new Error("Use unique participant IDs");
  if (values["save-defaults"]) writeConfig(template, config.agents);
  writeConfig(configFile, config);
  const next = values.service || values.login ? "collidr service start\ncollidr service status\n" : commands(configFile, agents[0]!.id);
  output(`Created ${configFile}\nNode and isolated SQLite checks passed. Selected native probes complete; authentication is not checked.\nAuthenticate separately: claude auth login / codex login\nDedicated participants: ${agents.map(a => a.id).join(", ")}. Native managed sessions receive Collidr MCP automatically.\nInteractive client settings are unchanged.\n${process.platform === "win32" ? "PowerShell commands:\n" : "Commands:\n"}${next}`);
  if (values.service || values.login) {
    const { enroll, login, serviceMain } = await import("./runner/service.js");
    enroll(configFile);
    if (values.login) login(true);
    return start ? serviceMain(["start"]) : 0;
  }
  if (start) return runnerMain(["start", "--config", configFile, "--background"]);
  return 0;
}
