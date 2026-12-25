import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultConfig } from "../src/config.ts";
import { MemoryStore } from "../src/db.ts";
import { buildContextBlock } from "../src/recall.ts";
import { consolidateObservations, modelIdentity } from "../src/summarize.ts";
import { renderIndexPage } from "../src/viewer.ts";

function makeStore(): MemoryStore {
  const store = new MemoryStore(":memory:");
  store.insertObservation({
    session_id: "s1",
    project: "/work/app",
    project_name: "app",
    prompt_number: 1,
    type: "decision",
    title: "Use SQLite for memory storage",
    narrative: "Chose node:sqlite with FTS5.",
    facts: ["No external database"],
    files_modified: ["src/db.ts"],
    created_at: 1000,
  });
  return store;
}

test("digest storage, latest id and replacement", () => {
  const store = makeStore();
  const obs = store.allObservations("/work/app");
  assert.equal(obs.length, 1);
  const latest = store.latestObservationId("/work/app");
  assert.equal(latest, obs[0]!.id);
  assert.equal(store.getDigest("/work/app"), null);

  const saved = store.setDigest("/work/app", "## Summary\n- Uses SQLite", 1, latest, "test/model", 2000);
  assert.equal(saved.observation_count, 1);
  const loaded = store.getDigest("/work/app")!;
  assert.equal(loaded.content, "## Summary\n- Uses SQLite");
  assert.equal(loaded.model, "test/model");
  assert.equal(loaded.updated_at, 2000);

  store.setDigest("/work/app", "## Updated", 2, latest, "test/model", 3000);
  assert.equal(store.getDigest("/work/app")!.content, "## Updated");
  assert.equal(store.getDigest("/work/app")!.observation_count, 2);
  assert.equal(store.deleteDigest("/work/app"), true);
  assert.equal(store.getDigest("/work/app"), null);
  store.close();
});

test("buildContextBlock injects the merged digest before the recent index", () => {
  const store = makeStore();
  const obs = store.allObservations("/work/app")[0]!;
  store.setDigest("/work/app", "## 核心结论\n- 使用 SQLite 存储", 1, obs.id, "test/model", 2000);
  const cfg = { ...defaultConfig(), maxContextObservations: 8, maxContextChars: 3000 };
  const block = buildContextBlock(store, "/work/app", cfg)!;
  assert.ok(block.includes("AI-merged memory digest (1 observation"));
  assert.ok(block.includes("使用 SQLite 存储"));
  assert.ok(block.indexOf("AI-merged memory digest") < block.indexOf("Recent observations index"));
  store.close();
});

test("consolidateObservations calls host model and sanitizes merged markdown", async () => {
  const store = makeStore();
  const obs = store.allObservations("/work/app");
  const calls: unknown[] = [];
  const runtime = {
    modelRegistry: {
      complete: async (_model: unknown, context: unknown) => {
        calls.push(context);
        return {
          role: "assistant",
          content: [{ type: "text", text: "## 核心结论\n- 使用 **SQLite** 持久化 <private>secret</private>" }],
        };
      },
    },
    model: { provider: "test", id: "fake-model" },
  };
  const digest = await consolidateObservations(obs, runtime);
  assert.equal(calls.length, 1);
  assert.ok(digest!.includes("## 核心结论"));
  assert.ok(digest!.includes("**SQLite**"));
  assert.ok(!digest!.includes("secret"));
  assert.equal(modelIdentity(runtime.model), "test/fake-model");
  assert.equal(modelIdentity(null), "");
  store.close();
});

test("consolidateObservations returns null for empty input or missing model", async () => {
  const runtime = { modelRegistry: { complete: async () => ({}) }, model: "x" };
  assert.equal(await consolidateObservations([], runtime), null);
  assert.equal(
    await consolidateObservations([{} as never], { modelRegistry: { complete: async () => ({}) }, model: null }),
    null,
  );
});

test("consolidateObservations reports the underlying failure reason", async () => {
  const obs = makeStore().allObservations("/work/app")[0]!;
  const errors: string[] = [];
  const failing = { modelRegistry: { complete: async () => { throw new Error("provider 503"); } }, model: "m" };
  assert.equal(
    await consolidateObservations([obs], failing, { onError: (r) => errors.push(r) }),
    null,
  );
  assert.equal(errors[0], "final merge: provider 503");

  errors.length = 0;
  const empty = { modelRegistry: { complete: async () => ({ content: [{ type: "text", text: "   " }] }) }, model: "m" };
  assert.equal(await consolidateObservations([obs], empty, { onError: (r) => errors.push(r) }), null);
  assert.equal(errors[0], "final merge: empty model response");
});

test("viewer renders merged digest safely", () => {
  const store = makeStore();
  const obs = store.allObservations("/work/app")[0]!;
  store.setDigest(
    "/work/app",
    "## 核心结论\n- 合并 <script>alert(1)</script> 与 **SQLite**",
    1,
    obs.id,
    "test/fake-model",
    2000,
  );
  const html = renderIndexPage(store);
  assert.ok(html.includes("Consolidated project memory"));
  assert.ok(html.includes("AI-merged from 1 observation"));
  assert.ok(html.includes("<strong>SQLite</strong>"));
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(!html.includes("<script>alert(1)</script>"));
  store.close();
});
