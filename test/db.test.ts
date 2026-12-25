import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { MemoryStore } from "../src/db.ts";

function makeStore(): MemoryStore {
  return new MemoryStore(":memory:");
}

function sample(store: MemoryStore, overrides: Record<string, unknown> = {}) {
  const now = Number(overrides.created_at ?? 1_700_000_000_000);
  return store.insertObservation({
    session_id: "sess-1",
    project: "/work/app",
    project_name: "app",
    prompt_number: 1,
    type: "bugfix",
    title: "Fixed SQLite WAL lock bug",
    narrative: "Task: fix locking\nOutcome: enabled WAL mode and busy timeout in src/db.ts",
    facts: ["Modified src/db.ts"],
    concepts: ["sqlite", "bugfix"],
    files_modified: ["src/db.ts"],
    ...overrides,
    created_at: now,
  });
}

test("sessions, prompts and stats", () => {
  const store = makeStore();
  store.upsertSession("s1", "/work/app", "app", "/work/app", 1000);
  store.insertPrompt("s1", "/work/app", 1, "first prompt", 1001);
  store.insertPrompt("s1", "/work/app", 2, "second prompt", 1002);
  store.insertPrompt("s1", "/work/app", 2, "duplicate ignored", 1003);
  const session = store.getSession("s1")!;
  assert.equal(session.prompt_count, 2);
  assert.equal(session.project_name, "app");
  assert.equal(store.countPrompts("s1"), 2);
  assert.equal(store.getLastPrompt("s1")!.prompt_number, 2);
  assert.equal(store.getLastPrompt("s1")!.text, "second prompt");
  store.setSessionSummary("s1", "summary");
  store.endSession("s1", 2000);
  const ended = store.getSession("s1")!;
  assert.equal(ended.summary, "summary");
  assert.equal(ended.ended_at, 2000);
  for (let i = 0; i < 3; i++) sample(store, { prompt_number: i + 1, created_at: 1000 + i });
  const stats = store.stats();
  assert.equal(stats.observations, 3);
  assert.equal(stats.sessions, 1);
  assert.equal(stats.prompts, 2);
  assert.equal(stats.projects, 1);
  assert.equal(stats.first_at, 1000);
  assert.equal(stats.last_at, 1002);
  store.close();
  assert.equal(store.isClosed, true);
});

test("insertObservation dedupes automatic fingerprints and keeps manual saves distinct", () => {
  const store = makeStore();
  const a = sample(store);
  assert.equal(a.inserted, true);
  const b = sample(store);
  assert.equal(b.inserted, false);
  assert.equal(b.id, a.id);
  const m1 = store.insertObservation({
    session_id: "manual",
    project: "/work/app",
    project_name: "app",
    prompt_number: 0,
    type: "note",
    title: "Manual note",
    narrative: "same content",
    source: "manual",
  });
  const m2 = store.insertObservation({
    session_id: "manual",
    project: "/work/app",
    project_name: "app",
    prompt_number: 0,
    type: "note",
    title: "Manual note",
    narrative: "same content",
    source: "manual",
  });
  assert.equal(m1.inserted, true);
  assert.equal(m2.inserted, true);
  assert.notEqual(m1.id, m2.id);
  store.close();
});

test("FTS search finds english tokens, prefixes and handles CJK fallback", () => {
  const store = makeStore();
  const a = sample(store, { created_at: 100 });
  const b = sample(store, {
    session_id: "sess-2",
    type: "feature",
    title: "实现记忆插件功能",
    narrative: "新增 pi-mem 搜索与注入能力",
    facts: [],
    concepts: ["memory"],
    files_modified: [],
    files_read: [],
    created_at: 200,
  });
  const c = sample(store, {
    session_id: "sess-3",
    type: "decision",
    title: "Chose SQLite for storage",
    narrative: "We decided to use SQLite instead of JSON files",
    facts: [],
    concepts: ["sqlite"],
    files_modified: [],
    created_at: 300,
  });
  assert.deepEqual(store.searchObservations({ query: "locking" }).map((o) => o.id), [a.id]);
  assert.deepEqual(store.searchObservations({ query: "lock" }).map((o) => o.id), [a.id]);
  const sqliteHits = store.searchObservations({ query: "SQLite" }).map((o) => o.id);
  assert.equal(sqliteHits.length, 2);
  assert.ok(sqliteHits.includes(a.id));
  assert.ok(sqliteHits.includes(c.id));
  assert.deepEqual(store.searchObservations({ query: "SQLite" }).map((o) => o.id).length, 2);
  // CJK substring falls back to LIKE.
  assert.deepEqual(store.searchObservations({ query: "记忆插件" }).map((o) => o.id), [b.id]);
  assert.deepEqual(store.searchObservations({ query: "搜索" }).map((o) => o.id), [b.id]);
});

test("search filters by project, type, session and time; empty query lists recent", () => {
  const store = makeStore();
  const a = sample(store, { created_at: 1000, type: "bugfix" });
  const b = sample(store, { created_at: 2000, project: "/other/proj", project_name: "proj", type: "feature", title: "Other project feature" });
  const c = sample(store, { created_at: 3000, type: "decision", title: "Chose approach", session_id: "sess-9" });
  assert.deepEqual(store.searchObservations({ project: "/work/app" }).map((o) => o.id), [c.id, a.id]);
  assert.deepEqual(store.searchObservations({ project: "/work/app", type: "bugfix" }).map((o) => o.id), [a.id]);
  assert.deepEqual(store.searchObservations({ sessionId: "sess-9" }).map((o) => o.id), [c.id]);
  assert.deepEqual(store.searchObservations({ sinceMs: 2500 }).map((o) => o.id), [c.id]);
  assert.deepEqual(store.searchObservations({ query: "SQLite", project: "/other/proj" }).map((o) => o.id), [b.id]);
  assert.deepEqual(store.searchObservations({ query: "no-such-token" }), []);
});

test("updateObservation reindexes FTS and delete removes it", () => {
  const store = makeStore();
  const a = sample(store);
  const updated = store.updateObservation(a.id, {
    title: "Refined title about zanzibar",
    narrative: "Updated narrative",
    summary_source: "model",
  })!;
  assert.equal(updated.title, "Refined title about zanzibar");
  assert.equal(updated.summary_source, "model");
  assert.equal(updated.fingerprint.length, 40);
  assert.deepEqual(store.searchObservations({ query: "zanzibar" }).map((o) => o.id), [a.id]);
  assert.equal(store.searchObservations({ query: "locking" }).length, 0);
  assert.equal(store.deleteObservation(a.id), true);
  assert.equal(store.deleteObservation(a.id), false);
  assert.equal(store.getObservation(a.id), null);
  assert.equal(store.check().ok, true);
  store.close();
});

test("timelineAround and findNearestObservation", () => {
  const store = makeStore();
  const ids = [100, 200, 300, 400, 500].map((t) =>
    sample(store, { created_at: t, prompt_number: t, title: `obs ${t}`, narrative: `at ${t}` }).id,
  );
  const anchor = store.getObservation(ids[2]!)!;
  const slice = store.timelineAround("/work/app", anchor, 2, 1);
  assert.deepEqual(slice.before.map((o) => o.created_at), [100, 200]);
  assert.equal(slice.anchor.id, anchor.id);
  assert.deepEqual(slice.after.map((o) => o.created_at), [400]);
  assert.equal(store.findNearestObservation("/work/app", 360)!.created_at, 400);
  assert.equal(store.findNearestObservation("/work/app", 10)!.created_at, 100);
  assert.equal(store.getSessionFirstObservation("sess-1")!.created_at, 100);
  assert.equal(store.getSessionObservations("sess-1").length, 5);
  store.close();
});

test("export and import round-trip with dedupe", () => {
  const store = makeStore();
  sample(store, { created_at: 100 });
  sample(store, { created_at: 200, title: "Second observation", prompt_number: 2 });
  store.upsertSession("sess-1", "/work/app", "app", "/work/app", 50);
  const payload = store.exportData();
  assert.equal(payload.format, "pi-mem-export");
  assert.equal(payload.observations.length, 2);
  assert.equal(payload.sessions.length, 1);

  const other = makeStore();
  const res = other.importData(JSON.parse(JSON.stringify(payload)));
  assert.equal(res.observations, 2);
  assert.equal(res.skipped, 0);
  assert.equal(res.sessions, 1);
  assert.equal(other.stats().observations, 2);
  assert.equal(other.getObservation(1)!.created_at, 100);
  const res2 = other.importData(payload);
  assert.equal(res2.observations, 0);
  assert.equal(res2.skipped, 2);
  assert.throws(() => other.importData({ format: "wrong" }), /Not a pi-mem export/);
  other.close();
  store.close();
});

test("persistent database file, rebuildFts and corruption check", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-mem-db-"));
  const dbPath = path.join(dir, "nested", "memory.db");
  const store = new MemoryStore(dbPath);
  const a = sample(store);
  assert.equal(fs.existsSync(dbPath), true);
  assert.equal(store.rebuildFts(), 1);
  assert.deepEqual(store.searchObservations({ query: "locking" }).map((o) => o.id), [a.id]);
  assert.deepEqual(store.check(), { ok: true, issues: [] });
  store.close();

  const reopened = new MemoryStore(dbPath);
  assert.equal(reopened.getObservation(a.id)!.title, "Fixed SQLite WAL lock bug");
  assert.equal(reopened.listProjects().length, 1);
  reopened.close();
});
