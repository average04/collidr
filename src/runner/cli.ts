import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, closeSync, openSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { openDatabase } from "../db.js";
import { Store } from "../store.js";
import { adapters, listModels } from "./providers.js";
import type { Gate } from "./service.js";
import { defaultConfigPath, modelSchema, createConfig, loadConfig, runnerLogPath, writeConfig } from "./config.js";
import { terminateChild } from "./process.js";
import { RunnerScheduler } from "./scheduler.js";
import { RunnerState } from "./state.js";
import { processMatchesIdentity } from "./process-identity.js";
import type { RunnerConfig } from "./types.js";

const HELP = `collidr runner — automatic handoffs using dedicated background sessions

  runner init --workspace PATH --config FILE [--database FILE]
  runner start --config FILE [--background]
  runner task --config FILE --agent ID --prompt TEXT
  runner task --config FILE --agent ID --prompt-file FILE
  runner status --config FILE
  runner retry --config FILE --agent ID [--thread ID]
  runner stop --config FILE

  runner models list [--provider NAME]
  runner reset --agent ID
  runner usage | logs | doctor | dashboard

Omit --config to use the current project. Tasks accept --model ID and --after TASK_ID.
The runner pauses on permissions, failures, or lack of Collidr progress.
Status includes the reason; retry explicitly resumes the pending delivery.
Thread budget pauses are listed separately and do not stop other threads.
Retry with --thread grants one more configured invocation allowance for that thread.
Your interactive Claude and Codex chats remain separate.
`;

export const executableCli = () => fileURLToPath(new URL("../cli.js", import.meta.url));
const log = (message: string) => process.stdout.write(`${new Date().toISOString()} ${message}\n`);

export async function foreground(config: RunnerConfig, parent?: AbortSignal, gate?: Gate): Promise<void> {
  const state = new RunnerState(config.database);
  const owner = randomUUID();
  let store: Store | undefined;
  let acquired = false;
  let heartbeat: NodeJS.Timeout | undefined;
  let loopError: Error | undefined;
  const abort = new AbortController();
  const stop = () => abort.abort(new Error("Runner stopped"));
  if (parent) parent.addEventListener("abort", stop, { once: true });
  else { process.on("SIGINT", stop); process.on("SIGTERM", stop); }
  try {
    acquired = state.acquire(config.workspace, owner, process.pid);
    if (!acquired) throw new Error("A runner or an unfinished child still owns this workspace. Use runner status / stop.");
    store = new Store(openDatabase(config.database));
    const scheduler = new RunnerScheduler(config, store, state, adapters, { log });
    heartbeat = setInterval(() => {
      try {
        if (state.shouldStop(config.workspace, owner)) stop();
        else state.heartbeat(config.workspace, owner);
      } catch (error) {
        loopError = error instanceof Error ? error : new Error(String(error)); stop();
      }
    }, Math.min(1000, config.pollIntervalMs));
    log(`Runner ready for ${config.workspace}; agents: ${config.agents.map(a => a.id).join(", ")}`);
    if (!parent) process.send?.({ type: "runner-ready", pid: process.pid });
    while (!abort.signal.aborted) {
      if (gate) await gate.run(() => scheduler.tick(abort.signal));
      else await scheduler.tick(abort.signal);
      if (!abort.signal.aborted) await sleep(config.pollIntervalMs, undefined, { signal: abort.signal }).catch(error => {
        if (!abort.signal.aborted) throw error;
      });
    }
    if (loopError) throw loopError;
  } finally {
    clearInterval(heartbeat);
    process.removeListener("SIGINT", stop); process.removeListener("SIGTERM", stop);
    if (acquired) state.release(config.workspace, owner);
    store?.db.close(); state.close();
  }
}

export async function background(args: string[], cwd: string, logFile: string): Promise<void> {
  // IPC confirms the child has acquired its lease and initialized, not just spawned.
  const fd = openSync(logFile, "a", 0o600);
  const child = spawn(process.execPath, [executableCli(), ...args], {
    cwd, windowsHide: true, shell: false, detached: true, stdio: ["ignore", fd, fd, "ipc"],
  });
  closeSync(fd);
  let timer: NodeJS.Timeout | undefined;
  try {
    await new Promise<void>((resolveReady, reject) => {
      child.on("message", message => {
        if (message && typeof message === "object" && "type" in message && message.type === "runner-ready") resolveReady();
      });
      child.once("error", reject);
      child.once("exit", code => reject(new Error(`Runner exited before startup (code ${code}); see ${logFile}`)));
      timer = setTimeout(() => reject(new Error(`Runner startup timed out; see ${logFile}`)), 10000);
    });
    if (child.connected) child.disconnect();
    child.unref();
    process.stdout.write(`Runner started (PID ${child.pid}). Log: ${logFile}\n`);
  } catch (error) {
    await terminateChild(child);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function runnerMain(argv: string[]): Promise<number> {
  const [command, ...args] = argv;
  if (!command || ["help", "--help", "-h"].includes(command)) { process.stdout.write(HELP); return 0; }
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    config: { type: "string" }, workspace: { type: "string" }, database: { type: "string" },
    agent: { type: "string" }, thread: { type: "string" }, prompt: { type: "string" }, "prompt-file": { type: "string" },
    model: { type: "string" }, after: { type: "string" }, provider: { type: "string" },
    background: { type: "boolean" }, help: { type: "boolean", short: "h" },
  } });
  if (values.help) { process.stdout.write(HELP); return 0; }
  if (command === "task" && positionals.length === 1 && !values.prompt) values.prompt = positionals.shift();
  if (command === "models" && positionals[0] === "list") positionals.shift();
  if (positionals.length) throw new Error(`Unexpected arguments: ${positionals.join(" ")}`);
  const file = resolve(values.config ?? defaultConfigPath(values.workspace ?? process.cwd()));
  if (command === "init") {
    const config = createConfig(resolve(values.workspace ?? process.cwd()), executableCli(), values.database);
    writeConfig(file, config);
    process.stdout.write(`Created ${file}\nDedicated agents: ${config.agents.map(a => a.id).join(", ")}\n`);
    return 0;
  }
  const config = loadConfig(file, { launch: !["stop", "status", "retry"].includes(command) });
  // Creates the sidecar directory as well, before a background log is opened.
  const state = new RunnerState(config.database);
  try {
    if (command !== "start") config.agents = config.agents.map(a => state.effective(config.workspace, a));
    switch (command) {
      case "doctor": {
        const results = [];
        for (const agent of config.agents) {
          const report: Record<string, unknown> = { id: agent.id, model: agent.model ?? "provider default",
            provider: agent.provider, authentication: "unverified", protocol: "unverified" };
          if (agent.provider === "api") {
            try {
              const ids = await listModels({ ...agent, models: [], model: undefined });
              report.available = ids.includes(agent.model!);
              report.discovery = "connected";
            } catch (error) { report.error = String(error); }
          } else if (agent.provider === "cli") {
            report.installed = existsSync(agent.command);
          } else {
            const probe = (args: string[]) => spawnSync(agent.command,[...agent.args,...args],{
              windowsHide:true, timeout:10000, encoding:"utf8", stdio:["ignore","pipe","pipe"] });
            const version = probe(["--version"]);
            report.version = version.status === 0 ? version.stdout.trim() : "unavailable";
            if (agent.provider === "codex") {
              try {
                const ids = await listModels({...agent, model:undefined,models:[]},config.workspace);
                report.protocol = "model/list connected";
                if (agent.model) report.available = ids.includes(agent.model);
              } catch (error) { report.error=String(error); }
            }
            const auth = probe(agent.provider === "claude" ? ["auth","status"] : ["login","status"]);
            if (auth.status === 0) report.authentication = "status command succeeded";
            else report.authentication = "check login";
          }
          results.push(report);
        }
        const hub = openDatabase(config.database);
        try {
          const { probeMcp } = await import("./diagnostics.js");
          const mcp = await probeMcp(config);
          console.log(JSON.stringify({workspace:config.workspace, mcp, sqlite:hub.pragma("quick_check",{ simple:true }),
            lease:state.status(config.workspace).lease, providers:results}, null,2));
        } finally { hub.close(); }
        return 0;
      }
      case "dashboard": {
        const { dashboard } = await import("./dashboard.js");
        await dashboard(file);
        return 0;
      }
      case "set-model": {
        const agent = config.agents.find(a => a.id === values.agent);
        if (!agent || !values.model) throw new Error("Specify --agent ID --model MODEL");
        state.configure(config.workspace, agent, { model: values.model === "inherit" ? undefined : modelSchema.parse(values.model) });
        return 0;
      }
      case "start":
        state.close();
        if (values.background && await (await import("./service.js")).managedStart(file)) return 0;
        if (values.background) await background(["runner", "start", "--config", file], config.workspace, runnerLogPath(config)); else await foreground(config);
        return 0;
      case "models":
        for (const agent of config.agents.filter(a => !values.provider || values.provider === a.provider)) {
          console.log(agent.id, agent.provider, "selected:", agent.model ?? "provider default", "available:", await listModels(agent,config.workspace));
        }
        return 0;
      case "reset":
        if (!values.agent) throw new Error("--agent required");
        state.reset(config.workspace, values.agent);
        return 0;
      case "usage": console.log(JSON.stringify(state.usage(config.workspace), null, 2)); return 0;
      case "logs": {
        const path = runnerLogPath(config);
        console.log(existsSync(path) ? readFileSync(path,"utf8").split("\n").slice(-101).join("\n") : "No standalone log. For the global service see ~/.collidr/service.log");
        return 0;
      }
      case "status":
        process.stdout.write(JSON.stringify({ ...state.status(config.workspace), scheduled:state.scheduled(config.workspace), configured: config.agents.map(a => ({id:a.id,role:a.role,provider:a.provider,model:a.model,limitReason:state.limitReason(config.workspace,a)})) }, null, 2) + "\n");
        return 0;
      case "task": {
        const agent = values.agent ? config.agents.find(a => a.id === values.agent) : config.agents.find(a => a.role === "implementer") ?? config.agents[0];
        if (!agent) throw new Error(`--agent must name one of: ${config.agents.map(a => a.id).join(", ")}`);
        if (Boolean(values.prompt) === Boolean(values["prompt-file"])) throw new Error("Supply exactly one of --prompt TEXT or --prompt-file FILE");
        const prompt = values.prompt ?? readFileSync(resolve(values["prompt-file"]!), "utf8");
        if (!prompt.trim() || Buffer.byteLength(prompt, "utf8") > 65536) throw new Error("Task prompt must contain 1–65536 bytes");
        const id = state.enqueue(config.workspace, agent.id, prompt, modelSchema.optional().parse(values.model), values.after);
        process.stdout.write(`Queued task ${id} for ${agent.id}\n`);
        return 0;
      }
      case "retry":
        if (!config.agents.some(a => a.id === values.agent)) throw new Error("--agent must name a configured participant");
        state.retry(config.workspace, values.agent!, values.thread, values.thread ? config.maxTurnsPerThread : undefined);
        process.stdout.write(values.thread
          ? `Retry enabled for ${values.agent} on thread ${values.thread}; granted ${config.maxTurnsPerThread} additional invocations.\n`
          : `Retry enabled for ${values.agent}; parked thread budgets require --thread ID.\n`);
        return 0;
      case "stop": {
        state.requestStop(config.workspace);
        const deadline = Date.now() + 30000;
        while (state.status(config.workspace).lease && Date.now() < deadline) await sleep(100);
        if (state.status(config.workspace).lease) throw new Error("Stop requested, but the runner has not released its lease. Inspect status and log before restarting.");
        if (state.status(config.workspace).agents.some(agent => agent.active?.childPid && processMatchesIdentity(agent.active.childPid, agent.active.childIdentity))) {
          throw new Error("Supervisor stopped, but an owned child is still exiting. Inspect status before restarting.");
        }
        process.stdout.write("Runner stopped.\n");
        return 0;
      }
      default: throw new Error(`Unknown runner command: ${command}\n${HELP}`);
    }
  } finally { if (command !== "start") state.close(); }
}
