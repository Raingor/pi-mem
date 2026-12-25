import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryStore } from "../src/db.ts";
import { escapeHtml, startViewer } from "../src/viewer.ts";

function seedViewerStore(): MemoryStore {
  const store = new MemoryStore(":memory:");
  store.insertObservation({
    session_id: "sess-1",
    project: "/work/app",
    project_name: "app",
    prompt_number: 1,
    type: "bugfix",
    title: "<script>alert(1)</script> Fixed XSS",
    subtitle: "a & b",
    narrative: "Narrative with <b>markup</b> & sqlite details",
    facts: ["Fact <img src=x onerror=alert(1)>"],
    concepts: ["sqlite"],
    files_modified: ["src/a.ts"],
    created_at: 1_700_000_000_000,
  });
  store.insertObservation({
    session_id: "sess-2",
    project: "/work/other",
    project_name: "other",
    prompt_number: 1,
    type: "feature",
    title: "Other project feature",
    narrative: "unrelated feature",
    created_at: 1_700_000_100_000,
  });
  return store;
}

test("escapeHtml escapes all HTML metacharacters", () => {
  assert.equal(escapeHtml(`<a href="x" data-y='z'>&</a>`), "&lt;a href=&quot;x&quot; data-y=&#39;z&#39;&gt;&amp;&lt;/a&gt;");
  assert.equal(escapeHtml(null), "");
});

test("viewer serves escaped HTML, search, detail and JSON API on loopback", async () => {
  const store = seedViewerStore();
  const handle = await startViewer(store, { port: 0 });
  try {
    assert.match(handle.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    const indexRes = await fetch(handle.url + "/");
    assert.equal(indexRes.status, 200);
    assert.match(indexRes.headers.get("content-type") ?? "", /text\/html/);
    assert.equal(indexRes.headers.get("x-content-type-options"), "nosniff");
    const html = await indexRes.text();
    assert.ok(html.includes("pi-mem memory viewer"));
    assert.ok(!html.includes("<script>alert(1)</script>"));
    assert.ok(!html.includes("#observations"));
    assert.ok(!html.includes("#projects"));
    assert.ok(html.includes('href="/observations"'));
    assert.ok(html.includes('href="/projects"'));
    assert.ok(html.includes('href="/api"'));

    const obsRes = await fetch(handle.url + "/observations");
    assert.equal(obsRes.status, 200);
    assert.match(obsRes.headers.get("content-type") ?? "", /text\/html/);
    const obsHtml = await obsRes.text();
    assert.ok(obsHtml.includes("&lt;script&gt;alert(1)&lt;/script&gt; Fixed XSS"));
    assert.ok(!obsHtml.includes("<script>alert(1)</script>"));
    assert.ok(obsHtml.includes("Other project feature"));
    assert.ok(obsHtml.includes('href="/observations" aria-current="page"'));

    const searchRes = await fetch(handle.url + "/observations?q=sqlite");
    const searchHtml = await searchRes.text();
    assert.ok(searchHtml.includes("Fixed XSS"));
    assert.ok(!searchHtml.includes("Other project feature"));

    const projectRes = await fetch(handle.url + "/observations?project=" + encodeURIComponent("/work/other"));
    const projectHtml = await projectRes.text();
    assert.ok(projectHtml.includes("Other project feature"));
    assert.ok(!projectHtml.includes("Fixed XSS"));

    // Legacy query links on / redirect to the Observations page.
    const legacySearch = await fetch(handle.url + "/?q=sqlite", { redirect: "manual" });
    assert.equal(legacySearch.status, 303);
    assert.equal(legacySearch.headers.get("location"), "/observations?q=sqlite");
    const legacyProject = await fetch(handle.url + "/?project=" + encodeURIComponent("/work/other"), { redirect: "manual" });
    assert.equal(legacyProject.status, 303);
    assert.equal(legacyProject.headers.get("location"), "/observations?project=%2Fwork%2Fother");

    const projectsRes = await fetch(handle.url + "/projects");
    assert.equal(projectsRes.status, 200);
    const projectsHtml = await projectsRes.text();
    assert.ok(projectsHtml.includes("Browse memory by project"));
    assert.ok(projectsHtml.includes('href="/projects" aria-current="page"'));
    assert.ok(projectsHtml.includes("/observations?project=%2Fwork%2Fapp"));
    assert.ok(projectsHtml.includes("/observations?project=%2Fwork%2Fother"));

    const apiPageRes = await fetch(handle.url + "/api");
    assert.equal(apiPageRes.status, 200);
    const apiPageHtml = await apiPageRes.text();
    assert.ok(apiPageHtml.includes("JSON API"));
    assert.ok(apiPageHtml.includes('href="/api" aria-current="page"'));
    assert.ok(apiPageHtml.includes("/api/observations"));

    const detailRes = await fetch(handle.url + "/observation/1");
    assert.equal(detailRes.status, 200);
    const detailHtml = await detailRes.text();
    assert.ok(detailHtml.includes("Fact &lt;img src=x onerror=alert(1)&gt;"));
    assert.ok(!detailHtml.includes("<img src=x"));
    assert.ok(detailHtml.includes("Narrative with &lt;b&gt;markup&lt;/b&gt; &amp; sqlite details"));
    assert.ok(detailHtml.includes('href="/observations"'));

    const missingDetail = await fetch(handle.url + "/observation/999");
    assert.equal(missingDetail.status, 404);

    const apiRes = await fetch(handle.url + "/api/observations?q=sqlite");
    assert.equal(apiRes.status, 200);
    const apiJson = (await apiRes.json()) as { format: string; observations: Array<{ id: number; title: string }> };
    assert.equal(apiJson.format, "pi-mem-viewer");
    assert.equal(apiJson.observations.length, 1);
    assert.equal(apiJson.observations[0]!.id, 1);

    const apiOne = await fetch(handle.url + "/api/observations/2");
    assert.equal(apiOne.status, 200);
    const apiOneJson = (await apiOne.json()) as { id: number; title: string };
    assert.equal(apiOneJson.id, 2);
    assert.equal(apiOneJson.title, "Other project feature");

    const apiMissing = await fetch(handle.url + "/api/observations/999");
    assert.equal(apiMissing.status, 404);

    const notFound = await fetch(handle.url + "/nope");
    assert.equal(notFound.status, 404);

    const post = await fetch(handle.url + "/", { method: "POST" });
    assert.equal(post.status, 405);

    const head = await fetch(handle.url + "/", { method: "HEAD" });
    assert.equal(head.status, 200);
  } finally {
    await handle.close();
    store.close();
  }
});

test("viewer reports port conflicts", async () => {
  const store = seedViewerStore();
  const first = await startViewer(store, { port: 0 });
  try {
    await assert.rejects(() => startViewer(store, { port: first.port }), /EADDRINUSE/);
  } finally {
    await first.close();
    store.close();
  }
});
