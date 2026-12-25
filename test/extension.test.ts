import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import piMem from "../src/index.ts";
import { MemoryStore } from "../src/db.ts";

type Handler = (event: any, ctx: any) => any;

interface Harness {
  handlers: Map<string, Handler[]>;
  tools: Map<string, any>;
  commands: Map<string, any>;
  emit: (name: string, event: any, ctx: any) => Promise<any>;
}

function createHarness(): Harness {
  const handlers = new Map<string, Handler[]>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const pi = {
    on(name: string, handler: Handler) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
      return () => {};
    },
    registerTool(def: any) {
      tools.set(def.name, def);
    },
    registerCommand(name: string, opts: any) {
      commands.set(name, opts);
    },
  } as any;
  piMem(pi);
  return {
    handlers,
    tools,
    commands,
    async emit(name, event, ctx) {
      let result: any;
      for (const h of handlers.get(name) ?? []) {
        const r = await h(event, ctx);
        if (r !== undefined) result = r;
      }
      return result;
    },
  };
}

function createCtx(sessionId: string, cwd: string, extra: Record<string, unknown> = {}) {
  const notifications: Array<{ message: string; type?: string }> = [];
  const statuses: Array<{ key: string; text?: string }> = [];
  return {
    cwd,
    hasUI: true,
    ui: {
      notify(message: string, type?: string) {
        notifications.push({ message, type });
      },
      setStatus(key: string, text?: string) {
        statuses.push({ key, text });
      },
    },
    sessionManager: {
      getSessionId: () => sessionId,
      getCwd: () => cwd,
      getSessionFile: () => undefined,
      getEntries: () => [],
    },
    notifications,
    statuses,
    ...extra,
  } as any;
}

function beforeAgentEvent(prompt: string) {
  return {
    type: "before_agent_start",
    messageType: "user",
    prompt,
    images: undefined,
    systemPrompt: "base prompt",
    systemPromptOptions: { sections: {} as Record<string, string> },
  };
}

function turnEndEvent(assistantText: string, calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>, results: Array<any> = []) {
  return {
    type: "turn_end",
    turnIndex: 0,
    message: {
      role: "assistant",
      content: [
        ...(assistantText ? [{ type: "text", text: assistantText }] : []),
        ...calls.map((c) => ({ type: "toolCall", id: c.id, name: c.name, arguments: c.arguments })),
      ],
    },
    toolResults: results,
    entries: [],
    continue: false,
    context: {},
    messageEntryId: "m1",
    toolResultEntryIds: results.map((_, i) => "r" + i),
    outcome: "completed",
  };
}

function withTempEnv(): { dir: string; restore: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-mem-ext-"));
  const saved: Record<string, string | undefined> = {};
  const keys = [
    "PI_MEM_DIR",
    "PI_MEM_DB",
    "PI_MEM_ENABLED",
    "PI_MEM_CAPTURE",
    "PI_MEM_INJECT",
    "PI_MEM_SUMMARIZER",
    "PI_MEM_SEARCH_LIMIT",
    "PI_MEM_VIEWER_PORT",
    "PI_MEM_LOG_LEVEL",
  ];
  for (const k of keys) saved[k] = process.env[k];
  for (const k of keys) delete process.env[k];
  process.env.PI_MEM_DIR = dir;
  process.env.PI_MEM_LOG_LEVEL = "silent";
  return {
    dir,
    restore() {
      for (const k of keys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    },
  };
}

async function callTool(h: Harness, name: string, params: any, ctx: any) {
  const tool = h.tools.get(name);
  assert.ok(tool, `tool ${name} should be registered`);
  return tool.execute("call-1", params, undefined, undefined, ctx);
}

test("extension captures turns, injects context into next session, and serves recall tools", async () => {
  const env = withTempEnv();
  try {
    const h = createHarness();
    assert.ok(h.tools.has("mem_search"));
    assert.ok(h.tools.has("mem_timeline"));
    assert.ok(h.tools.has("mem_get_observations"));
    assert.ok(h.tools.has("mem_save"));
    assert.ok(h.tools.has("mem_context"));
    assert.ok(h.commands.has("mem"));

    const appDir = path.join(env.dir, "sample-app");
    const ctx1 = createCtx("session-1", appDir);
    await h.emit("session_start", { type: "session_start", reason: "new" }, ctx1);
    assert.equal(ctx1.notifications.length, 1, "first install shows the viewer URL hint");
    assert.match(ctx1.notifications[0].message, /Viewer 可以通过 http:\/\/127\.0\.0\.1:\d+\/ 访问/);

    const startEvent = beforeAgentEvent("Fix the greeter bug: it greets in the wrong language");
    await h.emit("before_agent_start", startEvent, ctx1);
    assert.equal(startEvent.systemPromptOptions.sections["pi-mem-context"], undefined);

    const emptySearch = await callTool(h, "mem_search", { query: "greeting" }, ctx1);
    assert.ok(emptySearch.content[0].text.includes("No pi-mem observations found"));

    const turn = turnEndEvent(
      "Fixed the greeting bug by updating src/greet.ts to use the right locale.",
      [
        { id: "t1", name: "edit", arguments: { path: "src/greet.ts" } },
        { id: "t2", name: "bash", arguments: { command: "npm test" } },
      ],
      [
        { role: "toolResult", toolCallId: "t1", toolName: "edit", content: [{ type: "text", text: "ok" }], isError: false },
        { role: "toolResult", toolCallId: "t2", toolName: "bash", content: [{ type: "text", text: "1 test failed" }], isError: true },
      ],
    );
    await h.emit("turn_end", turn, ctx1);

    const search = await callTool(h, "mem_search", { query: "greeting" }, ctx1);
    assert.equal(search.details.count, 1);
    assert.equal(search.details.ids[0], 1);
    assert.ok(search.content[0].text.includes("| #1 | bugfix |"));
    assert.ok(search.content[0].text.includes("src/greet.ts"));

    const timeline = await callTool(h, "mem_timeline", { anchor: 1 }, ctx1);
    assert.equal(timeline.details.anchorId, 1);
    assert.ok(timeline.content[0].text.includes("▶ | #1 |"));

    const fetched = await callTool(h, "mem_get_observations", { ids: [1, 999] }, ctx1);
    const records = JSON.parse(fetched.content[0].text);
    assert.equal(records.length, 1);
    assert.equal(records[0].id, 1);
    assert.equal(records[0].type, "bugfix");
    assert.deepEqual(records[0].files_modified, ["src/greet.ts"]);
    assert.deepEqual(fetched.details.missing, [999]);

    const saved = await callTool(
      h,
      "mem_save",
      { content: "User prefers dark theme in the UI.", title: "Dark theme preference", type: "decision", concepts: ["ui"] },
      ctx1,
    );
    assert.equal(saved.details.id, 2);
    assert.ok(saved.content[0].text.includes("Dark theme preference"));

    const contextTool = await callTool(h, "mem_context", {}, ctx1);
    assert.ok(contextTool.content[0].text.includes("pi-mem persistent memory"));
    assert.ok(contextTool.content[0].text.includes("#1 [bugfix]"));
    assert.ok(contextTool.content[0].text.includes("#2 [decision] Dark theme preference"));
    assert.equal(contextTool.details.observations, 2);

    await h.emit("agent_settled", { type: "agent_settled", aborted: false }, ctx1);
    const inspector = new MemoryStore(path.join(env.dir, "memory.db"));
    const session = inspector.getSession("session-1")!;
    assert.ok(session.prompt_count >= 1);
    assert.ok(session.summary.includes("2 observations"));
    inspector.close();

    // Second turn in same session increments prompt number.
    const start2 = beforeAgentEvent("Add a unit test for the greeter");
    await h.emit("before_agent_start", start2, ctx1);
    // Existing session already cached context after first turn? none was cached before turn; now built.
    await h.emit("turn_end", turnEndEvent("Added tests in tests/greet.test.ts.", [{ id: "t3", name: "write", arguments: { path: "tests/greet.test.ts" } }]), ctx1);

    await h.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx1);

    // New session for the same project receives injected context.
    const ctx2 = createCtx("session-2", appDir);
    await h.emit("session_start", { type: "session_start", reason: "new" }, ctx2);
    assert.equal(ctx2.notifications.length, 1);
    assert.match(ctx2.notifications[0]!.message, /pi-mem: loaded 3 memories from 1 session/);
    assert.ok(ctx2.statuses.some((s: any) => s.key === "pi-mem" && s.text === "mem 3"));

    const startEvent2 = beforeAgentEvent("What did we do last time?");
    await h.emit("before_agent_start", startEvent2, ctx2);
    const injected = startEvent2.systemPromptOptions.sections["pi-mem-context"];
    assert.ok(injected, "second session should receive injected context");
    assert.ok(injected.includes("#1 [bugfix]"));
    assert.ok(injected.includes("Dark theme preference"));
    assert.ok(injected.includes("mem_search"));
    assert.ok(injected.length <= 3000);

    // Recall works in the new session too.
    const search2 = await callTool(h, "mem_search", { query: "greeter" }, ctx2);
    assert.ok(search2.details.count >= 1);
    await h.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx2);
  } finally {
    env.restore();
  }
});

test("extension commands manage memories, export/import, doctor, viewer and enable/disable", async () => {
  const env = withTempEnv();
  try {
    const h = createHarness();
    const appDir = path.join(env.dir, "cmd-app");
    const ctx = createCtx("session-cmd", appDir);
    await h.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
    const run = async (args: string) => {
      ctx.notifications.length = 0;
      await h.commands.get("mem").handler(args, ctx);
      return ctx.notifications.map((n: any) => n.message).join("\n");
    };

    await run("viewer stop");
    assert.ok((await run("status")).includes("pi-mem status"));
    assert.ok((await run("help")).includes("pi-mem commands"));
    assert.ok((await run("")).includes("pi-mem status"));

    const remembered = await run("remember Always run tests before committing");
    assert.match(remembered, /Saved pi-mem observation #\d+/);
    assert.ok((await run("search tests")).includes("Always run tests before committing"));
    assert.ok((await run("recent 5")).includes("Always run tests before committing"));
    assert.ok((await run("show 1")).includes("Always run tests before committing"));
    assert.ok((await run("show 999")).includes("not found"));
    assert.ok((await run("timeline 1")).includes("▶ | #1 |"));
    assert.ok((await run("projects")).includes("cmd-app"));
    assert.ok((await run("doctor")).includes("integrity: ok"));

    const exportFile = path.join(env.dir, "out", "export.json");
    const exported = await run(`export ${exportFile}`);
    assert.ok(exported.includes("Exported 1 observations"));
    assert.ok(fs.existsSync(exportFile));
    const payload = JSON.parse(fs.readFileSync(exportFile, "utf8"));
    assert.equal(payload.observations.length, 1);

    assert.ok((await run("forget 1")).includes("Deleted pi-mem observation #1"));
    assert.ok((await run("forget 1")).includes("not found"));
    assert.ok((await run("recent 5")).includes("(no observations)"));
    const imported = await run(`import ${exportFile}`);
    assert.ok(imported.includes("Imported 1 observations"));
    assert.ok((await run("unknown-cmd")).includes("Unknown /mem subcommand"));

    assert.ok((await run("rebuild")).includes("Rebuilt pi-mem full-text index for 1 observations"));
    assert.ok((await run("compress")).includes("heuristic"));

    // Viewer start/stop on an ephemeral free port.
    const freePort = await new Promise<number>((resolve, reject) => {
      const srv = net.createServer();
      srv.once("error", reject);
      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        srv.close(() => resolve(port));
      });
    });
    const viewerMsg = await run(`viewer ${freePort}`);
    assert.ok(viewerMsg.includes(`http://127.0.0.1:${freePort}`));
    try {
      const page = await fetch(`http://127.0.0.1:${freePort}/`);
      assert.equal(page.status, 200);
      assert.ok((await page.text()).includes('href="/observations"'));
      const obsPage = await fetch(`http://127.0.0.1:${freePort}/observations`);
      assert.equal(obsPage.status, 200);
      assert.ok((await obsPage.text()).includes("Always run tests before committing"));
      assert.ok((await run(`viewer ${freePort}`)).includes("already running"));
    } finally {
      await run("viewer stop");
    }
    assert.ok((await run("viewer stop")).includes("not running"));

    // Disable writes config and blocks tools until re-enabled.
    const disabled = await run("disable");
    assert.ok(disabled.includes("pi-mem disabled"));
    const blocked = await callTool(h, "mem_search", { query: "tests" }, ctx);
    assert.ok(blocked.content[0].text.includes("pi-mem is disabled"));
    const denied = await run("recent");
    assert.ok(denied.includes("pi-mem is disabled"));
    assert.ok((await run("enable")).includes("pi-mem enabled"));
    const allowed = await callTool(h, "mem_search", { query: "tests" }, ctx);
    assert.ok(allowed.details.count >= 1);

    await h.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
  } finally {
    env.restore();
  }
});

test("excluded projects are neither captured nor injected", async () => {
  const env = withTempEnv();
  try {
    const excludedDir = path.join(env.dir, "secret-project");
    fs.writeFileSync(path.join(env.dir, "config.json"), JSON.stringify({ excludeProjects: [excludedDir] }));
    const h = createHarness();
    const ctx = createCtx("session-excl", excludedDir);
    await h.emit("session_start", { type: "session_start", reason: "new" }, ctx);
    const start = beforeAgentEvent("Fix the secret bug");
    await h.emit("before_agent_start", start, ctx);
    assert.equal(start.systemPromptOptions.sections["pi-mem-context"], undefined);
    await h.emit("turn_end", turnEndEvent("Fixed a bug in secret file.", [{ id: "t1", name: "edit", arguments: { path: "secret.ts" } }]), ctx);
    const search = await callTool(h, "mem_search", { query: "bug" }, ctx);
    assert.equal(search.details.count, 0);
    await h.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
  } finally {
    env.restore();
  }
});

test("model summarizer refines queued observations at agent_settled and falls back on failure", async () => {
  const env = withTempEnv();
  try {
    fs.writeFileSync(path.join(env.dir, "config.json"), JSON.stringify({ summarizer: "model" }));
    const h = createHarness();
    const appDir = path.join(env.dir, "model-app");
    const modelRegistry = {
      complete: async () => ({
        role: "assistant",
        content: [
          {
            type: "text",
            text: JSON.stringify({
              type: "bugfix",
              title: "Model-refined title",
              subtitle: "model subtitle",
              narrative: "Model narrative about the fix.",
              facts: ["Model fact"],
              concepts: ["modeled"],
            }),
          },
        ],
      }),
    };
    const ctx = createCtx("session-model", appDir, { modelRegistry, model: { id: "test-model" } });
    await h.emit("session_start", { type: "session_start", reason: "new" }, ctx);
    await h.emit("before_agent_start", beforeAgentEvent("Fix a crash"), ctx);
    await h.emit("turn_end", turnEndEvent("Fixed the crash in src/a.ts.", [{ id: "t1", name: "edit", arguments: { path: "src/a.ts" } }]), ctx);
    await h.emit("agent_settled", { type: "agent_settled", aborted: false }, ctx);
    const fetched = await callTool(h, "mem_get_observations", { ids: [1] }, ctx);
    const record = JSON.parse(fetched.content[0].text)[0];
    assert.equal(record.title, "Model-refined title");
    assert.equal(record.summary_source, "model");
    assert.deepEqual(record.facts, ["Model fact"]);

    // Failing model keeps the heuristic record and does not break the session.
    modelRegistry.complete = async () => Promise.reject(new Error("provider down"));
    await h.emit("before_agent_start", beforeAgentEvent("Add a feature"), ctx);
    await h.emit("turn_end", turnEndEvent("Added the feature in src/b.ts.", [{ id: "t2", name: "write", arguments: { path: "src/b.ts" } }]), ctx);
    await h.emit("agent_settled", { type: "agent_settled", aborted: false }, ctx);
    const fetched2 = await callTool(h, "mem_get_observations", { ids: [2] }, ctx);
    const record2 = JSON.parse(fetched2.content[0].text)[0];
    assert.equal(record2.summary_source, "heuristic");
    assert.ok(record2.narrative.includes("Added the feature"));
    await h.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
  } finally {
    env.restore();
  }
});

test("PI_MEM_ENABLED=false disables lifecycle and tools", async () => {
  const env = withTempEnv();
  try {
    process.env.PI_MEM_ENABLED = "false";
    const h = createHarness();
    const ctx = createCtx("session-off", path.join(env.dir, "off-app"));
    await h.emit("session_start", { type: "session_start", reason: "new" }, ctx);
    const start = beforeAgentEvent("Do something");
    await h.emit("before_agent_start", start, ctx);
    assert.equal(start.systemPromptOptions.sections["pi-mem-context"], undefined);
    await h.emit("turn_end", turnEndEvent("Did something.", [{ id: "t1", name: "edit", arguments: { path: "a.ts" } }]), ctx);
    const res = await callTool(h, "mem_context", {}, ctx);
    assert.ok(res.content[0].text.includes("pi-mem is disabled"));
    await h.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
  } finally {
    env.restore();
  }
});
