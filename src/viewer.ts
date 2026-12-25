import http from "node:http";
import type { AddressInfo } from "node:net";
import { loadConfig, writeConfigPatch, type PiMemConfig } from "./config.ts";
import type { MemoryStore } from "./db.ts";
import { modelSpec, readModelCache, type ModelChoice } from "./models.ts";
import type { MemoryDigest, Observation, PromptRecord } from "./types.ts";

export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const pad = (n: number) => String(n).padStart(2, "0");

/** Local-timezone formatting for the viewer (recall.ts formatTime stays UTC for CLI tools). */
function localTime(ms: number | null | undefined): string {
  if (!ms) return "—";
  try {
    const d = new Date(ms);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  } catch {
    return "—";
  }
}

function localDate(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function dateRange(spec: string, now = Date.now()): { sinceMs?: number; untilMs?: number } {
  if (!spec) return {};
  const today = new Date(now);
  const dayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
  if (spec === "today") return { sinceMs: dayStart, untilMs: now };
  if (spec === "7d") return { sinceMs: now - 7 * 86400_000, untilMs: now };
  if (spec === "30d") return { sinceMs: now - 30 * 86400_000, untilMs: now };
  if (/^\d{4}-\d{2}-\d{2}$/.test(spec)) {
    const [y, m, d] = spec.split("-").map(Number);
    const start = new Date(y!, m! - 1, d!).getTime();
    if (Number.isFinite(start)) return { sinceMs: start, untilMs: start + 86400_000 - 1 };
  }
  return {};
}

const PAGE_STYLE = `
  :root {
    --red:#eb1600; --red-soft:#fff1ef; --red-dark:#c91200;
    --bg:#ffffff; --side:#fafafa; --line:#e5e7eb; --line-soft:#f0f1f3;
    --ink:#1f2328; --muted:#616a75; --subtle:#8c959f; --hover:#f6f8fa;
    --blue:#0969da; --green:#1a7f37; --amber:#9a6700; --violet:#8250df;
    --mono:"SFMono-Regular",Consolas,"Liberation Mono",Menlo,monospace;
    --sans:-apple-system,BlinkMacSystemFont,"Segoe UI","Noto Sans CJK HK","PingFang HK",sans-serif;
  }
  * { box-sizing:border-box; }
  html,body { margin:0; padding:0; background:var(--bg); color:var(--ink); font:13px/1.5 var(--sans); }
  a { color:var(--blue); text-decoration:none; }
  a:hover { text-decoration:underline; }
  button,input,select { font:inherit; }
  button:focus-visible,input:focus-visible,select:focus-visible,a:focus-visible,summary:focus-visible { outline:2px solid var(--red); outline-offset:1px; }
  .mono { font-family:var(--mono); }
  .muted { color:var(--muted); }
  .subtle { color:var(--subtle); }
  .nowrap { white-space:nowrap; }
  .app { display:flex; min-height:100vh; }

  /* Fixed left sidebar */
  .sidebar { width:236px; flex:none; position:sticky; top:0; height:100vh; border-right:1px solid var(--line); background:var(--side); display:flex; flex-direction:column; overflow-y:auto; }
  .side-brand { display:flex; align-items:center; gap:9px; height:48px; padding:0 14px; border-bottom:1px solid var(--line); }
  .side-brand .brand-name { font:600 13px/20px var(--sans); letter-spacing:-0.01em; color:var(--ink); white-space:nowrap; }
  .side-brand .brand-name b { color:var(--red); }
  .side-meta { padding:8px 14px 4px; font:10px/16px var(--mono); letter-spacing:.06em; color:var(--subtle); text-transform:uppercase; }
  .nav-section { padding:2px 8px 12px; }
  .nav-item { display:flex; align-items:center; gap:8px; min-height:30px; padding:5px 8px; border-radius:5px; color:var(--ink); font-size:13px; }
  .nav-item:hover { background:var(--hover); text-decoration:none; }
  .nav-item.active { background:var(--red-soft); color:var(--red); font-weight:600; }
  .nav-item svg { flex:none; width:15px; height:15px; opacity:.78; }
  .nav-item.active svg { opacity:1; }
  .nav-item .count { margin-left:auto; font:11px/16px var(--mono); color:var(--subtle); }
  .nav-item.active .count { color:var(--red); }
  .side-heading { display:flex; align-items:center; justify-content:space-between; padding:10px 14px 4px; border-top:1px solid var(--line); font:10px/16px var(--mono); letter-spacing:.06em; color:var(--subtle); text-transform:uppercase; }
  .side-projects { padding:2px 8px 16px; }
  .proj-item { display:flex; align-items:baseline; gap:6px; min-height:26px; padding:4px 8px; border-radius:5px; color:var(--ink); font-size:12px; }
  .proj-item:hover { background:var(--hover); text-decoration:none; }
  .proj-item.active { background:var(--red-soft); color:var(--red); font-weight:600; }
  .proj-item .proj-name { flex:none; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .proj-item .proj-sub { font:10px/14px var(--mono); color:var(--subtle); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; min-width:0; }
  .proj-item .count { margin-left:auto; flex:none; font:11px/16px var(--mono); color:var(--subtle); }
  .side-foot { margin-top:auto; padding:10px 14px; border-top:1px solid var(--line); font:10px/16px var(--mono); color:var(--subtle); }

  /* Main area */
  .main { flex:1; min-width:0; display:flex; flex-direction:column; }
  .topbar { height:48px; flex:none; position:sticky; top:0; z-index:10; background:rgba(255,255,255,.96); backdrop-filter:blur(6px); border-bottom:1px solid var(--line); display:flex; align-items:center; gap:12px; padding:0 22px; }
  .topbar h1 { margin:0; font:600 14px/20px var(--sans); letter-spacing:-0.01em; }
  .topbar .crumb { color:var(--subtle); }
  .topbar .spacer { flex:1; }
  .topbar .meta { font:11px/16px var(--mono); color:var(--subtle); }
  .content { padding:18px 22px 48px; max-width:1600px; width:100%; }
  .section-title { margin:22px 0 8px; font:600 13px/20px var(--sans); display:flex; align-items:center; gap:8px; }
  .section-title:first-child { margin-top:0; }
  .section-title .badge { font:11px/16px var(--mono); color:var(--muted); font-weight:400; }
  .hint { font-size:12px; color:var(--muted); margin:0 0 14px; }
  .hint b { color:var(--ink); font-weight:600; }
  .hint .dot { display:inline-block; width:6px; height:6px; border-radius:50%; background:var(--red); margin-right:6px; vertical-align:middle; }

  /* Compact KPI cards */
  .kpi-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(150px,1fr)); gap:1px; background:var(--line); border:1px solid var(--line); border-radius:6px; overflow:hidden; }
  .kpi { background:#fff; padding:12px 14px; }
  .kpi-label { font:10px/16px var(--mono); text-transform:uppercase; letter-spacing:.05em; color:var(--muted); }
  .kpi-value { font:600 22px/1.3 var(--mono); margin-top:4px; color:var(--ink); }
  .kpi-sub { font:11px/16px var(--sans); color:var(--subtle); margin-top:2px; }

  /* Two-column panels */
  .panel-grid { display:grid; grid-template-columns:minmax(0,1.2fr) minmax(0,1fr); gap:16px; align-items:start; }
  @media (max-width:960px) { .panel-grid { grid-template-columns:minmax(0,1fr); } }
  .panel { border:1px solid var(--line); border-radius:6px; background:#fff; overflow:hidden; }
  .panel-head { padding:8px 12px; border-bottom:1px solid var(--line); background:var(--side); font:600 12px/18px var(--sans); display:flex; align-items:center; gap:8px; }
  .panel-head .count { margin-left:auto; font:11px/16px var(--mono); color:var(--subtle); font-weight:400; }
  .panel-body { padding:10px 12px; }
  .dist-row { display:grid; grid-template-columns:minmax(90px,1fr) 56px minmax(60px,2fr); align-items:center; gap:10px; padding:5px 0; font-size:12px; }
  .dist-row .dist-name { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .dist-row .dist-num { text-align:right; font:11px/16px var(--mono); color:var(--muted); }
  .dist-bar { height:6px; background:var(--line-soft); border-radius:3px; overflow:hidden; }
  .dist-bar span { display:block; height:100%; background:var(--red); border-radius:3px; }
  .digest-row { padding:7px 0; border-bottom:1px solid var(--line-soft); font-size:12px; }
  .digest-row:last-child { border-bottom:0; }
  .digest-row .d-top { display:flex; align-items:center; flex-wrap:wrap; gap:6px; }
  .digest-row .d-name { font-weight:600; white-space:nowrap; flex:none; }
  .digest-row .d-meta { font:11px/16px var(--mono); color:var(--subtle); margin-top:2px; }
  .digest-row .d-body { margin-top:6px; color:var(--muted); font-size:11px; }
  .digest-row details summary { cursor:pointer; color:var(--muted); font-size:11px; user-select:none; }
  .digest-row details summary:hover { color:var(--red); }
  .pill { display:inline-flex; align-items:center; padding:1px 6px; border:1px solid var(--line); border-radius:10px; font:10px/15px var(--mono); color:var(--muted); }
  .pill.red { border-color:#f6c9c3; background:var(--red-soft); color:var(--red); }
  .pill.green { border-color:#c8e6d0; background:#f0faf3; color:var(--green); }

  /* Single-line filter bar */
  .filter-bar { display:flex; align-items:center; gap:6px; flex-wrap:nowrap; margin-bottom:12px; }
  .filter-bar .field { height:30px; padding:0 8px; border:1px solid #d0d7de; border-radius:5px; background:#fff; color:var(--ink); font-size:12px; min-width:0; }
  .filter-bar .field:focus { border-color:var(--red); outline:none; }
  .filter-bar .q { flex:1 1 200px; max-width:340px; }
  .filter-bar .project { flex:0 1 170px; }
  .filter-bar .date, .filter-bar .type, .filter-bar .source { flex:0 0 auto; }
  .btn { height:30px; padding:0 12px; border:1px solid #d0d7de; border-radius:5px; background:#fff; color:var(--ink); font-size:12px; cursor:pointer; white-space:nowrap; }
  .btn:hover { background:var(--hover); text-decoration:none; }
  .btn-primary { background:var(--red); border-color:var(--red); color:#fff; }
  .btn-primary:hover { background:var(--red-dark); }

  /* Dense grid table */
  .table-wrap { border:1px solid var(--line); border-radius:6px; overflow:auto; }
  table.grid { width:100%; border-collapse:collapse; table-layout:fixed; }
  table.grid th { background:var(--side); text-align:left; padding:7px 10px; border-bottom:1px solid var(--line); font:10px/16px var(--mono); text-transform:uppercase; letter-spacing:.04em; color:var(--muted); }
  table.grid td { padding:7px 10px; border-bottom:1px solid var(--line-soft); vertical-align:top; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  table.grid tbody tr:last-child td { border-bottom:0; }
  table.grid tbody tr.data-row { cursor:pointer; }
  table.grid tbody tr.data-row:hover { background:var(--hover); }
  table.grid tbody tr.group-row { background:#fcfcfd; }
  table.grid tbody tr.group-row:hover { background:var(--hover); }
  table.grid tbody tr.child-row { background:#fbfcfd; }
  table.grid tbody tr.child-row:hover { background:var(--hover); }
  .col-id { width:66px; }
  .col-type { width:96px; }
  .col-title { width:auto; }
  .col-time { width:116px; }
  .col-project { width:148px; }
  .col-source { width:74px; }
  .col-open { width:46px; }
  .title-cell { display:flex; align-items:baseline; gap:7px; min-width:0; }
  .title-cell .t { font-weight:600; color:var(--ink); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .title-cell .s { color:var(--muted); font-size:11px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .group-toggle { display:inline-flex; align-items:center; gap:5px; padding:0; border:0; background:none; color:var(--ink); font:600 12px/18px var(--sans); cursor:pointer; text-align:left; }
  .group-toggle .chev { display:inline-block; width:10px; color:var(--subtle); font:10px var(--mono); }
  .group-count { font:11px/16px var(--mono); color:var(--red); background:var(--red-soft); border-radius:9px; padding:0 6px; }
  .child-indent { padding-left:22px; }
  .type-tag { display:inline-block; padding:1px 6px; border-radius:4px; font:10px/16px var(--mono); border:1px solid var(--line); color:var(--muted); }
  .type-tag.decision { color:var(--violet); border-color:#e3d5fa; background:#faf6ff; }
  .type-tag.bugfix { color:var(--red); border-color:#f6c9c3; background:var(--red-soft); }
  .type-tag.feature { color:var(--green); border-color:#c8e6d0; background:#f3fbf5; }
  .type-tag.security_alert { color:#b35900; border-color:#f3d6b3; background:#fff8ef; }
  .empty { padding:28px; text-align:center; color:var(--muted); font-size:12px; }

  /* Detail drawer */
  .drawer-mask { position:fixed; inset:0; background:rgba(15,23,42,.28); z-index:30; display:none; }
  .drawer { position:fixed; right:0; top:0; bottom:0; width:min(520px,100vw); background:#fff; border-left:1px solid var(--line); box-shadow:-8px 0 30px rgba(15,23,42,.08); z-index:40; display:flex; flex-direction:column; transform:translateX(102%); transition:transform .15s ease; }
  .drawer.open { transform:translateX(0); }
  .drawer-top { height:48px; flex:none; padding:0 16px; border-bottom:1px solid var(--line); display:flex; align-items:center; gap:10px; background:var(--side); }
  .drawer-top .d-label { font:11px/16px var(--mono); color:var(--muted); }
  .drawer-top .spacer { flex:1; }
  .drawer-close { width:28px; height:28px; border:1px solid var(--line); border-radius:5px; background:#fff; color:var(--ink); cursor:pointer; font-size:15px; line-height:1; }
  .drawer-body { padding:16px 18px 40px; overflow-y:auto; flex:1; }
  .drawer-title { margin:0 0 8px; font:600 16px/22px var(--sans); letter-spacing:-0.01em; word-break:break-word; }
  .drawer-sub { margin:0 0 12px; font-size:12px; color:var(--muted); }
  .drawer-meta { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:6px 12px; padding:10px 12px; border:1px solid var(--line); border-radius:5px; background:var(--side); font-size:11px; margin-bottom:16px; }
  .drawer-meta div { min-width:0; }
  .drawer-meta dt { color:var(--subtle); font:10px/15px var(--mono); text-transform:uppercase; }
  .drawer-meta dd { margin:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .d-block { margin-bottom:16px; }
  .d-block h3 { margin:0 0 6px; font:600 11px/16px var(--mono); text-transform:uppercase; letter-spacing:.05em; color:var(--muted); display:flex; align-items:center; gap:6px; }
  .d-block h3 .kind { font:10px/14px var(--sans); text-transform:none; letter-spacing:0; color:var(--red); }
  .d-text { margin:0; padding:10px 12px; border:1px solid var(--line); border-radius:5px; white-space:pre-wrap; word-break:break-word; font-size:12px; line-height:1.6; }
  .d-list { margin:0; padding:0; list-style:none; border:1px solid var(--line); border-radius:5px; }
  .d-list li { padding:6px 10px; border-bottom:1px solid var(--line-soft); font-size:12px; word-break:break-word; }
  .d-list li:last-child { border-bottom:0; }
  .d-list code, .d-text code { font-family:var(--mono); font-size:11px; background:var(--side); padding:1px 4px; border-radius:3px; }
  .raw-details { border:1px solid var(--line); border-radius:5px; }
  .raw-details summary { padding:8px 10px; cursor:pointer; font:600 11px/16px var(--mono); color:var(--muted); user-select:none; }
  .raw-details summary:hover { background:var(--hover); }
  .raw-details .raw-body { padding:10px; border-top:1px solid var(--line); background:var(--side); font:11px/1.6 var(--mono); white-space:pre-wrap; word-break:break-word; max-height:320px; overflow:auto; }
  .drawer-loading, .drawer-error { padding:20px; color:var(--muted); font:12px var(--mono); }
  .concept-row { display:flex; flex-wrap:wrap; gap:5px; }

  @media (max-width:900px) {
    .sidebar { width:196px; }
    .content { padding:14px; }
    .filter-bar { flex-wrap:wrap; }
    .filter-bar .q { flex:1 1 100%; max-width:none; }
    col.col-project, col.col-source, col.col-open,
    .col-project, .col-source, .col-open { display:none; }
    .panel-grid { grid-template-columns:minmax(0,1fr); }
  }
`;

const BRAND_MARK = `<svg width="18" height="16" viewBox="0 0 26 22" aria-hidden="true"><rect x="0" y="1" width="17" height="4" fill="#eb1600"/><rect x="5" y="9" width="21" height="4" fill="#ff3621"/><rect x="0" y="17" width="17" height="4" fill="#eb1600"/></svg>`;
const ICON_OVERVIEW = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="2" y="2" width="5" height="5"/><rect x="9" y="2" width="5" height="5"/><rect x="2" y="9" width="5" height="5"/><rect x="9" y="9" width="5" height="5"/></svg>`;
const ICON_MEMORY = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M3 3h10v10H3z"/><path d="M5.5 6h5M5.5 8.5h5M5.5 11h3"/></svg>`;
const ICON_PROJECT = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M2 4.5h4l1.2 1.5H14v7H2z"/></svg>`;
const ICON_API = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M5.5 4L2 8l3.5 4M10.5 4L14 8l-3.5 4M9 3l-2 10"/></svg>`;
const FAVICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="#0b2026"/><rect x="6" y="6" width="20" height="4" fill="#eb1600"/><rect x="10" y="14" width="16" height="4" fill="#ff3621"/><rect x="6" y="22" width="20" height="4" fill="#eb1600"/></svg>`;

const VALID_TYPES = new Set([
  "decision", "bugfix", "feature", "refactor", "discovery", "change", "security_alert", "note",
]);

function typeLabel(type: string): string {
  const labels: Record<string, string> = {
    decision: "decision", bugfix: "bugfix", feature: "feature", refactor: "refactor",
    discovery: "discovery", change: "change", security_alert: "security", note: "note",
  };
  return labels[type] ?? type;
}

/** Short, disambiguated label for projects sharing the same name. */
function projectLabel(p: { project: string; project_name: string }, duplicates: Set<string>): { name: string; sub: string } {
  const name = p.project_name || p.project.split(/[\\/]/).filter(Boolean).pop() || p.project;
  if (!duplicates.has(name)) return { name, sub: "" };
  const segs = p.project.split(/[\\/]/).filter(Boolean);
  const idSeg = [...segs].reverse().find((s) => /^[0-9a-f]{8}-/i.test(s) || (s.length >= 24 && /^[0-9a-f]+/i.test(s)));
  const parent = idSeg ? idSeg.slice(0, 8) : segs.length >= 3 ? segs[segs.length - 3]!.slice(0, 8) : "";
  const tail = segs[segs.length - 1] || "";
  return { name, sub: parent ? `…/${parent}/${tail}` : `…/${tail}` };
}

function duplicateProjectNames(projects: Array<{ project_name: string }>): Set<string> {
  const counts = new Map<string, number>();
  for (const p of projects) {
    const name = p.project_name || "(unnamed)";
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return new Set([...counts].filter(([, n]) => n > 1).map(([k]) => k));
}

function sidebar(stats: { observations: number; projects: number }, projects: Array<{ project: string; project_name: string; observations: number }>, page: ViewerPage, activeProject?: string): string {
  const nav = (key: ViewerPage, href: string, label: string, icon: string, count?: number) =>
    `<a class="nav-item${page === key ? " active" : ""}" href="${href}"${page === key ? ' aria-current="page"' : ""}>${icon}<span>${label}</span>${count !== undefined ? `<span class="count">${count}</span>` : ""}</a>`;
  const dups = duplicateProjectNames(projects);
  const projItems = projects
    .map((p) => {
      const { name, sub } = projectLabel(p, dups);
      const href = `/observations?project=${encodeURIComponent(p.project)}`;
      const active = activeProject === p.project;
      return `<a class="proj-item${active ? " active" : ""}" href="${escapeHtml(href)}" title="${escapeHtml(p.project)}"><span class="proj-name">${escapeHtml(name)}</span>${sub ? `<span class="proj-sub">${escapeHtml(sub)}</span>` : ""}<span class="count">${p.observations}</span></a>`;
    })
    .join("\n");
  return `<aside class="sidebar" aria-label="Sidebar">
  <div class="side-brand">${BRAND_MARK}<span class="brand-name"><b>pi-mem</b> memory viewer</span></div>
  <div class="side-meta">LOCAL · READ-ONLY</div>
  <nav class="nav-section">
    ${nav("home", "/", "總覽", ICON_OVERVIEW)}
    ${nav("observations", "/observations", "記憶", ICON_MEMORY, stats.observations)}
    ${nav("projects", "/projects", "項目", ICON_PROJECT, stats.projects)}
    ${nav("api", "/api", "API", ICON_API)}
  </nav>
  <div class="side-heading"><span>Projects</span><span>${projects.length}</span></div>
  <div class="side-projects">${projItems}</div>
  <div class="side-foot">127.0.0.1 · SQLite/FTS5</div>
</aside>`;
}

type ViewerPage = "home" | "observations" | "projects" | "api" | "observation" | "not-found";

function topbar(title: string, meta = ""): string {
  return `<header class="topbar"><h1>${escapeHtml(title)}</h1><span class="spacer"></span><span class="meta">${escapeHtml(meta)}</span></header>`;
}

const DRAWER_SCRIPT = `(function(){
  var drawer=document.getElementById('detail-drawer'),mask=document.getElementById('drawer-mask'),body=document.getElementById('drawer-body');
  if(!drawer) return;
  function close(){drawer.classList.remove('open');mask.style.display='none';}
  async function open(id){
    body.innerHTML='<div class="drawer-loading">Loading #'+id+'…</div>';
    try{
      var r=await fetch('/fragment/observation/'+encodeURIComponent(id));
      body.innerHTML=r.ok?await r.text():'<div class="drawer-error">Observation not found.</div>';
      drawer.classList.add('open');mask.style.display='block';
      if(drawer.querySelector('[data-drawer-close]')) drawer.querySelector('[data-drawer-close]').focus();
    }catch(e){body.innerHTML='<div class="drawer-error">Failed to load detail.</div>';drawer.classList.add('open');mask.style.display='block';}
  }
  document.addEventListener('click',function(e){
    if(e.target.closest('[data-drawer-close]')){close();return;}
    if(e.target===mask){close();return;}
    var toggle=e.target.closest('[data-group-toggle]');
    if(toggle){
      var target=document.getElementById(toggle.getAttribute('data-group-toggle'));
      if(target){target.hidden=!target.hidden;toggle.setAttribute('aria-expanded',target.hidden?'false':'true');}
      return;
    }
    var linkRow=e.target.closest('tr[data-href]');
    if(linkRow && !e.target.closest('a')){window.location.href=linkRow.getAttribute('data-href');return;}
    var row=e.target.closest('tr[data-obs-id]');
    if(row && !e.target.closest('a,button,summary,input,select')){e.preventDefault();open(row.getAttribute('data-obs-id'));}
  });
  document.addEventListener('keydown',function(e){if(e.key==='Escape')close();});
})();`;

function layout(title: string, body: string): string {
  return `<!doctype html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<style>${PAGE_STYLE}</style>
</head>
<body>
<div class="app">${body}</div>
<div class="drawer-mask" id="drawer-mask"></div>
<aside class="drawer" id="detail-drawer" role="dialog" aria-modal="true" aria-label="記憶詳情">
  <div class="drawer-top"><span class="d-label">MEMORY DETAIL</span><span class="spacer"></span><button type="button" class="drawer-close" data-drawer-close aria-label="關閉">×</button></div>
  <div class="drawer-body" id="drawer-body"></div>
</aside>
<script>${DRAWER_SCRIPT}</script>
</body>
</html>`;
}

export interface ViewerOptions {
  getConfig?: () => PiMemConfig;
  config?: PiMemConfig;
  models?: ModelChoice[];
  currentModel?: string;
  onModelChange?: (spec: string) => void | Promise<void>;
  onDigestRefresh?: (spec: string) => Promise<{ ok: boolean; message?: string }> | { ok: boolean; message?: string };
}

export interface IndexPageOptions extends ViewerOptions {
  project?: string;
  q?: string;
  limit?: number;
  date?: string;
  type?: string;
  source?: string;
  modelNotice?: string;
}

// ── Shared helpers ───────────────────────────────────────────────────────────

function modelFormHtml(opts: ViewerOptions & { config: PiMemConfig; modelNotice?: string }): string {
  const cfg = opts.config;
  const cache = readModelCache(cfg.dataDir);
  const availableModels = (opts.models ?? cache.models).slice();
  const currentModelLabel = opts.currentModel ?? cache.current ?? "";
  const selectedModel = (cfg.digestModel ?? "").trim();
  const items = [
    { value: "", name: `Pi 当前默认模型${currentModelLabel ? ` (${currentModelLabel})` : ""}`, spec: currentModelLabel || "跟隨 Pi 當前會話模型" },
    ...availableModels.map((m) => ({
      value: m.value,
      name: (m.label || m.value).split(" · ").slice(1).join(" · ") || (m.label || m.value),
      spec: m.value,
    })),
  ];
  if (selectedModel && !items.some((i) => i.value === selectedModel)) {
    items.push({ value: selectedModel, name: "自定義模型", spec: selectedModel });
  }
  const options = items
    .map((i) => `<option class="${i.value === selectedModel ? "is-selected" : ""}" data-value="${escapeHtml(i.value)}" value="${escapeHtml(i.value)}"${i.value === selectedModel ? " selected" : ""}>${escapeHtml(i.name)}</option>`)
    .join("");
  return `<form class="filter-bar" method="post" action="/settings/model" style="margin:0">
    <label class="field" style="flex:0 1 280px"><span class="subtle">AI 合併模型：</span>
      <select name="digestModel" class="field" style="border:0;padding:0 4px">${options}</select>
    </label>
    <button class="btn" type="submit">保存模型</button>
    ${opts.onDigestRefresh ? `<button class="btn btn-primary" type="submit" name="refresh" value="1">保存并重新合并</button>` : ""}
    <span class="muted" style="font-size:11px">${escapeHtml(opts.modelNotice ?? "")}</span>
  </form>`;
}

function renderDigestMarkdown(markdown: string, maxChars = 240): string {
  const clipped = markdown.length > maxChars ? markdown.slice(0, maxChars - 1).trimEnd() + "…" : markdown;
  return escapeHtml(clipped)
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/`/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function digestPanelHtml(store: MemoryStore, projects: Array<{ project: string; project_name: string }>, opts: ViewerOptions & { config: PiMemConfig; modelNotice?: string }): string {
  const entries = projects
    .map((p) => ({ p, d: store.getDigest(p.project) }))
    .filter((x): x is { p: { project: string; project_name: string }; d: MemoryDigest } => Boolean(x.d));
  const rows = entries.length
    ? entries
        .map(({ p, d }) => `<div class="digest-row">
          <div class="d-top"><span class="d-name">${escapeHtml(p.project_name || p.project)}</span><span class="pill red">AI-merged from ${d.observation_count} observation${d.observation_count === 1 ? "" : "s"}</span><span class="subtle" style="margin-left:auto;font:10px/16px var(--mono)">${escapeHtml(localTime(d.updated_at))}${d.model ? ` · ${escapeHtml(d.model)}` : ""}</span></div>
          <div class="d-body"><details><summary>展開摘要預覽</summary><div style="margin-top:6px">${renderDigestMarkdown(d.content, 420)}</div></details></div>
        </div>`)
        .join("")
    : `<div class="empty">尚無 AI 合併摘要。在 Pi 內執行 <code>/mem digest refresh</code> 產生。</div>`;
  return `<div class="panel" id="digest"><div class="panel-head">Consolidated project memory · 摘要 / 合併狀態 <span class="count">${entries.length}/${projects.length} 項目</span></div><div class="panel-body">${rows}
    <div style="margin-top:10px;padding-top:10px;border-top:1px solid var(--line)">${modelFormHtml(opts)}</div>
  </div></div>`;
}

function normalizeTitle(t: string): string {
  return t
    .toLowerCase()
    .replace(/^#?\d+[\s:：-]*/, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .slice(0, 72);
}

interface ObservationGroup {
  key: string;
  items: Observation[];
  representative: Observation;
}

/** Collapse near-duplicate observations (same project, similar title, close in time). */
function groupSimilar(items: Observation[]): ObservationGroup[] {
  const sorted = [...items].sort((a, b) => b.created_at - a.created_at || b.id - a.id);
  const out: ObservationGroup[] = [];
  for (const o of sorted) {
    const key = normalizeTitle(o.title);
    const group = key.length >= 8
      ? out.find((g) => g.key === key && g.representative.project === o.project && Math.abs(g.representative.created_at - o.created_at) <= 48 * 3600_000)
      : undefined;
    if (group) group.items.push(o);
    else out.push({ key, items: [o], representative: o });
  }
  return out;
}

function observationCells(o: Observation, opts: { indent?: boolean; groupCount?: number } = {}): string {
  const indent = opts.indent ? ' class="child-row"' : "";
  const files = [...new Set([...o.files_modified, ...o.files_read])];
  const summary = (o.subtitle || o.narrative || "").replace(/\s+/g, " ").slice(0, 120);
  const typeCls = VALID_TYPES.has(o.type) ? o.type : "note";
  return `<tr${indent} data-obs-id="${o.id}">
    <td class="col-id mono subtle">#${o.id}</td>
    <td class="col-type"><span class="type-tag ${typeCls}">${escapeHtml(typeLabel(o.type))}</span></td>
    <td class="col-title"><div class="title-cell"><span class="t">${escapeHtml(o.title)}</span>${summary ? `<span class="s">${escapeHtml(summary)}</span>` : ""}</div></td>
    <td class="col-time mono muted nowrap" title="${escapeHtml(localTime(o.created_at))}">${escapeHtml(localTime(o.created_at).slice(5))}</td>
    <td class="col-project muted" title="${escapeHtml(o.project)}">${escapeHtml(o.project_name || o.project)}</td>
    <td class="col-source mono subtle">${escapeHtml(o.source)}</td>
    <td class="col-open subtle">${files.length ? `<span title="${escapeHtml(files.slice(0, 5).join(", "))}">${files.length}f</span>` : ""}</td>
  </tr>`;
}

function observationRows(items: Observation[], groupSimilarFlag: boolean): string {
  const groups = groupSimilarFlag ? groupSimilar(items) : items.map((o) => ({ key: "", items: [o], representative: o }));
  return groups
    .map((g, idx) => {
      if (g.items.length === 1) return observationCells(g.representative);
      const gid = `grp-${idx}`;
      const head = `<tr class="group-row" data-obs-id="${g.representative.id}">
        <td class="col-id mono subtle">#${g.representative.id}</td>
        <td class="col-type"><span class="type-tag ${VALID_TYPES.has(g.representative.type) ? g.representative.type : "note"}">${escapeHtml(typeLabel(g.representative.type))}</span></td>
        <td class="col-title"><button type="button" class="group-toggle" data-group-toggle="${gid}" aria-expanded="false"><span class="chev">▸</span><span class="t">${escapeHtml(g.representative.title)}</span></button> <span class="group-count">×${g.items.length} 相近記錄</span></td>
        <td class="col-time mono muted nowrap">${escapeHtml(localTime(g.representative.created_at).slice(5))}</td>
        <td class="col-project muted" title="${escapeHtml(g.representative.project)}">${escapeHtml(g.representative.project_name || g.representative.project)}</td>
        <td class="col-source mono subtle">${escapeHtml(g.representative.source)}</td>
        <td class="col-open"></td>
      </tr>`;
      const children = `<tr class="child-row" id="${gid}" hidden><td colspan="7" style="padding:0">
        <table style="width:100%;border-collapse:collapse;table-layout:fixed">
          <tbody>${g.items.slice(1).map((o) => observationCells(o, { indent: true })).join("")}</tbody>
        </table>
      </td></tr>`;
      return head + children;
    })
    .join("\n");
}

// ── Pages ────────────────────────────────────────────────────────────────────

/** Overview page: real counts, distribution, digest status. */
export function renderIndexPage(store: MemoryStore, opts: IndexPageOptions = {}): string {
  const stats = store.stats();
  const projects = store.listProjects();
  const dups = duplicateProjectNames(projects);
  const cfg = opts.config ?? loadConfig();
  const todayStart = dateRange("today").sinceMs!;
  const todayCount = store.countObservationsSince(todayStart);
  const maxCount = Math.max(1, ...projects.map((p) => p.observations));
  const distRows = projects
    .map((p) => {
      const { name, sub } = projectLabel(p, dups);
      const pct = Math.round((p.observations / maxCount) * 100);
      return `<div class="dist-row"><a class="dist-name" href="/observations?project=${encodeURIComponent(p.project)}" title="${escapeHtml(p.project)}">${escapeHtml(name)}${sub ? ` <span class="subtle mono" style="font-size:10px">${escapeHtml(sub)}</span>` : ""}</a>
        <span class="dist-num">${p.observations}</span>
        <div class="dist-bar"><span style="width:${pct}%"></span></div></div>`;
    })
    .join("");
  const body = `${sidebar(stats, projects, "home")}
<div class="main">
  ${topbar("總覽", `記憶總數 ${stats.observations} · 項目 ${stats.projects}`)}
  <div class="content">
    <p class="hint"><span class="dot"></span><b>原始 Observation 係執行記錄</b>；經總結嘅 <b>Memory（摘要、事實、合併）</b> 先係真正有用嘅記憶。以下數字全部來自本機 SQLite，未作推算。</p>
    <div class="kpi-grid">
      <div class="kpi"><div class="kpi-label">記憶總數</div><div class="kpi-value">${stats.observations}</div><div class="kpi-sub">observations</div></div>
      <div class="kpi"><div class="kpi-label">項目數</div><div class="kpi-value">${stats.projects}</div><div class="kpi-sub">working directories</div></div>
      <div class="kpi"><div class="kpi-label">今日新增</div><div class="kpi-value">${todayCount}</div><div class="kpi-sub">${escapeHtml(localDate(todayStart))} 起（本機時區）</div></div>
      <div class="kpi"><div class="kpi-label">最近更新</div><div class="kpi-value" style="font-size:15px">${escapeHtml(localTime(stats.last_at))}</div><div class="kpi-sub">本機時區</div></div>
      <div class="kpi"><div class="kpi-label">會話數</div><div class="kpi-value">${stats.sessions}</div><div class="kpi-sub">captured sessions</div></div>
    </div>
    <div class="panel-grid" style="margin-top:16px">
      <div class="panel"><div class="panel-head">各項目記憶分佈 <span class="count">${projects.length} 項目</span></div><div class="panel-body">${distRows || '<div class="empty">尚無資料</div>'}</div></div>
      ${digestPanelHtml(store, projects, { ...opts, config: cfg })}
    </div>
  </div>
</div>`;
  return layout("總覽 · pi-mem", body);
}

/** Memory list: single-line filters, time-desc default, collapsible similar groups. */
export function renderObservationsPage(store: MemoryStore, opts: IndexPageOptions = {}): string {
  const limit = Math.max(1, Math.min(opts.limit ?? 100, 500));
  const range = dateRange(opts.date ?? "");
  const type = opts.type && VALID_TYPES.has(opts.type) ? opts.type : undefined;
  const source = opts.source === "auto" || opts.source === "manual" ? opts.source : undefined;
  const hasFilters = Boolean(opts.q || opts.project || opts.date || type || source);
  const observations = store
    .searchObservations({
      query: opts.q || undefined,
      project: opts.project || undefined,
      type,
      source,
      sinceMs: range.sinceMs,
      untilMs: range.untilMs,
      limit,
    })
    .sort((a, b) => b.created_at - a.created_at || b.id - a.id);
  const stats = store.stats();
  const projects = store.listProjects();
  const dups = duplicateProjectNames(projects);
  const projectOptions = [
    `<option value="">全部項目</option>`,
    ...projects.map((p) => {
      const { name, sub } = projectLabel(p, dups);
      return `<option value="${escapeHtml(p.project)}"${p.project === opts.project ? " selected" : ""}>${escapeHtml(name)}${sub ? ` (${escapeHtml(sub)})` : ""} (${p.observations})</option>`;
    }),
  ].join("");
  const typeOptions = `<option value="">全部類型</option>` + [...VALID_TYPES].map((t) => `<option value="${t}"${type === t ? " selected" : ""}>${typeLabel(t)}</option>`).join("");
  const sourceOptions = `<option value="">全部來源</option>` + ["auto", "manual"].map((s) => `<option value="${s}"${source === s ? " selected" : ""}>${s}</option>`).join("");
  const dateOptions = [
    ["", "全部日期"], ["today", "今日"], ["7d", "近 7 天"], ["30d", "近 30 天"],
  ].map(([v, l]) => `<option value="${v}"${(opts.date ?? "") === v ? " selected" : ""}>${l}</option>`).join("");

  const body = `${sidebar(stats, projects, "observations", opts.project)}
<div class="main">
  ${topbar("記憶", `${observations.length} 條${observations.length >= limit ? ` / 上限 ${limit}` : ""}`)}
  <div class="content">
    <form class="filter-bar" method="get" action="/observations">
      <input class="field q" type="search" name="q" placeholder="搜尋記憶…" value="${escapeHtml(opts.q ?? "")}" aria-label="搜尋記憶">
      <select class="field project" name="project" aria-label="項目">${projectOptions}</select>
      <select class="field date" name="date" aria-label="日期">${dateOptions}</select>
      <select class="field type" name="type" aria-label="類型">${typeOptions}</select>
      <select class="field source" name="source" aria-label="來源">${sourceOptions}</select>
      <button class="btn btn-primary" type="submit">搜尋</button>
      ${hasFilters ? `<a class="btn" href="/observations">清除</a>` : ""}
    </form>
    <div class="table-wrap">
      <table class="grid">
        <colgroup><col class="col-id"><col class="col-type"><col class="col-title"><col class="col-time"><col class="col-project"><col class="col-source"><col class="col-open"></colgroup>
        <thead><tr><th class="col-id">ID</th><th class="col-type">類型</th><th class="col-title">記憶（總結）</th><th class="col-time">時間</th><th class="col-project">項目</th><th class="col-source">來源</th><th class="col-open">文件</th></tr></thead>
        <tbody>${observations.length ? observationRows(observations, true) : `<tr><td colspan="7"><div class="empty">${hasFilters ? "無符合條件的記憶" : "尚無記憶"}</div></td></tr>`}</tbody>
      </table>
    </div>
    <p class="hint" style="margin-top:10px">按時間倒序 · 相近記錄已摺疊分組 · 點任何一行喺右側抽屜睇摘要、事實、文件同原始指令</p>
  </div>
</div>`;
  return layout("記憶 · pi-mem", body);
}

/** Projects page: compact list, full path in tooltip. */
export function renderProjectsPage(store: MemoryStore, opts: IndexPageOptions = {}): string {
  const stats = store.stats();
  const projects = store.listProjects();
  const dups = duplicateProjectNames(projects);
  const total = Math.max(1, stats.observations);
  const rows = projects
    .map((p) => {
      const { name, sub } = projectLabel(p, dups);
      const d = store.getDigest(p.project);
      const href = `/observations?project=${encodeURIComponent(p.project)}`;
      const pct = Math.round((p.observations / total) * 100);
      return `<tr class="data-row" data-href="${escapeHtml(href)}" title="${escapeHtml(p.project)}">
        <td><a href="${escapeHtml(href)}" title="${escapeHtml(p.project)}">${escapeHtml(name)}</a>${sub ? ` <span class="subtle mono" style="font-size:10px">${escapeHtml(sub)}</span>` : ""}</td>
        <td class="mono muted" style="max-width:340px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${escapeHtml(p.project)}">${escapeHtml(p.project)}</td>
        <td class="mono">${p.observations}</td>
        <td class="mono muted">${pct}%</td>
        <td class="mono muted">${escapeHtml(localTime(p.last_at))}</td>
        <td>${d ? `<span class="pill red">已合併 ${d.observation_count}</span>` : `<span class="pill">未合併</span>`}</td>
      </tr>`;
    })
    .join("");
  const body = `${sidebar(stats, projects, "projects", opts.project)}
<div class="main">
  ${topbar("項目", `${projects.length} 個項目`)}
  <div class="content">
    <p class="hint">點項目進入相關記憶；完整本機路徑放喺 tooltip。兩個同名 <b>workspace</b> 以短路徑 bot ID 區分。</p>
    <div class="table-wrap">
      <table class="grid" style="min-width:760px">
        <colgroup><col style="width:210px"><col style="width:300px"><col style="width:76px"><col style="width:64px"><col style="width:126px"><col style="width:130px"></colgroup>
        <thead><tr><th>項目</th><th>本機路徑</th><th>記憶數</th><th>佔比</th><th>最近更新</th><th>合併狀態</th></tr></thead>
        <tbody>${rows || `<tr><td colspan="6"><div class="empty">尚無項目</div></td></tr>`}</tbody>
      </table>
    </div>
  </div>
</div>`;
  return layout("項目 · pi-mem", body);
}

/** API reference page. */
export function renderApiPage(store: MemoryStore): string {
  const stats = store.stats();
  const projects = store.listProjects();
  const body = `${sidebar(stats, projects, "api")}
<div class="main">
  ${topbar("API", "loopback · read-only")}
  <div class="content">
    <p class="hint">僅監聽 <code>127.0.0.1</code>，所有 HTML 欄位均已轉義。目前 ${stats.observations} 條記憶、${stats.projects} 個項目。</p>
    <div class="table-wrap">
      <table class="grid">
        <colgroup><col style="width:320px"><col></colgroup>
        <thead><tr><th>端點</th><th>說明</th></tr></thead>
        <tbody>
          <tr><td class="mono">GET /api/observations</td><td>記憶 JSON，支援 <span class="mono">q</span>、<span class="mono">project</span>、<span class="mono">type</span>、<span class="mono">source</span>、<span class="mono">limit</span></td></tr>
          <tr><td class="mono">GET /api/observations/:id</td><td>單條記憶 JSON</td></tr>
          <tr><td class="mono">GET /fragment/observation/:id</td><td>詳情抽屜 HTML 片段</td></tr>
          <tr><td class="mono">GET /api/model</td><td>目前 AI 合併模型設定</td></tr>
          <tr><td class="mono">POST /api/model</td><td>設定 AI 合併模型（JSON <span class="mono">{"digestModel":"..."}</span>）</td></tr>
        </tbody>
      </table>
    </div>
  </div>
</div>`;
  return layout("API · pi-mem", body);
}

/** Detail drawer fragment: summary, facts, files, collapsed raw prompt. */
export function renderDetailDrawerFragment(o: Observation, prompt: PromptRecord | null): string {
  const list = (items: string[], asPath = false) =>
    items.length
      ? `<ul class="d-list">${items
          .map((i) => `<li>${asPath ? `<code>${escapeHtml(i)}</code>` : escapeHtml(i)}</li>`)
          .join("")}</ul>`
      : `<p class="hint" style="margin:0">無記錄</p>`;
  const files = [...new Set([...o.files_modified, ...o.files_read])];
  const concepts = o.concepts.length
    ? `<div class="concept-row">${o.concepts.map((c) => `<span class="pill">${escapeHtml(c)}</span>`).join("")}</div>`
    : `<p class="hint" style="margin:0">無記錄</p>`;
  return `<h2 class="drawer-title">${escapeHtml(o.title)}</h2>
  ${o.subtitle ? `<p class="drawer-sub">${escapeHtml(o.subtitle)}</p>` : ""}
  <dl class="drawer-meta">
    <div><dt>ID / 類型</dt><dd>#${o.id} · ${escapeHtml(typeLabel(o.type))}</dd></div>
    <div><dt>時間（本機）</dt><dd>${escapeHtml(localTime(o.created_at))}</dd></div>
    <div><dt>項目</dt><dd title="${escapeHtml(o.project)}">${escapeHtml(o.project_name || o.project)}</dd></div>
    <div><dt>來源 / 總結</dt><dd>${escapeHtml(o.source)} · ${escapeHtml(o.summary_source)}</dd></div>
    <div><dt>會話</dt><dd title="${escapeHtml(o.session_id)}">${escapeHtml(o.session_id || "—")}</dd></div>
    <div><dt>指紋</dt><dd>${escapeHtml(o.fingerprint ? o.fingerprint.slice(0, 12) : "—")}</dd></div>
  </dl>
  <div class="d-block"><h3>記憶摘要 <span class="kind">Memory · 已總結</span></h3><p class="d-text">${escapeHtml(o.narrative || "(無敘述)")}</p></div>
  <div class="d-block"><h3>事實 <span class="kind">${o.facts.length}</span></h3>${list(o.facts)}</div>
  <div class="d-block"><h3>涉及文件 <span class="kind">${files.length}</span></h3>${list(files, true)}</div>
  <div class="d-block"><h3>概念</h3>${concepts}</div>
  <div class="d-block"><h3>原始執行記錄 <span class="kind">Observation · 未總結</span></h3>
    <details class="raw-details"><summary>▸ 原始指令（prompt #${o.prompt_number}，預設摺疊）</summary>
      <div class="raw-body">${escapeHtml(prompt?.text ?? "（資料庫無對應原始指令記錄）")}</div>
    </details>
  </div>`;
}

/** Standalone detail page kept for legacy /observation/:id links; content matches drawer. */
export function renderObservationPage(
  o: Observation,
  stats: { observations: number; sessions: number; projects: number } = { observations: 0, sessions: 0, projects: 0 },
  prompt: PromptRecord | null = null,
): string {
  const projects: Array<{ project: string; project_name: string; observations: number }> = [];
  const body = `${sidebar(stats, projects, "observation")}
<div class="main">
  ${topbar(`記憶 #${o.id}`, o.project_name || o.project)}
  <div class="content" style="max-width:760px">
    <p class="hint"><a href="/observations">← 返回記憶列表</a></p>
    ${renderDetailDrawerFragment(o, prompt)}
  </div>
</div>`;
  return layout(`#${o.id} · pi-mem`, body);
}

export function renderNotFoundPage(): string {
  const body = `${sidebar({ observations: 0, projects: 0 }, [], "not-found")}
<div class="main">${topbar("Not found")}<div class="content"><p class="hint">Observation not found. <a href="/observations">返回記憶列表</a></p></div></div>`;
  return layout("Not found · pi-mem", body);
}

// ── HTTP server ──────────────────────────────────────────────────────────────

export interface ViewerHandle {
  url: string;
  port: number;
  close: () => Promise<void>;
}

function readRequestBody(req: http.IncomingMessage, maxBytes = 10000): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > maxBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function safeModelSpec(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return "";
  return /^[A-Za-z0-9._:@/+~-]{1,200}$/.test(trimmed) ? trimmed : null;
}

export function createViewerServer(store: MemoryStore, opts: ViewerOptions = {}): http.Server {
  const resolveConfig = (): PiMemConfig => {
    try {
      return opts.getConfig?.() ?? opts.config ?? loadConfig();
    } catch {
      return opts.config ?? loadConfig();
    }
  };
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const send = (status: number, contentType: string, body: string) => {
        res.writeHead(status, {
          "content-type": contentType,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        res.end(body);
      };
      const config = resolveConfig();
      const cachedModels = opts.models ?? readModelCache(config.dataDir).models;

      if (url.pathname === "/api/model") {
        if (req.method === "GET") {
          send(200, "application/json; charset=utf-8", JSON.stringify({
            format: "pi-mem-viewer-model",
            digestModel: config.digestModel || "",
            currentModel: opts.currentModel ?? readModelCache(config.dataDir).current ?? null,
            models: cachedModels,
            canRefresh: Boolean(opts.onDigestRefresh),
          }, null, 2));
          return;
        }
        if (req.method !== "POST") {
          send(405, "text/plain; charset=utf-8", "Method not allowed");
          return;
        }
      }

      if (url.pathname === "/settings/model" || url.pathname === "/api/model") {
        if (req.method !== "POST") {
          send(405, "text/plain; charset=utf-8", "Method not allowed");
          return;
        }
        let raw = "";
        try {
          raw = await readRequestBody(req);
        } catch (err) {
          send(413, "text/plain; charset=utf-8", (err as Error).message);
          return;
        }
        const isJson = String(req.headers["content-type"] ?? "").includes("application/json");
        let valueRaw = "";
        let refresh = false;
        if (isJson) {
          try {
            const parsed = JSON.parse(raw || "{}") as { model?: unknown; digestModel?: unknown; refresh?: unknown };
            valueRaw = String(parsed.model ?? parsed.digestModel ?? "");
            refresh = Boolean(parsed.refresh);
          } catch {
            send(400, "application/json; charset=utf-8", JSON.stringify({ ok: false, error: "Invalid JSON" }));
            return;
          }
        } else {
          const params = new URLSearchParams(raw);
          valueRaw = params.get("digestModel") ?? params.get("model") ?? "";
          refresh = params.get("refresh") === "1";
        }
        const spec = safeModelSpec(valueRaw);
        if (spec === null) {
          if (isJson || url.pathname === "/api/model") {
            send(400, "application/json; charset=utf-8", JSON.stringify({ ok: false, error: "Invalid model spec" }));
          } else {
            res.writeHead(303, { location: "/?model=error&msg=" + encodeURIComponent("Invalid model spec") + "#digest", "cache-control": "no-store" });
            res.end();
          }
          return;
        }
        let error: string | undefined;
        let refreshed = false;
        try {
          if (opts.onModelChange) await opts.onModelChange(spec);
          else writeConfigPatch({ digestModel: spec });
          if (refresh && opts.onDigestRefresh) {
            const result = await opts.onDigestRefresh(spec);
            if (result.ok) refreshed = true;
            else error = result.message || "digest refresh failed";
          }
        } catch (err) {
          error = (err as Error).message;
        }
        if (isJson || url.pathname === "/api/model") {
          send(error ? 500 : 200, "application/json; charset=utf-8",
            JSON.stringify({ ok: !error, digestModel: spec, refreshed, error: error ?? null }));
          return;
        }
        const location = error
          ? `/?model=error&msg=${encodeURIComponent(error.slice(0, 200))}#digest`
          : refreshed ? "/?model=refreshed#digest" : "/?model=saved#digest";
        res.writeHead(303, { location, "cache-control": "no-store", "x-content-type-options": "nosniff" });
        res.end();
        return;
      }

      if (req.method !== "GET" && req.method !== "HEAD") {
        send(405, "text/plain; charset=utf-8", "Method not allowed");
        return;
      }
      if (url.pathname === "/favicon.svg" || url.pathname === "/favicon.ico") {
        send(200, "image/svg+xml; charset=utf-8", FAVICON);
        return;
      }
      if (url.pathname === "/") {
        const filterNames = ["q", "project", "date", "type", "source"];
        if (filterNames.some((k) => url.searchParams.has(k))) {
          const target = new URL("/observations", "http://127.0.0.1");
          for (const k of filterNames) {
            const v = url.searchParams.get(k);
            if (v) target.searchParams.set(k, v);
          }
          res.writeHead(303, { location: target.pathname + target.search, "cache-control": "no-store" });
          res.end();
          return;
        }
        const modelParam = url.searchParams.get("model");
        let modelNotice: string | undefined;
        if (modelParam === "saved") modelNotice = "模型设置已保存。下次自动 AI 合并或 /mem digest refresh 生效。";
        else if (modelParam === "refreshed") modelNotice = "模型已保存，AI 合并摘要已重新生成。";
        else if (modelParam === "error") modelNotice = `模型保存或重新合并失败：${url.searchParams.get("msg") ?? "unknown error"}`;
        send(200, "text/html; charset=utf-8", renderIndexPage(store, {
          config, models: cachedModels, currentModel: opts.currentModel,
          onDigestRefresh: opts.onDigestRefresh, modelNotice,
        }));
        return;
      }
      if (url.pathname === "/observations") {
        const project = url.searchParams.get("project") || undefined;
        const q = url.searchParams.get("q") || undefined;
        const date = url.searchParams.get("date") || undefined;
        const type = url.searchParams.get("type") || undefined;
        const source = url.searchParams.get("source") || undefined;
        const limit = Number(url.searchParams.get("limit") ?? 100);
        send(200, "text/html; charset=utf-8", renderObservationsPage(store, { project, q, date, type, source, limit }));
        return;
      }
      if (url.pathname === "/projects") {
        send(200, "text/html; charset=utf-8", renderProjectsPage(store, { project: url.searchParams.get("project") || undefined }));
        return;
      }
      if (url.pathname === "/api") {
        send(200, "text/html; charset=utf-8", renderApiPage(store));
        return;
      }
      if (url.pathname === "/api/observations") {
        const project = url.searchParams.get("project") || undefined;
        const q = url.searchParams.get("q") || undefined;
        const type = url.searchParams.get("type") || undefined;
        const source = (url.searchParams.get("source") === "auto" || url.searchParams.get("source") === "manual")
          ? url.searchParams.get("source") as "auto" | "manual" : undefined;
        const sinceMs = dateRange(url.searchParams.get("date") ?? "").sinceMs;
        const untilMs = dateRange(url.searchParams.get("date") ?? "").untilMs;
        const limit = Number(url.searchParams.get("limit") ?? 50);
        const observations = store.searchObservations({ query: q, project, type, source, sinceMs, untilMs, limit })
          .sort((a, b) => b.created_at - a.created_at || b.id - a.id);
        send(200, "application/json; charset=utf-8", JSON.stringify({ format: "pi-mem-viewer", observations }, null, 2));
        return;
      }
      const fragment = url.pathname.match(/^\/fragment\/observation\/(\d+)$/);
      if (fragment) {
        const obs = store.getObservation(Number(fragment[1]));
        if (!obs) { send(404, "text/html; charset=utf-8", "<p class='drawer-error'>Observation not found.</p>"); return; }
        const prompt = store.getPrompt(obs.session_id, obs.prompt_number);
        send(200, "text/html; charset=utf-8", renderDetailDrawerFragment(obs, prompt));
        return;
      }
      const detail = url.pathname.match(/^\/observation\/(\d+)$/);
      if (detail) {
        const obs = store.getObservation(Number(detail[1]));
        if (!obs) { send(404, "text/html; charset=utf-8", renderNotFoundPage()); return; }
        send(200, "text/html; charset=utf-8", renderObservationPage(obs, store.stats(), store.getPrompt(obs.session_id, obs.prompt_number)));
        return;
      }
      const apiDetail = url.pathname.match(/^\/api\/observations\/(\d+)$/);
      if (apiDetail) {
        const obs = store.getObservation(Number(apiDetail[1]));
        if (!obs) { send(404, "application/json; charset=utf-8", JSON.stringify({ error: "not_found" })); return; }
        send(200, "application/json; charset=utf-8", JSON.stringify(obs, null, 2));
        return;
      }
      send(404, "text/plain; charset=utf-8", "Not found");
    } catch (err) {
      res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
      res.end(`pi-mem viewer error: ${(err as Error).message}`);
    }
  });
}

export interface ViewerStartOptions extends ViewerOptions {
  port?: number;
  host?: string;
}

export function startViewer(store: MemoryStore, opts: ViewerStartOptions = {}): Promise<ViewerHandle> {
  const host = opts.host ?? "127.0.0.1";
  const port = opts.port ?? 37788;
  const server = createViewerServer(store, opts);
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    server.once("error", onError);
    server.listen(port, host, () => {
      server.off("error", onError);
      const address = server.address() as AddressInfo | null;
      const actualPort = address && typeof address === "object" ? address.port : port;
      resolve({
        url: `http://${host}:${actualPort}`,
        port: actualPort,
        close: () => new Promise<void>((res2) => {
          server.close(() => res2());
          server.closeAllConnections?.();
        }),
      });
    });
  });
}
