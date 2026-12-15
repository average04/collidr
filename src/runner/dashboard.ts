import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { basename } from "node:path";
import { z } from "zod";
import { loadConfig, agentSchema, modelSchema } from "./config.js";
import { listModels } from "./providers.js";
import { RunnerState } from "./state.js";
import { runnerMain } from "./cli.js";
import { openDatabase } from "../db.js";
import { Store } from "../store.js";

export async function dashboard(file: string) {
  const config = loadConfig(file);
  const token = randomBytes(32).toString("hex");
  const state = new RunnerState(config.database);
  const store = new Store(openDatabase(config.database));
  const workspace = config.workspace;
  const workspaceId = store.ensureWorkspace(workspace).id;
  let host = "";
  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; connect-src 'self'; style-src 'unsafe-inline'; script-src 'nonce-" +
        nonce +
        "'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    );
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (req.headers.host !== host) {
      res.writeHead(403).end();
      return;
    }
    if (req.method === "GET" && req.url === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(page.replace("NONCE", nonce));
      return;
    }
    if (
      req.method !== "POST" ||
      req.url !== "/control" ||
      req.headers.authorization !== "Bearer " + token ||
      req.headers.origin !== "http://" + host ||
      req.headers["content-type"] !== "application/json"
    ) {
      res.writeHead(403).end();
      return;
    }
    res.setHeader("Content-Type", "application/json");
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 131072) throw new Error("Request too large");
        chunks.push(chunk);
      }
      const data = JSON.parse(Buffer.concat(chunks).toString());
      const agents = config.agents.map((a) => state.effective(workspace, a));
      if (data.action === "status") {
        const status = state.status(workspace);
        res.end(
          JSON.stringify({
            project: basename(workspace),
            workspace,
            running: Boolean(status.lease),
            agents: agents.map((agent) => {
              const { id, model, models, provider, role, sessionScope, dailyLimit } = agent;
              const row = status.agents.find((a) => a.agentId === id);
              return {
                id,
                model,
                models,
                provider,
                role,
                sessionScope,
                dailyLimit,
                limitReason: state.limitReason(workspace,agent),
                used: state.today(workspace, id),
                blocked: row?.blockedReason,
                active: row?.active?.id,
                output: row?.output,
              };
            }),
            scheduled: state.scheduled(workspace),
            tasks: status.tasks.slice(-100).reverse(),
            usage: state.usage(workspace),
            threads: store.listThreads(workspaceId, { status: "open", limit: 100 }).threads,
          }),
        );
        return;
      }
      if (data.action === "start" || data.action === "stop") {
        await runnerMain([data.action, "--config", file, "--background"]);
      } else {
        const agent = agents.find((a) => a.id === data.agent);
        if (!agent) throw new Error("Unknown agent");
        switch (data.action) {
          case "models":
            res.end(JSON.stringify(await listModels(agent, workspace)));
            return;
          case "reset":
            state.reset(workspace, agent.id);
            break;
          case "retry":
            state.retry(workspace, agent.id);
            break;
          case "save": {
            const patch = agentSchema
              .pick({ model: true, role: true, sessionScope: true, dailyLimit: true })
              .parse(data.patch);
            patch.model ??= undefined;
            patch.dailyLimit ??= undefined;
            state.configure(workspace, agent, patch);
            break;
          }
          case "task": {
            const prompt = z.string().trim().min(1).parse(data.prompt);
            if (Buffer.byteLength(prompt) > 65536) throw new Error("Task exceeds 64 KiB");
            state.enqueue(
              workspace,
              agent.id,
              prompt,
              modelSchema.optional().parse(data.model),
              z.string().optional().parse(data.after),
            );
            break;
          }
          default:
            throw new Error("Unknown action");
        }
      }
      res.end("{}");
    } catch (error) {
      res.writeHead(400).end(JSON.stringify({ error: error instanceof Error ? error.message : "Invalid request" }));
    }
  });
  const nonce = randomBytes(16).toString("hex");
  server.on("close", () => {
    state.close();
    store.db.close();
  });
  await new Promise<void>((ok, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", ok);
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("No local address");
  host = "127.0.0.1:" + addr.port;
  const url = "http://" + host + "/#" + token;
  if (process.env.VITEST !== "true") console.log("Local runner dashboard (keep this link private) " + url);
  return { server, url };
}

const page = /* HTML */ `<!doctype html>
  <html lang="en">
    <meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Collidr · Runner</title>
    <style>
      * {
        box-sizing: border-box;
      }
      body {
        margin: 0;
        font:
          16px/1.5 "Segoe UI",
          system-ui,
          sans-serif;
        color: #183154;
        background: #f3f7fa;
      }
      header {
        background: #143054;
        color: white;
      }
      header div,
      main {
        max-width: 1150px;
        margin: auto;
        padding: 20px 5%;
      }
      header div,
      .row {
        display: flex;
        align-items: center;
        gap: 12px;
        flex-wrap: wrap;
      }
      header strong {
        font-size: 23px;
        letter-spacing: -1px;
      }
      svg {
        color: #ff977f;
      }
      header span {
        margin-left: auto;
      }
      main {
        padding-block: 38px;
      }
      h1,
      h2 {
        margin: 0;
        letter-spacing: -0.04em;
      }
      h1 {
        font-size: 36px;
      }
      h2 {
        font-size: 23px;
        margin: 28px 0 12px;
      }
      small,
      summary {
        color: #476181;
        overflow-wrap: anywhere;
      }
      button,
      input,
      select,
      textarea {
        font: inherit;
        color: inherit;
        padding: 8px 12px;
        border: 1px solid #bbcadd;
        border-radius: 6px;
        background: white;
        max-width: 100%;
      }
      button,
      summary {
        cursor: pointer;
      }
      button {
        font-weight: 600;
      }
      button:hover {
        background: #dceaf9;
        color: #153152;
      }
      button:disabled {
        opacity: 0.6;
        cursor: wait;
      }
      .primary {
        background: #2158af;
        color: white;
        border-color: transparent;
      }
      textarea {
        width: 100%;
        resize: vertical;
        min-height: 88px;
        margin-bottom: 10px;
      }
      form,
      article {
        padding: 18px;
        background: white;
        border-radius: 10px;
      }
      form {
        margin-top: 22px;
        box-shadow: 0 4px 16px #1430540c;
      }
      form button,
      .push {
        margin-left: auto;
      }
      article {
        border-left: 5px solid #719cc9;
        margin: 8px 0;
        overflow-wrap: anywhere;
      }
      article.busy {
        border-color: #168876;
      }
      article.blocked {
        border-color: #d44c30;
      }
      details {
        margin-top: 10px;
      }
      label {
        font-size: 14px;
      }
      label input,
      label select {
        font-size: 16px;
        display: block;
        max-width: 190px;
      }
      section {
        overflow-x: auto;
      }
      table {
        width: 100%;
        text-align: left;
        border-collapse: collapse;
        font-size: 14px;
      }
      td,
      th {
        padding: 10px;
        border-bottom: 1px solid #cfdae6;
        vertical-align: top;
      }
      td {
        overflow-wrap: anywhere;
        min-width: 110px;
      }
      pre {
        white-space: pre-wrap;
        max-height: 280px;
        overflow: auto;
      }
      #error {
        color: #992900;
      }
      #error:empty {
        display: none;
      }
      dialog {
        border: none;
        color: inherit;
        border-radius: 12px;
        max-width: min(500px, 95vw);
      }
      dialog::backdrop {
        background: #14284870;
      }
      @media (max-width: 600px) {
        .row > * {
          max-width: 100%;
        }
        form button,
        .push {
          margin-left: 0;
        }
        header span {
          font-size: 14px;
        }
        main {
          padding-block: 20px;
        }
      }
    </style>
    <header>
      <div>
        <svg width="30" height="30" viewBox="0 0 30 30" fill="none" stroke="currentColor" stroke-width="3">
          <circle cx="11" cy="15" r="9" />
          <circle cx="19" cy="15" r="9" />
        </svg>
        <strong>Collidr</strong> / Runner<span id="live">Connecting</span
        ><button id="power" class="primary" disabled>Start</button>
      </div>
    </header>
    <main>
      <h1 id="project"></h1>
      <small id="path"></small>
      <p role="alert" id="error"></p>
      <form id="compose">
        <textarea id="prompt" aria-label="Task" required placeholder="What should your agent work on?"></textarea>
        <div class="row">
          <select id="agent" aria-label="Assign agent"></select
          ><input id="model" placeholder="Agent model" list="choices" aria-label="Task model" />
          <datalist id="choices"></datalist
          ><input id="after" placeholder="After task ID (optional)" aria-label="Task dependency" /><button class="primary">
            Queue task
          </button>
        </div>
      </form>
      <h2>Agents</h2>
      <div id="team"></div>
      <h2>Task queue</h2>
      <section id="tasks"></section>
      <h2>Open reviews</h2>
      <section id="threads"></section>
      <h2>Recent usage</h2>
      <section id="usage"></section>
      <dialog id="edit">
        <h2>Agent settings</h2>
        <div id="settings" class="row"></div>
        <p role="alert" id="problem"></p>
        <div class="row">
          <button id="cancel">Cancel</button><button class="primary push" id="save">Save for next turn</button>
        </div>
      </dialog>
    </main>
    <script nonce="NONCE">
      const $ = (id) => document.getElementById(id),
        token = location.hash.slice(1);
      const el = (tag, txt, cls) => {
        const e = document.createElement(tag);
        e.textContent = txt ?? "";
        if (cls) e.className = cls;
        return e;
      };
      async function call(action, values = {}) {
        const res = await fetch("/control", {
          method: "POST",
          headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
          body: JSON.stringify({ action, ...values }),
        });
        if (res.status === 403) throw Error("Open the private URL printed in your terminal.");
        const d = await res.json();
        if (!res.ok) throw Error(d.error);
        return d;
      }
      let current;
      function report(e) {
        ($("edit").open ? $("problem") : $("error")).textContent = e.message;
      }
      async function act(action, values) {
        $("error").textContent = "";
        await call(action, values);
        await refresh();
      }
      function button(name, fn) {
        const b = el("button", name);
        b.onclick = () => Promise.resolve().then(fn).catch(report);
        return b;
      }
      function settings(a) {
        const inputs = {},
          box = $("settings");
        box.replaceChildren();
        $("problem").textContent = "";
        for (const [key, name] of Object.entries({
          role: "Role",
          model: "Model ID",
          sessionScope: "Session scope",
          dailyLimit: "Daily turns",
        })) {
          const label = el("label", name),
            i = (inputs[key] = el(key === "sessionScope" ? "select" : "input"));
          if (key === "sessionScope") for (const scope of ["agent", "thread", "task"]) i.add(new Option(scope, scope));
          if (key === "model") {
            i.setAttribute("list", "choices");
            i.placeholder = "Inherit configuration";
            choices(a);
          }
          if (key === "dailyLimit") {
            i.type = "number";
            i.min = 1;
          }
          i.value = a[key] ?? (key === "sessionScope" ? "agent" : "");
          label.append(i);
          box.append(label);
        }
        box.append(
          button("Discover models", async () => {
            $("choices").replaceChildren(...(await call("models", { agent: a.id })).map((m) => new Option(m, m)));
            inputs.model.focus();
          }),
        );
        $("edit").showModal();
        $("save").onclick = async () => {
          try {
            const patch = Object.fromEntries(
              Object.entries(inputs).map(([k, i]) => [
                k,
                i.value ? (k === "dailyLimit" ? Number(i.value) : i.value) : undefined,
              ]),
            );
            for (const k in patch) if (patch[k] === undefined) delete patch[k];
            await act("save", { agent: a.id, patch });
            $("edit").close();
            selectModel();
          } catch (e) {
            report(e);
          }
        };
      }
      $("cancel").onclick = () => {
        $("edit").close();
        selectModel();
      };
      function choices(a) {
        $("choices").replaceChildren(
          ...[...new Set([...(a.models || []), a.model].filter(Boolean))].map((m) => new Option(m, m)),
        );
      }
      function selectModel() {
        const a = current.agents.find((a) => a.id === $("agent").value);
        choices(a);
        $("model").placeholder = a.model || "Provider default";
      }
      $("agent").onchange = selectModel;
      function table(id, cols, rows) {
        const t = el("table"),
          h = el("tr");
        for (const col of cols) h.append(el("th", col));
        t.append(h);
        for (const row of rows) {
          const r = el("tr");
          for (const v of row) r.append(el("td", v ?? "—"));
          t.append(r);
        }
        $(id).replaceChildren(rows.length ? t : el("small", "No entries yet."));
      }
      async function refresh() {
        const d = await call("status");
        if (!current) {
          for (const a of d.agents) $("agent").add(new Option(a.id, a.id));
          current = d;
          selectModel();
        }
        current = d;
        $("project").textContent = d.project;
        $("path").textContent = d.workspace;
        $("live").textContent = d.running ? "Running" : "Stopped";
        $("power").textContent = d.running ? "Stop runner" : "Start runner";
        $("power").disabled = false;
        const team = $("team");
        if (team.dataset.last !== JSON.stringify(d.agents)) {
          team.dataset.last = JSON.stringify(d.agents);
          team.replaceChildren();
          for (const a of d.agents) {
            const card = el("article", "", a.blocked ? "blocked" : a.active ? "busy" : ""),
              r = el("div", "", "row");
            r.append(
              el("strong", a.id),
              el("span", a.role),
              el("small", a.provider + " / " + (a.model || "provider default")),
              el("small", a.used + (a.dailyLimit ? " of " + a.dailyLimit : "") + " today", "push"),
              el("strong", a.blocked ? "Blocked" : a.active ? "Working" : a.limitReason || "Idle"),
              button("Edit", () => settings(a)),
            );
            card.append(r);
            if (a.blocked)
              card.append(
                el("p", a.blocked),
                button("Retry", () => act("retry", { agent: a.id })),
              );
            const retry = d.scheduled.find(item => item.agent === a.id);
            if (retry && a.blocked) card.append(el("small","Scheduled retry " + new Date(retry.due).toLocaleString()));
            const details = el("details");
            details.append(
              el("summary", "Session and last output"),
              el("pre", a.output || "No output yet."),
              button("Reset sessions", () => {
                if (confirm("Clear saved session IDs for " + a.id + "?")) return act("reset", { agent: a.id });
              }),
            );
            card.append(details);
            team.append(card);
          }
        }
        table(
          "tasks",
          ["Task", "Agent", "Model", "State", "ID"],
          d.tasks.map((t) => [t.prompt, t.agentId, t.model || "Agent default", t.status, t.id]),
        );
        table(
          "threads",
          ["Review", "Author", "Round"],
          d.threads.map((t) => [t.title, t.created_by, t.current_round]),
        );
        table(
          "usage",
          ["Agent", "Model", "Time", "Duration", "In / out", "Est. cost"],
          d.usage.map((u) => [
            u.agent,
            u.model || "Default",
            new Date(u.started).toLocaleString(),
            u.duration == null ? null : u.duration + " ms",
            u.input == null ? null : u.input + " / " + u.output,
            u.cost == null ? null : u.cost.toFixed(5),
          ]),
        );
      }
      $("power").onclick = () => {
        $("power").disabled = true;
        act(current.running ? "stop" : "start")
          .catch(report)
          .finally(() => {
            $("power").disabled = false;
          });
      };
      $("compose").onsubmit = async (e) => {
        e.preventDefault();
        const b = e.submitter;
        b.disabled = true;
        try {
          await act("task", {
            agent: $("agent").value,
            model: $("model").value || undefined,
            after: $("after").value || undefined,
            prompt: $("prompt").value,
          });
          $("prompt").value = "";
          $("after").value = "";
        } catch (e) {
          report(e);
        } finally {
          b.disabled = false;
        }
      };
      async function poll() {
        try {
          await refresh();
        } catch (e) {
          report(e);
        }
        setTimeout(poll, 4000);
      }
      poll();
    </script>
  </html>`;
