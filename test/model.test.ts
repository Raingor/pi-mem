import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultConfig } from "../src/config.ts";
import { MemoryStore } from "../src/db.ts";
import {
  modelChoices,
  modelSpec,
  resolveDigestModel,
  resolveModelSpec,
} from "../src/models.ts";
import { startViewer } from "../src/viewer.ts";

const fakeModels = [
  { provider: "magpie", id: "group/deepseek", name: "DeepSeek" },
  { provider: "magpie", id: "codex/gpt-6-sol", name: "GPT 6 Sol" },
];
const fakeRegistry = { getAvailable: () => fakeModels };

test("model helpers list models and resolve specs", () => {
  assert.equal(modelSpec(fakeModels[0]), "magpie/group/deepseek");
  const choices = modelChoices(fakeRegistry);
  assert.equal(choices.length, 2);
  assert.equal(choices[0]!.value, "magpie/codex/gpt-6-sol");
  assert.ok(choices[0]!.label!.includes("GPT 6 Sol"));
  assert.equal(resolveModelSpec(fakeRegistry, "magpie/group/deepseek"), fakeModels[0]);
  assert.equal(resolveModelSpec(fakeRegistry, "group/deepseek"), fakeModels[0]);
  assert.equal(resolveModelSpec(fakeRegistry, "nope/none"), null);
});

test("digest model defaults to Pi current model and supports overrides", () => {
  const current = fakeModels[0];
  assert.equal(resolveDigestModel(fakeRegistry, current, "").model, current);
  assert.equal(resolveDigestModel(fakeRegistry, null, "").error, "Pi current default model is unavailable");
  assert.equal(resolveDigestModel(fakeRegistry, current, "magpie/codex/gpt-6-sol").model, fakeModels[1]);
  assert.match(resolveDigestModel(fakeRegistry, current, "missing/model").error!, /not available/);
  const cfg = defaultConfig({ PI_MEM_DIR: "/tmp/pi-mem-model-test" } as NodeJS.ProcessEnv);
  assert.equal(cfg.digestModel, "");
});

test("viewer exposes and updates the AI merge model", async () => {
  const store = new MemoryStore(":memory:");
  let cfg = { ...defaultConfig({ PI_MEM_DIR: "/tmp/pi-mem-model-viewer-test" } as NodeJS.ProcessEnv) };
  const changes: string[] = [];
  let refreshes = 0;
  const handle = await startViewer(store, {
    port: 0,
    getConfig: () => cfg,
    models: modelChoices(fakeRegistry),
    currentModel: "magpie/group/deepseek",
    onModelChange: (spec) => {
      changes.push(spec);
      cfg = { ...cfg, digestModel: spec };
    },
    onDigestRefresh: () => {
      refreshes += 1;
      return { ok: true };
    },
  });
  try {
    const page = await (await fetch(handle.url + "/")).text();
    assert.ok(page.includes("保存模型"));
    assert.ok(page.includes("保存并重新合并"));
    assert.ok(page.includes("Pi 当前默认模型 (magpie/group/deepseek)"));

    const initial = (await (await fetch(handle.url + "/api/model")).json()) as {
      digestModel: string;
      currentModel: string;
      models: unknown[];
    };
    assert.equal(initial.digestModel, "");
    assert.equal(initial.currentModel, "magpie/group/deepseek");
    assert.equal(initial.models.length, 2);

    const apiRes = await fetch(handle.url + "/api/model", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "magpie/codex/gpt-6-sol" }),
    });
    assert.equal(apiRes.status, 200);
    const apiJson = (await apiRes.json()) as { ok: boolean; digestModel: string };
    assert.equal(apiJson.ok, true);
    assert.equal(apiJson.digestModel, "magpie/codex/gpt-6-sol");
    assert.deepEqual(changes, ["magpie/codex/gpt-6-sol"]);

    const page2 = await (await fetch(handle.url + "/")).text();
    assert.ok(page2.includes('data-value="magpie/codex/gpt-6-sol"'));
    assert.ok(page2.includes('is-selected'));
    assert.ok(page2.includes('<link rel="icon" type="image/svg+xml" href="/favicon.svg">'));

    const formRes = await fetch(handle.url + "/settings/model", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "digestModel=&refresh=1",
      redirect: "manual",
    });
    assert.equal(formRes.status, 303);
    assert.equal(formRes.headers.get("location"), "/?model=refreshed#digest");
    assert.equal(refreshes, 1);
    assert.deepEqual(changes, ["magpie/codex/gpt-6-sol", ""]);

    const bad = await fetch(handle.url + "/api/model", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "bad model with spaces" }),
    });
    assert.equal(bad.status, 400);

    const notice = await (await fetch(handle.url + "/?model=saved")).text();
    assert.ok(notice.includes("模型设置已保存"));
  } finally {
    await handle.close();
    store.close();
  }
});
