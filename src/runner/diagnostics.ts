import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { accessSync, constants, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunnerConfig } from "./types.js";

export async function probeMcp(config: RunnerConfig) {
  const client = new Client({ name: "collidr-doctor", version: "1" });
  const root = mkdtempSync(join(tmpdir(), "collidr-doctor-"));
  try {
    accessSync(config.workspace, constants.R_OK);
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [config.cliPath, "serve"],
      cwd: config.workspace,
      env: {
        COLLIDR_DB: join(root, "probe.db"),
        COLLIDR_PARTICIPANT: "runner-doctor",
        COLLIDR_WORKSPACE: config.workspace,
      },
    });
    await client.connect(transport, { timeout: 10000 });
    const { tools } = await client.listTools({}, { timeout: 10000 });
    const missing = ["open_thread", "read_revision", "post", "resolve"].filter(
      (name) => !tools.some((t) => t.name === name),
    );
    return { connected: true, missing };
  } catch (error) {
    return { connected: false, error: String(error) };
  } finally {
    await client.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}
