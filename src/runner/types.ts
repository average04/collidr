export const nativeProviders = ["claude", "codex"] as const;
export type NativeProvider = typeof nativeProviders[number];
export const providers = [...nativeProviders, "cli", "api"] as const;
export type Provider = typeof providers[number];

export interface RunnerAgent {
  id: string;
  provider: Provider;
  command: string;
  args: string[];
  model?: string;
  role?: string;
  models?: string[];
  reviewers?: string[];
  sessionScope?: "agent" | "thread" | "task";
  endpoint?: string;
  keyEnv?: string;
  dailyLimit?: number;
  dailyCostLimit?: number;
  fallbackModel?: string;
  prices?: Record<string, { input: number; output: number }>;
  instructions: string;
  allowedTools: string[];
  maxTurns: number;
}

export interface RunnerConfig {
  version: 1;
  workspace: string;
  database: string;
  cliPath: string;
  pollIntervalMs: number;
  turnTimeoutMs: number;
  maxTurnsPerThread: number;
  parallelReviews?: number;
  agents: RunnerAgent[];
}

export interface AgentContext {
  agent: RunnerAgent;
  workspace: string;
  database: string;
  cliPath: string;
  prompt: string;
  sessionId: string | null;
  signal: AbortSignal;
  onSession(id: string): void;
  onSpawn?(pid: number): void;
  log?(message: string): void;
}

export interface AgentResult {
  status: "completed" | "blocked" | "failed";
  sessionId?: string;
  output: string;
  reason?: string;
  retryAfterMs?: number;
  usage?: { input: number; output: number };
  effectiveModel?: string;
}

export interface AgentAdapter {
  run(context: AgentContext): Promise<AgentResult>;
}
