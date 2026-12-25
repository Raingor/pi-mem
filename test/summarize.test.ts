import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildSessionSummary,
  buildTurnActivity,
  extractAssistantMessage,
  extractToolResults,
  projectFromCwd,
  titleFromContent,
} from "../src/capture.ts";
import { heuristicSummarize, modelRefine } from "../src/summarize.ts";

const base = {
  sessionId: "sess-1",
  project: "/work/app",
  projectName: "app",
  promptNumber: 1,
  createdAt: 1_700_000_000_000,
};

function assistant(text: string, calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }> = []) {
  return {
    role: "assistant",
    content: [
      ...(text ? [{ type: "text", text }] : []),
      ...calls.map((c) => ({ type: "toolCall", id: c.id, name: c.name, arguments: c.arguments })),
    ],
  };
}

test("extractAssistantMessage reads text and tool calls only", () => {
  const msg = {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "hidden" },
      { type: "text", text: "hello" },
      { type: "text", text: "world" },
      { type: "toolCall", id: "t1", name: "read", arguments: { path: "a.ts" } },
    ],
  };
  const out = extractAssistantMessage(msg);
  assert.equal(out.text, "hello\nworld");
  assert.equal(out.toolCalls.length, 1);
  assert.equal(out.toolCalls[0]!.name, "read");
  assert.equal(out.toolCalls[0]!.args.path, "a.ts");
  assert.deepEqual(extractAssistantMessage({ role: "user", content: "x" }), { text: "", toolCalls: [] });
  assert.deepEqual(extractAssistantMessage(undefined), { text: "", toolCalls: [] });
});

test("extractToolResults handles text, images, errors and redaction", () => {
  const results = extractToolResults(
    [
      {
        role: "toolResult",
        toolCallId: "t1",
        toolName: "read",
        content: [{ type: "text", text: "file content" }, { type: "image", data: "x" }],
        isError: false,
      },
      {
        role: "toolResult",
        toolCallId: "t2",
        toolName: "bash",
        content: [{ type: "text", text: "KABOOM <private>hidden</private>" }],
        isError: true,
      },
    ],
    true,
    200,
  );
  assert.equal(results.length, 2);
  assert.equal(results[0]!.isError, false);
  assert.equal(results[0]!.text, "file content\n[image]");
  assert.equal(results[1]!.isError, true);
  assert.ok(results[1]!.text.includes("[private]"));
  assert.ok(!results[1]!.text.includes("hidden"));
});

test("projectFromCwd gives stable identity", () => {
  const p = projectFromCwd("/work/app/src");
  assert.equal(p.project, "/work/app/src");
  assert.equal(p.projectName, "src");
});

test("heuristicSummarize classifies bugfix and extracts files, facts, narrative", () => {
  const activity = buildTurnActivity({
    ...base,
    prompt: "Fix the sqlite locking bug in the database module",
    assistantMessage: assistant("I fixed the SQLITE_BUSY lock issue by enabling WAL mode and a busy timeout in src/db.ts.", [
      { id: "t1", name: "edit", arguments: { path: "src/db.ts" } },
      { id: "t2", name: "bash", arguments: { command: "npm test" } },
    ]),
    toolResults: [
      { role: "toolResult", toolCallId: "t1", toolName: "edit", content: [{ type: "text", text: "ok" }], isError: false },
      {
        role: "toolResult",
        toolCallId: "t2",
        toolName: "bash",
        content: [{ type: "text", text: "1 test failed: SQLITE_BUSY" }],
        isError: true,
      },
    ],
    redact: true,
    excludeTools: ["mem_search"],
  });
  const obs = heuristicSummarize(activity, true);
  assert.equal(obs.type, "bugfix");
  assert.ok(obs.title.length > 0 && obs.title.length <= 84);
  assert.deepEqual(obs.files_modified, ["src/db.ts"]);
  assert.ok(obs.facts!.includes("Modified src/db.ts"));
  assert.ok(obs.facts!.includes("Ran npm test"));
  assert.ok(obs.facts!.some((f) => f.startsWith("Error in bash:")));
  assert.ok(obs.narrative.includes("Task:"));
  assert.ok(obs.narrative.includes("Outcome:"));
  assert.ok(obs.narrative.includes("Files modified: src/db.ts"));
  assert.ok(obs.concepts!.includes("bugfix"));
  assert.ok(obs.concepts!.includes("sqlite"));
  assert.equal(obs.source, "auto");
  assert.equal(obs.summary_source, "heuristic");
});

test("heuristicSummarize classifies discovery, feature, decision and refactor", () => {
  const discovery = heuristicSummarize(
    buildTurnActivity({
      ...base,
      prompt: "Where is the configuration loaded?",
      assistantMessage: assistant("Found that configuration is loaded from ~/.pi/agent/config.json in config.ts.", [
        { id: "t1", name: "read", arguments: { path: "src/config.ts" } },
      ]),
      toolResults: [{ role: "toolResult", toolCallId: "t1", toolName: "read", content: [{ type: "text", text: "..." }], isError: false }],
    }),
  );
  assert.equal(discovery.type, "discovery");
  assert.deepEqual(discovery.files_read, ["src/config.ts"]);
  assert.deepEqual(discovery.files_modified, []);

  const feature = heuristicSummarize(
    buildTurnActivity({
      ...base,
      prompt: "Implement a viewer page with search",
      assistantMessage: assistant("Added the viewer page with HTML escaping in src/viewer.ts.", [
        { id: "t1", name: "write", arguments: { path: "src/viewer.ts" } },
      ]),
    }),
  );
  assert.equal(feature.type, "feature");
  assert.deepEqual(feature.files_modified, ["src/viewer.ts"]);

  const decision = heuristicSummarize(
    buildTurnActivity({
      ...base,
      prompt: "Should we use JSON files or a database?",
      assistantMessage: assistant("We decided to use SQLite with FTS5 instead of JSON files because of full-text search."),
    }),
  );
  assert.equal(decision.type, "decision");

  const refactor = heuristicSummarize(
    buildTurnActivity({
      ...base,
      prompt: "Refactor the database module",
      assistantMessage: assistant("Refactored the db module to simplify queries.", [{ id: "t1", name: "edit", arguments: { path: "src/db.ts" } }]),
    }),
  );
  assert.equal(refactor.type, "refactor");
});

test("heuristicSummarize fallback title and redaction", () => {
  const fakeUrlPass = ["pass", "word", "9876"].join("");
  const activity = buildTurnActivity({
    ...base,
    prompt: `Save <private>topsecret</private> with key ${["sk", "-", "q".repeat(24)].join("")}`,
    assistantMessage: assistant("Done.", [{ id: "t1", name: "bash", arguments: { command: `curl https://user:${fakeUrlPass}@example.com` } }]),
  });
  const obs = heuristicSummarize(activity, true);
  const serialized = JSON.stringify(obs);
  assert.ok(!serialized.includes("topsecret"));
  assert.ok(!serialized.includes("q".repeat(24)));
  assert.ok(!serialized.includes(fakeUrlPass));
  assert.ok(obs.narrative.includes("[private]"));
  assert.ok(obs.title.length > 0);
  const empty = heuristicSummarize(buildTurnActivity({ ...base, prompt: "", assistantMessage: assistant("") }));
  assert.equal(empty.title, "Session activity");
  assert.equal(empty.type, "discovery");
});

test("buildTurnActivity excludes configured tools", () => {
  const activity = buildTurnActivity({
    ...base,
    prompt: "recall",
    assistantMessage: assistant("used memory tool", [{ id: "t1", name: "mem_search", arguments: { query: "x" } }, { id: "t2", name: "read", arguments: { path: "a.ts" } }]),
    toolResults: [
      { role: "toolResult", toolCallId: "t1", toolName: "mem_search", content: [{ type: "text", text: "[]" }], isError: false },
      { role: "toolResult", toolCallId: "t2", toolName: "read", content: [{ type: "text", text: "hi" }], isError: false },
    ],
    excludeTools: ["mem_search"],
  });
  assert.deepEqual(activity.toolCalls.map((c) => c.name), ["read"]);
  assert.deepEqual(activity.toolResults.map((r) => r.toolName), ["read"]);
});

test("modelRefine parses model JSON and falls back safely", async () => {
  const activity = buildTurnActivity({
    ...base,
    prompt: "Fix the bug",
    assistantMessage: assistant("Fixed the issue in src/a.ts", [{ id: "t1", name: "edit", arguments: { path: "src/a.ts" } }]),
  });
  const heuristic = heuristicSummarize(activity, true);
  const modelRegistry = {
    complete: async () => ({
      role: "assistant",
      content: [
        {
          type: "text",
          text:
            "```json\n" +
            JSON.stringify({
              type: "bugfix",
              title: "Repaired the sampler crash",
              subtitle: "model subtitle",
              narrative: "The crash happened because of a null dereference in src/a.ts; guarded it.",
              facts: ["Guarded null in src/a.ts"],
              concepts: ["bugfix", "sampler"],
            }) +
            "\n```",
        },
      ],
    }),
  };
  const refined = await modelRefine(activity, heuristic, { modelRegistry, model: { id: "m" } });
  assert.ok(refined);
  assert.equal(refined!.title, "Repaired the sampler crash");
  assert.equal(refined!.summary_source, "model");
  assert.deepEqual(refined!.facts, ["Guarded null in src/a.ts"]);
  assert.equal(refined!.files_modified, undefined);

  const badJson = await modelRefine(activity, heuristic, {
    modelRegistry: { complete: async () => ({ role: "assistant", content: [{ type: "text", text: "not json at all" }] }) },
    model: { id: "m" },
  });
  assert.equal(badJson, null);

  const failing = await modelRefine(activity, heuristic, {
    modelRegistry: { complete: async () => Promise.reject(new Error("provider down")) },
    model: { id: "m" },
  });
  assert.equal(failing, null);

  assert.equal(await modelRefine(activity, heuristic, { modelRegistry: { complete: async () => ({}) }, model: null }), null);
});

test("buildSessionSummary and titleFromContent", () => {
  const obs = [
    {
      id: 1, session_id: "s", project: "/p", project_name: "p", prompt_number: 1, type: "bugfix" as const,
      title: "Fix A", subtitle: "", narrative: "", facts: [], concepts: [], files_read: [], files_modified: [],
      source: "auto" as const, summary_source: "heuristic" as const, created_at: 1, updated_at: 1, fingerprint: "x",
    },
    {
      id: 2, session_id: "s", project: "/p", project_name: "p", prompt_number: 2, type: "feature" as const,
      title: "Add B", subtitle: "", narrative: "", facts: [], concepts: [], files_read: [], files_modified: [],
      source: "auto" as const, summary_source: "heuristic" as const, created_at: 2, updated_at: 2, fingerprint: "y",
    },
  ];
  const summary = buildSessionSummary(obs);
  assert.ok(summary.includes("2 observations"));
  assert.ok(summary.includes("[bugfix] Fix A (#1)"));
  assert.equal(buildSessionSummary([]), "");
  assert.equal(titleFromContent("\n# Hello world\nmore"), "Hello world");
  assert.equal(titleFromContent("   "), "Manual note");
});
