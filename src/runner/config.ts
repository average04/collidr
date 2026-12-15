import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import { defaultDatabasePath } from "../db.js";
import { findGitRoot } from "../workspace.js";
import { validateCommand } from "./process.js";
import { findProviderLaunch, type ProviderLaunch } from "./discovery.js";
import { providers, nativeProviders, type NativeProvider, type RunnerConfig } from "./types.js";

export const modelSchema = z.string().trim().min(1).max(256).regex(/^[^\s\x00-\x1f-][^\s\x00-\x1f]*$/);
export const agentSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/),
  provider: z.enum(providers), command: z.string().min(1),
  args: z.array(z.string()), model: modelSchema.optional(),
  role: z.string().trim().min(1).max(80).optional(),
  models: z.array(modelSchema).optional(), reviewers: z.array(z.string()).optional(),
  sessionScope: z.enum(["agent", "thread", "task"]).optional(),
  endpoint: z.string().url().optional(), keyEnv: z.string().regex(/^[A-Z_][A-Z_0-9]*$/).optional(),
  dailyCostLimit: z.number().positive().optional(),
  dailyLimit: z.number().int().positive().optional(), fallbackModel: modelSchema.optional(),
  prices: z.record(z.string(), z.object({ input: z.number().nonnegative(), output: z.number().nonnegative() })).optional(),
  instructions: z.string().max(32000), allowedTools: z.array(z.string().min(1)).min(1),
  maxTurns: z.number().int().min(1).max(100),
}).strict();
export const configSchema = z.object({
  version: z.literal(1), workspace: z.string().min(1), database: z.string().min(1), cliPath: z.string().min(1),
  pollIntervalMs: z.number().int().min(100).max(60000),
  turnTimeoutMs: z.number().int().min(1000).max(3600000),
  parallelReviews: z.number().int().min(1).max(16).optional(),
  maxTurnsPerThread: z.number().int().min(1).max(100),
  agents: z.array(agentSchema).min(1).max(16),
}).strict();

/** Resolve symlinks even when a database file or its parent does not exist yet. */
export function canonicalPath(file: string): string {
  const absolute = resolve(file);
  let ancestor = absolute;
  while (!existsSync(ancestor)) {
    const parent = dirname(ancestor);
    if (parent === ancestor) throw new Error(`No existing parent for ${file}`);
    ancestor = parent;
  }
  const result = resolve(realpathSync.native(ancestor), relative(ancestor, absolute));
  return process.platform === "win32" ? result.toLowerCase() : result;
}

export function defaultConfigPath(workspace: string, home = homedir()): string {
  const root = canonicalPath(findGitRoot(resolve(workspace)) ?? workspace);
  return join(home, ".collidr", "runners", `${createHash("sha256").update(root).digest("hex").slice(0, 24)}.json`);
}

export function loadConfig(file: string, options: { launch?: boolean; digest?: string } = {}): RunnerConfig {
  const absolute = resolve(file);
  const contents = readFileSync(absolute);
  if (options.digest && createHash("sha256").update(contents).digest("hex") !== options.digest) {
    throw new Error("Config changed. Review and run service add again.");
  }
  const config = configSchema.parse(JSON.parse(contents.toString("utf8")));
  const pathFromConfig = (p: string) => resolve(dirname(absolute), p);
  const workspace = pathFromConfig(config.workspace);
  if (options.launch !== false && (!existsSync(workspace) || !statSync(workspace).isDirectory())) throw new Error(`Workspace is not a directory: ${workspace}`);
  config.workspace = canonicalPath(findGitRoot(workspace) ?? workspace);
  config.database = canonicalPath(pathFromConfig(config.database));
  config.cliPath = pathFromConfig(config.cliPath);
  if (options.launch !== false && (!existsSync(config.cliPath) || !statSync(config.cliPath).isFile())) throw new Error(`Build Collidr first; CLI missing: ${config.cliPath}`);
  if (new Set(config.agents.map(a => a.id)).size !== config.agents.length) throw new Error("Agent participant IDs must be unique");
  for (const agent of config.agents) {
    if (agent.reviewers?.some(id => id === agent.id || !config.agents.some(a => a.id === id))) throw new Error("Invalid reviewer for " + agent.id);
    if (agent.provider === "api" && (!agent.model || !agent.endpoint)) throw new Error("API agent requires endpoint and model");
    if (options.launch !== false) validateCommand(agent.command);
    if (!isAbsolute(agent.command) && /[\\/]/.test(agent.command)) agent.command = pathFromConfig(agent.command);
  }
  return config;
}

export function createConfig(workspace: string, cliPath: string, database = defaultDatabasePath(), launches?: Partial<Record<NativeProvider, ProviderLaunch>>): RunnerConfig {
  if (!existsSync(workspace) || !statSync(workspace).isDirectory()) throw new Error(`Workspace is not a directory: ${workspace}`);
  const config: RunnerConfig = {
    version: 1, workspace: canonicalPath(findGitRoot(workspace) ?? workspace), database: canonicalPath(database), cliPath: resolve(cliPath),
    pollIntervalMs: 1000, turnTimeoutMs: 300000, maxTurnsPerThread: 12,
    agents: nativeProviders.filter(p => !launches || launches[p]).map((provider, index) => ({
      id: `${provider}-managed`, provider,
      ...(launches?.[provider] ?? findProviderLaunch(provider) ?? { command: provider, args: [] }),
      role: index === 0 ? "implementer" : "reviewer",
      instructions: "",
      // CLI /path rules anchor at the primary working directory, which the
      // adapter sets to the canonical workspace. Keeping the path out of the
      // pattern also avoids interpreting Windows paths or glob metacharacters.
      // Read rules cover file searches; bare Glob/Grep would grant global reads.
      allowedTools: ["mcp__collidr__*", "Read(/**)"], maxTurns: 20,
    })),
  };
  return configSchema.parse(config);
}

export function writeConfig(file: string, config: RunnerConfig | RunnerConfig["agents"]): void {
  mkdirSync(dirname(resolve(file)), { recursive: true });
  writeFileSync(file, JSON.stringify(config, null, 2) + "\n", { flag: "wx", mode: 0o600 });
}

export function runnerLogPath(config: RunnerConfig): string {
  return join(dirname(config.database), "runner.log");
}
