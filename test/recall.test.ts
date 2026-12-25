import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { defaultConfig } from "../src/config.ts";
import { MemoryStore } from "../src/db.ts";
import {
  buildContextBlock,
  escapeCell,
  formatObservationDetail,
  formatObservationList,
  parseSince,
  runSearch,
  runTimeline,
  saveManualObservation,
} from "../src/recall.ts";

const PROJECT = "/work/app";
const OTHER = "/work/other";

function cfg(overrides: Record<string, unknown> = {}) {
  return { ...defaultConfig({ PI_MEM_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "pi-mem-recall-")) } as NodeJS.ProcessEnv), ...overrides };
}

function seed(store: MemoryStore) {
  const mk = (i: number, overrides: Record<string, unknown> = {}) =>
    store.insertObservation({
      session_id: "sess-a",
      project: PROJECT,
      project_name: "app",
      prompt_number: i,
      type: "bugfix",
      title: `Observation ${i}`,
      subtitle: `sub ${i}`,
      narrative: `narrative ${i} about sqlite and caching`,
      facts: [`fact ${i}`],
      concepts: ["sqlite"],
      files_modified: [`src/file${i}.ts`],
      created_at: 1_700_000_000_000 + i * 1000,
      ...overrides,
    }).id;
  const ids = [mk(1), mk(2), mk(3, { type: "feature", title: "Observation 3" }), mk(4), mk(5)];
  const otherId = mk(9, { project: OTHER, project_name: "other", title: "Other project obs", session_id: "sess-other" });
  return { ids, otherId };
}

test("parseSince handles relative, epoch and ISO values", () => {
  const now = 1_700_000_000_000;
  assert.equal(parseSince("10m", now), now - 600_000);
  assert.equal(parseSince("2h", now), now - 7_200_000);
  assert.equal(parseSince("3d", now), now - 259_200_000);
  assert.equal(parseSince("1w", now), now - 604_800_000);
  assert.equal(parseSince("1700000000", now), 1_700_000_000_000);
  assert.equal(parseSince("2026-01-01", now), Date.parse("2026-01-01"));
  assert.equal(parseSince("not-a-date", now), undefined);
  assert.equal(parseSince("", now), undefined);
  assert.equal(parseSince(undefined, now), undefined);
});

test("buildContextBlock returns null when empty and respects limits", () => {
  const store = new MemoryStore(":memory:");
  const config = cfg({ maxContextObservations: 2, maxContextChars: 2000 });
  assert.equal(buildContextBlock(store, PROJECT, config), null);

  seed(store);
  const block = buildContextBlock(store, PROJECT, config)!;
  assert.ok(block.includes("pi-mem persistent memory"));
  assert.ok(block.includes("5 observation"));
  assert.ok(block.includes("#5 [bugfix] Observation 5"));
  assert.ok(block.includes("#4 [bugfix] Observation 4"));
  assert.ok(!block.includes("#1 [bugfix] Observation 1"));
  assert.ok(block.includes("older observation"));
  assert.ok(block.includes("mem_search"));
  assert.ok(block.length <= config.maxContextChars);

  const tight = cfg({ maxContextObservations: 5, maxContextChars: 260 });
  const small = buildContextBlock(store, PROJECT, tight)!;
  assert.ok(small.length <= 260);
  assert.ok(small.includes("#5"));

  const none = cfg({ maxContextObservations: 0 });
  assert.equal(buildContextBlock(store, PROJECT, none), null);
  store.close();
});

test("runSearch formats markdown results, filters and empty states", () => {
  const store = new MemoryStore(":memory:");
  const { ids } = seed(store);
  const config = cfg({ searchLimit: 10 });
  const res = runSearch(store, { query: "sqlite" }, PROJECT, config);
  assert.equal(res.details.count, 5);
  assert.equal(res.details.project, PROJECT);
  assert.ok(res.text.includes("pi-mem search"));
  assert.ok(res.text.includes("| #"));
  assert.ok(res.text.includes("mem_get_observations"));
  assert.ok(res.text.includes("Observation 1"));

  const all = runSearch(store, { query: "Other project", scope: "all" }, PROJECT, config);
  assert.equal(all.details.count, 1);
  assert.ok(all.text.includes("Other project obs"));

  const typed = runSearch(store, { query: "sqlite", type: "feature" }, PROJECT, config);
  assert.deepEqual(typed.details.ids, [ids[2]]);

  const limited = runSearch(store, { query: "sqlite", limit: 2 }, PROJECT, config);
  assert.equal(limited.details.count, 2);

  const since = runSearch(store, { query: "sqlite", since: "2030-01-01" }, PROJECT, config);
  assert.equal(since.details.count, 0);
  assert.ok(since.text.includes("No pi-mem observations found"));

  const session = runSearch(store, { sessionId: "sess-other", scope: "all" }, PROJECT, config);
  assert.deepEqual(session.details.ids, all.details.ids);
  store.close();
});

test("runTimeline supports id, session, ISO date and query anchors", () => {
  const store = new MemoryStore(":memory:");
  const { ids, otherId } = seed(store);
  const config = cfg({ timelineDepth: 1 });

  const byId = runTimeline(store, { anchor: ids[2]! }, PROJECT, config);
  assert.equal(byId.details.anchorId, ids[2]);
  assert.deepEqual(byId.details.ids, [ids[1], ids[2], ids[3]]);
  assert.ok(byId.text.includes("▶ | #"));
  assert.ok(byId.text.includes("1 before, 1 after"));

  const byStringId = runTimeline(store, { anchor: String(ids[0]) }, PROJECT, config);
  assert.deepEqual(byStringId.details.ids, [ids[0], ids[1]]);

  const bySession = runTimeline(store, { anchor: "Ssess-a" }, PROJECT, config);
  assert.equal(bySession.details.anchorId, ids[0]);

  const byQuery = runTimeline(store, { query: "Observation 4" }, PROJECT, config);
  assert.equal(byQuery.details.anchorId, ids[3]);

  const byDate = runTimeline(store, { anchor: new Date(1_700_000_002_900).toISOString() }, PROJECT, config);
  assert.equal(byDate.details.anchorId, ids[2]);

  const crossProject = runTimeline(store, { anchor: otherId }, PROJECT, config);
  assert.equal(crossProject.details.anchorId, otherId);
  assert.ok(crossProject.text.includes("belongs to another project"));

  const missing = runTimeline(store, { anchor: 99999 }, PROJECT, config);
  assert.ok(missing.text.includes("not found"));

  const badAnchor = runTimeline(store, { anchor: "nonsense" }, PROJECT, config);
  assert.ok(badAnchor.text.includes("invalid anchor"));

  const noAnchor = runTimeline(store, {}, PROJECT, config);
  assert.ok(noAnchor.text.includes("provide an anchor"));

  const allScope = runTimeline(store, { anchor: otherId, scope: "all" }, PROJECT, config);
  assert.equal(allScope.details.anchorId, otherId);
  assert.ok(!allScope.text.includes("another project"));
  store.close();
});

test("saveManualObservation stores sanitized manual record with unique ids", () => {
  const store = new MemoryStore(":memory:");
  const res = saveManualObservation(store, {
    title: "  User preference  ",
    content: "Always use <private>secret</private> Chinese replies. password: " + ["hunter", "2pass"].join(""),
    type: "decision",
    facts: ["prefers Chinese"],
    concepts: ["preference"],
    files_modified: ["src/a.ts"],
    project: PROJECT,
    projectName: "app",
  });
  assert.equal(res.inserted, true);
  assert.equal(res.observation.title, "User preference");
  assert.equal(res.observation.type, "decision");
  assert.equal(res.observation.source, "manual");
  assert.equal(res.observation.summary_source, "manual");
  assert.ok(!res.observation.narrative.includes("secret"));
  assert.ok(!res.observation.narrative.includes(["hunter", "2pass"].join("")));
  assert.ok(res.observation.narrative.includes("[REDACTED]"));
  const second = saveManualObservation(store, {
    content: "duplicate content",
    project: PROJECT,
    projectName: "app",
  });
  const third = saveManualObservation(store, {
    content: "duplicate content",
    project: PROJECT,
    projectName: "app",
  });
  assert.notEqual(second.observation.id, third.observation.id);
  const invalidType = saveManualObservation(store, { content: "x", type: "bogus", project: PROJECT, projectName: "app" });
  assert.equal(invalidType.observation.type, "note");
  store.close();
});

test("formatting helpers escape markdown cells and render details", () => {
  assert.equal(escapeCell("a|b\nc"), "a\\|b c");
  assert.equal(escapeCell("x".repeat(20), 10), "xxxxxxxxx…");
  const store = new MemoryStore(":memory:");
  const { ids } = seed(store);
  const obs = store.getObservation(ids[0]!)!;
  const detail = formatObservationDetail(obs);
  assert.ok(detail.includes("#" + obs.id));
  assert.ok(detail.includes("Facts:"));
  assert.ok(detail.includes("Files modified: src/file1.ts"));
  assert.ok(detail.includes("Concepts: sqlite"));
  const list = formatObservationList([obs], "Heading");
  assert.ok(list.includes("Heading"));
  assert.ok(list.includes("src/file1.ts"));
  assert.equal(formatObservationList([], "Heading"), "Heading\n(no observations)");
  store.close();
});
