import { z } from "zod";
import { ClaudeAdapter } from "./claude.js";
import { CodexAdapter } from "./codex.js";
import { spawnAgent, terminateChild } from "./process.js";
import type { AgentAdapter, AgentContext, AgentResult, Provider, RunnerAgent } from "./types.js";

const limit = 1024 * 1024;

export function apiBase(agent: RunnerAgent) {
  const url = new URL(agent.endpoint!);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
  ) {
    throw new Error("Use HTTPS or loopback HTTP without embedded credentials");
  }
  return url.href.replace(/\/$/, "");
}

async function request(agent: RunnerAgent, path: string, signal: AbortSignal, body?: unknown) {
  const key = agent.keyEnv && process.env[agent.keyEnv];
  if (agent.keyEnv && !key) throw new Error("Missing environment variable " + agent.keyEnv);
  return fetch(apiBase(agent) + path, {
    signal,
    redirect: "error",
    method: body ? "POST" : "GET",
    headers: { "Content-Type": "application/json", ...(key ? { Authorization: "Bearer " + key } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
}

async function json(response: Response) {
  const reader = response.body!.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    size += part.value.length;
    if (size > limit) {
      await reader.cancel();
      throw new Error("Provider response exceeds 1 MiB");
    }
    chunks.push(part.value);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

// The discovery handshake deliberately never starts or resumes a conversation.
async function codexModels(agent: RunnerAgent, workspace: string) {
  const child = spawnAgent(agent.command, [...agent.args, "app-server", "--listen", "stdio://"], { cwd: workspace });
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<string[]>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Model discovery timed out")), 10000);
      child.on("error", reject);
      child.stdin.on("error", reject);
      child.stderr.resume();
      child.once("close", () => reject(new Error("Codex closed before model/list completed")));
      const send = (value: unknown) => child.stdin.write(JSON.stringify(value) + "\n");
      const ids: string[] = [];
      let buffer = "";
      let count = 0;
      let next = 1;
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        try {
          count += chunk.length;
          if (count > limit) throw new Error("Codex model list too large");
          const lines = (buffer + chunk).split("\n");
          buffer = lines.pop()!;
          for (const line of lines) {
            if (!line.trim()) continue;
            const frame = JSON.parse(line);
            if (frame.id !== next) continue;
            if (frame.error) throw new Error("Codex model discovery unavailable");
            if (next === 1) send({ method: "initialized", params: {} });
            else {
              const data = z.array(z.object({ id: z.string(), model: z.string().optional() })).parse(frame.result.data);
              ids.push(...data.map((item) => item.model ?? item.id));
              if (!frame.result.nextCursor) {
                resolve(ids);
                return;
              }
            }
            send({ id: ++next, method: "model/list", params: { cursor: frame.result?.nextCursor ?? null } });
          }
        } catch (error) {
          reject(error);
        }
      });
      send({
        id: 1,
        method: "initialize",
        params: { clientInfo: { name: "collidr_runner", version: "0.1.0" }, capabilities: null },
      });
    });
  } finally {
    clearTimeout(timer);
    await terminateChild(child);
  }
}

export async function listModels(agent: RunnerAgent, workspace = process.cwd()): Promise<string[]> {
  const ids = new Set([...(agent.models ?? []), ...(agent.model ? [agent.model] : [])]);
  if (agent.provider === "codex") for (const id of await codexModels(agent, workspace)) ids.add(id);
  if (agent.provider === "api") {
    const res = await request(agent, "/models", AbortSignal.timeout(5000));
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error("Model discovery HTTP " + res.status);
    }
    for (const item of z.array(z.object({ id: z.string() })).parse((await json(res)).data)) ids.add(item.id);
  }
  return [...ids];
}

export class ApiAdapter implements AgentAdapter {
  async run({ agent, prompt, signal }: AgentContext): Promise<AgentResult> {
    let model = agent.model;
    for (;;) {
      let res: Response;
      try {
        res = await request(agent, "/chat/completions", signal, { model, messages: [{ role: "user", content: prompt }] });
      } catch (error) {
        if (signal.aborted || !(error instanceof TypeError) || !error.cause) throw error;
        return { status: "blocked", reason: "API connection failed", output: "", retryAfterMs: 5000 };
      }
      if (!res.ok) {
        await res.body?.cancel();
        if (res.status === 404 && agent.fallbackModel && model !== agent.fallbackModel) {
          model = agent.fallbackModel;
          continue;
        }
        const header = res.headers.get("retry-after");
        const delay = header && /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header ?? "") - Date.now();
        const retryAfterMs =
          res.status === 429 && Number.isSafeInteger(delay) && delay >= 0
            ? Math.max(1000, delay)
            : [502, 503, 504].includes(res.status)
              ? 5000
              : undefined;
        return { status: "blocked", output: "", reason: "API HTTP " + res.status, retryAfterMs, effectiveModel: model };
      }
      const data = await json(res);
      const output = z.string().trim().min(1).parse(data.choices?.[0]?.message?.content);
      const tokens = z
        .object({ prompt_tokens: z.number().int().nonnegative(), completion_tokens: z.number().int().nonnegative() })
        .safeParse(data.usage);
      return {
        status: "completed",
        output,
        effectiveModel: typeof data.model === "string" ? data.model : model,
        usage: tokens.success ? { input: tokens.data.prompt_tokens, output: tokens.data.completion_tokens } : undefined,
      };
    }
  }
}

export class CliAdapter implements AgentAdapter {
  async run(ctx: AgentContext): Promise<AgentResult> {
    const { agent, signal } = ctx;
    signal.throwIfAborted();
    const child = spawnAgent(
      agent.command,
      agent.args.map((a) => a.replaceAll("{model}", () => agent.model ?? "")),
      {
        cwd: ctx.workspace,
        env: {
          COLLIDR_PARTICIPANT: agent.id,
          COLLIDR_MODEL: agent.model ?? "",
          COLLIDR_DB: ctx.database,
          COLLIDR_WORKSPACE: ctx.workspace,
          COLLIDR_CLI: ctx.cliPath,
        },
      },
    );
    let output = "";
    let failure: Error | undefined;
    let cleanup: Promise<void> | undefined;
    const stop = () => {
      cleanup ??= terminateChild(child).catch((e) => {
        failure = e;
      });
    };
    signal.addEventListener("abort", stop, { once: true });
    try {
      child.stdout.setEncoding("utf8").on("data", (chunk) => {
        if (failure) return;
        output += chunk;
        if (Buffer.byteLength(output) > limit) {
          failure = new Error("CLI response exceeds 1 MiB");
          stop();
        }
      });
      child.stderr.resume();
      child.stdin.on("error", (error) => {
        failure = error;
        stop();
      });
      const closed = new Promise<number | null>((resolve) => {
        child.once("error", (error) => {
          failure = error;
        });
        child.once("close", resolve);
      });
      if (child.pid) ctx.onSpawn?.(child.pid);
      child.stdin.end(ctx.prompt);
      const code = await closed;
      signal.throwIfAborted();
      if (failure) throw failure;
      if (code !== 0) throw new Error("CLI exit " + code);
      return { status: "completed", output: output.trim() };
    } finally {
      signal.removeEventListener("abort", stop);
      if (cleanup) await cleanup;
      else await terminateChild(child);
    }
  }
}

export const adapters: Record<Provider, AgentAdapter> = {
  claude: new ClaudeAdapter(),
  codex: new CodexAdapter(),
  cli: new CliAdapter(),
  api: new ApiAdapter(),
};
