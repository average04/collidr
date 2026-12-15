import { execFileSync } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { loadConfig } from "./config.js";
import { RunnerState } from "./state.js";
import { background, executableCli, foreground } from "./cli.js";
import { defaultConfigPath } from "./config.js";

const home = join(homedir(), ".collidr");
const registry = join(home, "enabled");
const service = "global-service";
const hash = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

export function enroll(file: string, remove = false) {
  const digest = hash(file);
  const config = loadConfig(file, { launch: !remove, digest });
  const link = join(registry, createHash("sha256").update(config.workspace).digest("hex") + ".json");
  mkdirSync(registry, { recursive: true, mode: 0o700 });
  if (remove) {
    unlinkSync(link);
    return;
  }
  const temp = link + randomUUID();
  writeFileSync(temp, JSON.stringify({ file: resolve(file), digest, registration: randomUUID() }), {
    flag: "wx",
    mode: 0o600,
  });
  renameSync(temp, link);
}

function entries() {
  return existsSync(registry)
    ? readdirSync(registry)
        .filter((f) => f.endsWith(".json"))
        .map(
          (f) =>
            JSON.parse(readFileSync(join(registry, f), "utf8")) as { file: string; digest: string; registration: string },
        )
    : [];
}

// A FIFO gate covers invocations only. Idle projects never hold a slot while sleeping.
export class Gate {
  private waiting: (() => void)[] = [];
  constructor(private slots: number) {}
  async run(action: () => Promise<unknown>) {
    if (this.slots > 0) this.slots--;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    try {
      await action();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.slots++;
    }
  }
}

async function supervise(state: RunnerState, limit: number) {
  const owner = randomUUID();
  if (!state.acquire(service, owner)) throw new Error("Global service already running");
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  const workers = new Map<string, { registration: string; abort: AbortController; done: Promise<void> }>();
  const gate = new Gate(limit);
  try {
    process.send?.({ type: "runner-ready" });
    while (!controller.signal.aborted && !state.shouldStop(service, owner)) {
      state.heartbeat(service, owner);
      const enabled = entries();
      for (const [file, worker] of workers) {
        if (!enabled.some((e) => e.file === file && e.registration === worker.registration)) {
          worker.abort.abort();
          await worker.done;
          workers.delete(file);
        }
      }
      for (const { file, digest, registration } of enabled) {
        if (workers.has(file)) continue;
        const abort = new AbortController();
        const done = (async () => {
          const config = loadConfig(file, { digest });
          await foreground(config, abort.signal, gate);
        })().catch((error) => console.error(file, error.message));
        workers.set(file, { registration, abort, done });
      }
      await sleep(750);
    }
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    for (const worker of workers.values()) worker.abort.abort();
    await Promise.all([...workers.values()].map((worker) => worker.done));
    state.release(service, owner);
  }
}

export async function managedStart(file: string) {
  const project = entries().find((e) => e.file === resolve(file));
  if (!project) return false;
  if (project.digest !== hash(file)) throw new Error("Review the changed configuration and run service add again");
  const config = loadConfig(file, { digest: project.digest });
  const worker = new RunnerState(config.database);
  try {
    const lease = worker.status(config.workspace).lease;
    if (lease && Date.now() - lease.heartbeatAt < 4000) throw new Error("Workspace already running");
    enroll(file);
    await serviceMain(["start"]);
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const ready = worker.status(config.workspace).lease;
      if (ready && !ready.stopRequested && Date.now() - ready.heartbeatAt < 4000) return true;
      await sleep(150);
    }
    throw new Error("Workspace did not start. Check ~/.collidr/service.log");
  } finally {
    worker.close();
  }
}

export function login(enable: boolean) {
  if (process.platform !== "win32")
    throw new Error(
      "Login registration supports Windows. Use your session manager with collidr service start on other platforms.",
    );
  const key = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
  const args = enable
    ? [
        "add",
        key,
        "/v",
        "CollidrRunner",
        "/t",
        "REG_SZ",
        "/d",
        '"' + process.execPath + '" "' + executableCli() + '" service start',
        "/f",
      ]
    : ["delete", key, "/v", "CollidrRunner", "/f"];
  execFileSync(join(process.env.SystemRoot!, "System32", "reg.exe"), args, { windowsHide: true });
}

export async function serviceMain(argv: string[]) {
  const [command, ...args] = argv;
  const { values } = parseArgs({ args, options: { config: { type: "string" }, concurrency: { type: "string" } } });
  const file = resolve(values.config ?? defaultConfigPath(process.cwd()));
  const limit = Number(values.concurrency ?? 4);
  if (!Number.isInteger(limit) || limit < 1 || limit > 32) throw new Error("Concurrency must be 1-32");
  const state = new RunnerState(join(home, "service"));
  try {
    switch (command) {
      case "add":
      case "remove":
        enroll(file, command === "remove");
        break;
      case "login":
      case "unlogin":
        login(command === "login");
        break;
      case "status":
        console.log(JSON.stringify({ lease: state.status(service).lease, projects: entries() }, null, 2));
        break;
      case "start": {
        const lease = state.status(service).lease;
        if (lease && !lease.stopRequested && Date.now() - lease.heartbeatAt < 4000) {
          console.log("Global service already running (PID " + lease.pid + ").");
          break;
        }
        await background(["service", "run", "--concurrency", String(limit)], home, join(home, "service.log"));
        break;
      }
      case "run":
        await supervise(state, limit);
        break;
      case "stop": {
        state.requestStop(service);
        const deadline = Date.now() + 35000;
        while (state.status(service).lease && Date.now() < deadline) await sleep(150);
        if (state.status(service).lease) throw new Error("Service lease remains. Inspect service.log");
        break;
      }
      default:
        throw new Error("service add|remove [--config FILE], start [--concurrency N], status, stop, login, unlogin");
    }
    return 0;
  } finally {
    state.close();
  }
}
