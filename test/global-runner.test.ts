import { afterEach, beforeEach, expect, it } from "vitest";
import { createServer } from "node:http";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { join, dirname } from "node:path";
import { mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { createConfig, writeConfig, loadConfig } from "../src/runner/config.js";
import { setupMain, defaultConfigPath } from "../src/setup.js";
import { RunnerState } from "../src/runner/state.js";
import { RunnerScheduler } from "../src/runner/scheduler.js";
import { adapters, apiBase, listModels } from "../src/runner/providers.js";
import { dashboard } from "../src/runner/dashboard.js";
import { Store } from "../src/store.js";
import { openDatabase } from "../src/db.js";
import type { RunnerConfig } from "../src/runner/types.js";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
let root: string, file: string, config: RunnerConfig;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "collidr-service-"));
  file = join(root, "config.json");
  config = createConfig(root, cli, join(root, "hub.db"));
  config.agents = [
    { ...config.agents[0]!, id: "writer", provider: "api", model: "first", endpoint: "http://127.0.0.1:1/v1" },
  ];
});
afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

it("reuses saved defaults and resolves each workspace independently", async () => {
  const options = { home: root, cwd: root, cliPath: cli, output: () => {} };
  await setupMain(
    ["--yes", "--agent", "api:planner:author:local:latest", "--endpoint", "http://localhost:8080/v1", "--save-defaults"],
    options,
  );
  const next = join(root, "next");
  mkdirSync(next);
  await setupMain(["--yes", "--inherit", "--workspace", next], options);
  const loaded = loadConfig(defaultConfigPath(next, root));
  expect(loaded.agents).toHaveLength(1);
  expect(loaded.agents[0]).toMatchObject({ model: "local:latest", id: "planner", role: "author" });
  expect(loaded.workspace).not.toBe(loadConfig(defaultConfigPath(root, root)).workspace);
});

it("discovers Codex models without starting a thread", async () => {
  const path = join(root, "models.cjs");
  writeFileSync(
    path,
    `require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
    const r=JSON.parse(line);
    if(r.method==="initialized")return;
    if(!["initialize","model/list"].includes(r.method))process.exit(1);
    console.log(JSON.stringify({id:r.id,result:{data:[{id:"test-codex"}]}}));
  })`,
  );
  const ids = await listModels(
    { ...config.agents[0]!, model: undefined, provider: "codex", command: process.execPath, args: [path] },
    root,
  );
  expect(ids).toEqual(["test-codex"]);
});

it("separates native sessions by model and clears all scopes on reset", async () => {
  const state = new RunnerState(config.database);
  const store = new Store(openDatabase(config.database));
  const a = config.agents[0]!;
  a.provider = "claude";
  a.sessionScope = "agent";
  const sessions: (string | null)[] = [];
  try {
    const scheduler = new RunnerScheduler(config, store, state, {
      claude: {
        async run(ctx) {
          sessions.push(ctx.sessionId);
          ctx.onSession("session-" + ctx.agent.model);
          return { status: "completed", output: "ok" };
        },
      },
    });
    for (const model of ["a", "b", "a", "a"]) {
      if (sessions.length === 3) state.reset(config.workspace, a.id);
      state.enqueue(config.workspace, a.id, "test", model);
      await scheduler.tick();
    }
    expect(sessions).toEqual([null, null, "session-a", null]);
  } finally {
    state.close();
    store.db.close();
  }
});

it("blocks insecure endpoints and embedded credentials", () => {
  for (const endpoint of ["http://example.org", "https://a:b@localhost", "file:///test", "https://localhost/?token=abc"]) {
    expect(() => apiBase({ ...config.agents[0]!, endpoint })).toThrow();
  }
});

it("binds model overrides to durable tasks and respects dependencies and daily limits", async () => {
  const state = new RunnerState(config.database);
  const store = new Store(openDatabase(config.database));
  const w = config.workspace;
  const seen: string[] = [];
  try {
    const scheduler = new RunnerScheduler(config, store, state, {
      api: {
        async run(ctx) {
          seen.push(ctx.agent.model!);
          return { status: "completed", output: "ok", usage: { input: 4, output: 1 } };
        },
      },
    });
    state.configure(w, config.agents[0]!, { model: "project", dailyLimit: 2 });
    const first = state.enqueue(w, "writer", "one", "override");
    state.enqueue(w, "writer", "two", undefined, first);
    state.enqueue(w, "writer", "three");
    expect(() => state.enqueue(w, "writer", "bad", undefined, "unknown")).toThrow();
    expect(await scheduler.tick()).toBe(true);
    expect(await scheduler.tick()).toBe(true);
    expect(await scheduler.tick()).toBe(false);
    expect(seen).toEqual(["override", "project"]);
    expect(state.usage(w)).toHaveLength(2);
    expect(state.pendingTask(w, "writer")?.prompt).toBe("three");
    state.configure(w, config.agents[0]!, { model: undefined });
    expect(state.effective(w, config.agents[0]!).model).toBe("first");
  } finally {
    state.close();
    store.db.close();
  }
});

it("runs independent API reviews concurrently and resolves the approved plan", async () => {
  const state = new RunnerState(config.database);
  const store = new Store(openDatabase(config.database));
  config.parallelReviews = 2;
  for (const id of ["a", "b"]) config.agents.push({ ...config.agents[0]!, id, role: "reviewer" });
  let active = 0,
    peak = 0;
  try {
    const scheduler = new RunnerScheduler(config, store, state, {
      api: {
        async run(ctx) {
          if (ctx.agent.id === "writer") return { status: "completed", output: "Draft" };
          peak = Math.max(peak, ++active);
          await sleep(20);
          active--;
          return { status: "completed", output: JSON.stringify({ verdict: "approve", body: "OK" }) };
        },
      },
    });
    state.enqueue(config.workspace, "writer", "Plan the release");
    for (let i = 0; i < 3; i++) await scheduler.tick();
    expect(peak).toBe(2);
    expect(state.status(config.workspace).agents.map((a) => a.blockedReason)).toEqual([null, null, null]);
    expect(store.listThreads(scheduler.workspaceId).threads[0]?.status).toBe("resolved");
  } finally {
    state.close();
    store.db.close();
  }
});

it("discovers models, waits on rate limits, records fallback and estimated cost", async () => {
  const server = createServer(async (req, res) => {
    if (req.url === "/v1/models") {
      res.end(JSON.stringify({ data: [{ id: "backup" }] }));
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const { model } = JSON.parse(body);
    if (model === "first") {
      res.writeHead(404).end();
      return;
    }
    if (model === "limited") {
      res.writeHead(429, { "Retry-After": "20" }).end();
      return;
    }
    res.end(
      JSON.stringify({
        model,
        choices: [{ message: { content: "ok" } }],
        usage: { prompt_tokens: 10, completion_tokens: 20 },
      }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const state = new RunnerState(config.database);
  const store = new Store(openDatabase(config.database));
  try {
    const a = config.agents[0]!;
    a.endpoint = "http://127.0.0.1:" + (server.address() as { port: number }).port + "/v1";
    a.fallbackModel = "backup";
    a.prices = { backup: { input: 1, output: 2 } };
    expect(await listModels(a)).toContain("backup");
    const runner = new RunnerScheduler(config, store, state, adapters);
    state.enqueue(config.workspace, a.id, "one");
    state.enqueue(config.workspace, a.id, "two", "limited");
    await runner.tick();
    expect(state.usage(config.workspace)[0]).toMatchObject({ model: "backup", input: 10, cost: 0.00005 });
    await runner.tick();
    expect(state.scheduled(config.workspace)).toHaveLength(1);
    expect(state.limitReason(config.workspace, { ...a, dailyCostLimit: 1 })).toBe("Estimated cost unavailable");
    expect(await runner.tick()).toBe(false);
  } finally {
    state.close();
    store.db.close();
    server.close();
  }
});

it("requires a private token and same origin for local dashboard operations", async () => {
  writeConfig(file, config);
  const { server, url } = await dashboard(file);
  try {
    const { origin, hash } = new URL(url);
    const html = await (await fetch(origin)).text();
    expect(html).not.toContain(hash.slice(1));
    expect(() => new Function(html.split(/<script[^>]*>/)[1]!.split("</script>")[0]!)).not.toThrow();
    const call = (body: object, site = origin, key = hash.slice(1)) =>
      fetch(origin + "/control", {
        method: "POST",
        headers: { origin: site, authorization: "Bearer " + key, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    expect((await call({ action: "status" }, "http://attacker.invalid")).status).toBe(403);
    expect((await call({ action: "status" }, origin, "bad")).status).toBe(403);
    expect((await call({ action: "save", agent: "writer", patch: { model: "new" } })).status).toBe(200);
    expect((await call({ action: "task", agent: "writer", prompt: "test" })).status).toBe(200);
    const data = (await (await call({ action: "status" })).json()) as any;
    expect(data.agents[0].model).toBe("new");
    expect(data.tasks[0].prompt).toBe("test");
  } finally {
    server.close();
    await once(server, "close");
  }
});

it("starts one global supervisor for two projects and executes a generic CLI", async () => {
  const env = { ...process.env, HOME: root, USERPROFILE: root };
  const run = async (...args: string[]) =>
    (await promisify(execFile)(process.execPath, [cli, ...args], { env, cwd: root, windowsHide: true, timeout: 20000 }))
      .stdout;
  const script = join(root, "agent.cjs");
  writeFileSync(
    script,
    'process.stdin.resume();process.stdin.on("end",()=>console.log("answer "+process.env.COLLIDR_MODEL))',
  );
  const files = [];
  for (const id of ["one", "two"]) {
    const path = join(root, id);
    mkdirSync(path);
    const f = defaultConfigPath(path, root);
    files.push(f);
    await run(
      "setup",
      "--yes",
      "--service",
      "--workspace",
      path,
      "--database",
      join(path, "hub.db"),
      "--agent",
      "cli:dev:writer:demo",
      "--command",
      process.execPath,
      "--arg",
      script,
    );
    expect(readFileSync(f, "utf8")).toContain("demo");
  }
  expect(dirname(files[0]!)).toBe(dirname(files[1]!));
  const doctor = JSON.parse(await run("runner", "doctor", "--config", files[0]!));
  expect(doctor.mcp).toEqual({ connected: true, missing: [] });
  const status = async (f: string) => JSON.parse(await run("status", "--config", f));
  await run("service", "start");
  try {
    await run("task", "--config", files[0]!, "hello");
    const pid = JSON.parse(await run("service", "status")).lease.pid;
    for (let i = 0; i < 25; i++) {
      const result = await status(files[0]!);
      if (result.tasks[0].status === "completed") break;
      await sleep(250);
    }
    expect((await status(files[0]!)).agents[0].output).toContain("answer demo");
    for (const f of files) expect((await status(f)).lease.pid).toBe(pid);
    await run("restart", "--config", files[0]!);
    expect((await status(files[0]!)).lease.pid).toBe(pid);
  } finally {
    await run("service", "stop");
  }
  for (const f of files) expect((await status(f)).lease).toBeNull();
}, 60000);
