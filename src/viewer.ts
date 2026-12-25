import http from "node:http";
import type { AddressInfo } from "node:net";
import { loadConfig, writeConfigPatch, type PiMemConfig } from "./config.ts";
import type { MemoryStore } from "./db.ts";
import { modelSpec, readModelCache, type ModelChoice } from "./models.ts";
import { formatTime } from "./recall.ts";
import type { MemoryDigest, Observation } from "./types.ts";

export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Databricks-inspired design tokens
const PAGE_STYLE = `
  :root {
    --primary:#eb1600; --primary-hover:#c91200; --on-primary:#ffffff;
    --brand-red:#ff3621; --coral:#ff5f46; --coral-soft:#ff9e94; --eyebrow-red:#bd2b26;
    --link:#016bc1; --link-on-dark:#8acaff; --mint:#9ed6c4;
    --canvas:#ffffff; --surface-warm:#f9f7f4; --surface-stone:#eeede9; --surface-ice:#edf2f8;
    --navy-deep:#0b2026; --navy-card:#162a31; --navy-pill:#21353b; --navy-panel:#143d4a; --navy-teal:#1b5162;
    --ink:#1b3139; --ink-muted:#5a6f77; --ink-subtle:#90a5b1; --ink-pale:#c4ccd6;
    --hairline:#dce0e2; --input-border:#86989e; --success:#00875c;
    --rounded-md:8px; --rounded-badge:11px; --rounded-pill:20px; --rounded-full:9999px;
    --shadow-1: 0 4px 15px rgba(27,49,57,0.13);
    --shadow-2: 0 9px 13px rgba(27,49,57,0.035), 0 4px 8px rgba(27,49,57,0.04);
    --shadow-3: 0 2px 3px rgba(27,49,57,0.04), 0 4px 6px rgba(27,49,57,0.04), 0 8px 12px rgba(27,49,57,0.04), 0 16px 24px rgba(27,49,57,0.04), 0 32px 48px rgba(27,49,57,0.045), 0 72px 104px rgba(27,49,57,0.05);
    --font-sans: "DM Sans", Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    --font-mono: "DM Mono", "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
  }
  * { box-sizing: border-box; }
  html { scroll-behavior: smooth; }
  body { margin:0; background:var(--canvas); color:var(--ink); font:400 16px/24px var(--font-sans); min-width:320px; -webkit-font-smoothing:antialiased; text-rendering:optimizeLegibility; }
  a { color:var(--link); text-decoration:none; }
  a:hover { text-decoration:underline; }
  a:focus-visible, button:focus-visible, input:focus-visible, select:focus-visible { outline:2px solid var(--link); outline-offset:2px; }
  img, svg { display:block; }
  .mono { font-family:var(--font-mono); }
  .sr-only { position:absolute; width:1px; height:1px; padding:0; margin:-1px; overflow:hidden; clip:rect(0 0 0 0); white-space:nowrap; border:0; }
  .container { width:100%; max-width:1360px; margin:0 auto; padding:0 24px; }

  /* Bands */
  .band { width:100%; }
  .band-white { background:var(--canvas); }
  .band-warm { background:var(--surface-warm); }
  .band-stone { background:var(--surface-stone); }
  .band-navy { background:var(--navy-deep); color:var(--on-primary); }
  .band-ink { background:var(--ink); color:var(--on-primary); }
  .band-pad { padding:80px 0; }

  /* Typography */
  .eyebrow { margin:0 0 16px; font:400 16px/16px var(--font-mono); text-transform:uppercase; color:var(--eyebrow-red); letter-spacing:0.01em; }
  .eyebrow-dark { color:var(--coral-soft); }
  .display { margin:0; font:500 clamp(38px, 5.2vw, 56px)/1.16 var(--font-sans); letter-spacing:-0.01em; color:var(--ink); }
  .display .brand-red, .brand-red { color:var(--brand-red); }
  .display-lg { margin:0; font:500 clamp(32px, 4.4vw, 48px)/1.16 var(--font-sans); color:var(--ink); }
  .heading-section { margin:0; font:500 clamp(30px, 3.2vw, 40px)/1.2 var(--font-sans); letter-spacing:-0.4px; color:var(--ink); }
  .heading-lg { margin:0; font:500 clamp(26px, 2.6vw, 32px)/1.25 var(--font-sans); color:var(--ink); }
  .heading-lg.on-dark { color:var(--on-primary); }
  .body-lg { margin:0; font:400 20px/28px var(--font-sans); }
  @media (min-width: 992px) { .body-lg { font-size:24px; line-height:32px; } }
  .body { font:400 16px/24px var(--font-sans); }
  .body-sm { font:400 14px/20px var(--font-sans); }
  .muted { color:var(--ink-muted); }
  .on-dark-muted { color:var(--ink-pale); }
  .caption { font:400 12px/20px var(--font-sans); color:var(--ink-subtle); }

  /* Links */
  .link-arrow { color:var(--link); font:500 16px/24px var(--font-sans); display:inline-flex; align-items:center; gap:6px; white-space:nowrap; }
  .link-arrow .arrow { display:inline-block; transition:transform .15s ease; }
  .link-arrow:hover { text-decoration:none; }
  .link-arrow:hover .arrow { transform:translateX(3px); }
  .on-dark-link { color:var(--link-on-dark); }

  /* Top nav */
  .top-nav { background:var(--canvas); border-bottom:1px solid var(--hairline); position:sticky; top:0; z-index:20; }
  .nav-inner { display:flex; align-items:center; justify-content:space-between; gap:24px; height:64px; }
  .brand { display:inline-flex; align-items:center; gap:10px; color:var(--ink); font:600 18px/24px var(--font-sans); letter-spacing:-0.01em; }
  .brand:hover { text-decoration:none; }
  .brand-mark { flex:none; }
  .nav-links { display:flex; align-items:center; gap:28px; }
  .nav-links a { position:relative; display:inline-flex; align-items:center; height:64px; color:var(--ink); font:400 16px/24px var(--font-sans); }
  .nav-links a:hover { color:var(--primary); text-decoration:none; }
  .nav-links a[aria-current="page"] { color:var(--ink); font-weight:600; }
  .nav-links a[aria-current="page"]::after { content:""; position:absolute; left:0; right:0; bottom:-1px; height:3px; background:var(--primary); }
  .nav-actions { display:flex; align-items:center; gap:20px; }
  .nav-meta { font:400 12px/20px var(--font-mono); text-transform:uppercase; color:var(--ink-muted); letter-spacing:0.02em; white-space:nowrap; }

  /* Section pages */
  .page-head { padding:56px 0 32px; }
  .page-head .display-lg { margin-top:8px; }
  .page-head .hero-sub { margin-top:16px; max-width:760px; }
  .page-body { padding-bottom:80px; }
  .entry-grid { display:grid; grid-template-columns:repeat(3, minmax(0, 1fr)); gap:24px; margin-top:8px; }
  .entry-card { display:flex; flex-direction:column; gap:12px; padding:32px; background:var(--canvas); box-shadow:var(--shadow-3); color:var(--ink); min-height:200px; transition:box-shadow .15s ease, transform .15s ease; }
  .entry-card:hover { text-decoration:none; color:var(--ink); transform:translateY(-2px); box-shadow:var(--shadow-1); }
  .entry-card .eyebrow { margin-bottom:0; }
  .entry-card h3 { margin:0; font:500 24px/30px var(--font-sans); letter-spacing:-0.01em; color:var(--ink); }
  .entry-card p { margin:0; color:var(--ink-muted); }
  .entry-card .entry-stat { margin-top:auto; font:400 14px/20px var(--font-mono); color:var(--ink); }
  .entry-card .link-arrow { margin-top:auto; }
  .project-table { width:100%; border-collapse:collapse; margin-top:32px; background:var(--canvas); }
  .project-table th, .project-table td { padding:14px 16px; text-align:left; border-bottom:1px solid var(--hairline); vertical-align:top; }
  .project-table th { font:500 14px/20px var(--font-mono); text-transform:uppercase; letter-spacing:0.02em; color:var(--ink-muted); }
  .project-table td.num { font-family:var(--font-mono); white-space:nowrap; }
  .api-block { margin-top:24px; }
  .api-block pre { margin:0; padding:20px 24px; background:var(--navy-deep); color:#e6edf3; font:400 14px/22px var(--font-mono); overflow:auto; max-height:420px; }
  .api-block pre .c { color:var(--mint); }

  /* Buttons (square) */
  .btn { display:inline-flex; align-items:center; justify-content:center; min-height:40px; padding:8px 24px; border:0; border-radius:0; font:500 16px/24px var(--font-sans); cursor:pointer; text-decoration:none; transition:background-color .15s ease; }
  .btn:hover { text-decoration:none; }
  .btn-primary { background:var(--primary); color:var(--on-primary); }
  .btn-primary:hover { background:var(--primary-hover); }
  .btn-nav { padding:8px 16px; min-height:40px; font:500 16px/24px var(--font-sans); }
  .btn-dark { background:var(--ink); color:var(--on-primary); }

  /* Hero */
  .hero-band { padding:72px 0 64px; }
  .hero-sub { max-width:760px; margin-top:20px; color:var(--ink-muted); }
  .hero-stats { display:grid; grid-template-columns:repeat(3, minmax(0, 1fr)); gap:0; margin-top:48px; border-top:1px solid var(--hairline); }
  .hero-stat { padding:24px 24px 0 0; display:flex; flex-direction:column; gap:8px; }
  .hero-stat + .hero-stat { padding-left:24px; border-left:1px solid var(--hairline); }
  .stat-label { font:400 12px/15px var(--font-mono); text-transform:uppercase; color:var(--ink-muted); letter-spacing:0.04em; }
  .stat-value { font:400 40px/48px var(--font-sans); color:var(--ink); }

  /* Section head */
  .section-head { display:flex; align-items:flex-end; justify-content:space-between; gap:24px; flex-wrap:wrap; margin-bottom:28px; }
  .section-head .eyebrow { margin-bottom:10px; }
  .digest-band { padding:0 0 72px; }
  .digest-card { background:var(--canvas); padding:40px; box-shadow:var(--shadow-3); }
  .digest-meta { display:flex; flex-wrap:wrap; justify-content:space-between; gap:8px 24px; padding-bottom:18px; margin-bottom:24px; border-bottom:1px solid var(--hairline); font:400 12px/20px var(--font-mono); text-transform:uppercase; letter-spacing:0.03em; color:var(--ink-muted); }
  .md-body { color:var(--ink); font:400 16px/24px var(--font-sans); }
  .md-body h3 { margin:28px 0 10px; font:500 20px/28px var(--font-sans); color:var(--ink); }
  .md-body h3:first-child { margin-top:0; }
  .md-body h4 { margin:20px 0 8px; font:500 16px/24px var(--font-sans); color:var(--ink); }
  .md-body p { margin:0 0 12px; }
  .md-body ul { margin:0 0 16px; padding-left:20px; }
  .md-body li { margin:6px 0; }
  .md-body code { font:400 13px/20px var(--font-mono); background:var(--surface-warm); padding:1px 5px; word-break:break-word; }
  .md-body strong { font-weight:600; }
  .model-form { display:flex; align-items:center; flex-wrap:wrap; gap:12px; margin-bottom:24px; }
  .model-field { flex:0 1 420px; min-width:220px; }
  .model-note { font:400 14px/20px var(--font-sans); color:var(--ink-muted); }
  .model-notice { margin:0 0 24px; padding:12px 16px; background:var(--surface-ice); color:var(--ink); font:400 14px/20px var(--font-sans); border-left:3px solid var(--link); }
  .model-picker { position:relative; flex:0 1 420px; min-width:260px; }
  .model-trigger { display:flex; align-items:center; gap:10px; width:100%; height:42px; padding:0 36px 0 14px; background:var(--canvas); color:var(--ink); border:1px solid var(--hairline); border-radius:0; cursor:pointer; text-align:left; }
  .model-trigger:hover { border-color:var(--navy-teal); }
  .model-trigger-name { flex:none; max-width:45%; font:500 14px/20px var(--font-sans); color:var(--ink); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .model-trigger-spec { flex:1 1 auto; min-width:0; font:400 12px/20px var(--font-mono); color:var(--ink-muted); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .model-trigger .field-chevron { right:12px; }
  .model-menu { position:absolute; z-index:40; left:0; top:calc(100% + 6px); width:min(560px, calc(100vw - 32px)); max-width:100%; background:var(--canvas); border:1px solid var(--hairline); box-shadow:var(--shadow-3); padding:8px; }
  .model-menu[hidden] { display:none; }
  .model-menu-search { width:100%; height:36px; margin-bottom:6px; padding:0 12px; background:var(--canvas); color:var(--ink); border:1px solid var(--hairline); border-radius:0; font:400 14px/20px var(--font-sans); }
  .model-menu-search:focus { outline:none; border-color:var(--navy-teal); box-shadow:0 0 0 1px var(--navy-teal); }
  .model-options { max-height:300px; overflow:auto; margin:0; padding:0; list-style:none; }
  .model-option { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:8px 10px; cursor:pointer; }
  .model-option[hidden] { display:none; }
  .model-option:hover, .model-option:focus { background:var(--surface-warm); outline:none; }
  .model-option.is-selected { background:var(--surface-ice); }
  .model-option-main { min-width:0; display:flex; flex-direction:column; gap:1px; }
  .model-option-name { font:500 14px/20px var(--font-sans); color:var(--ink); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .model-option-spec { font:400 11px/16px var(--font-mono); color:var(--ink-muted); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .model-option-check { flex:none; visibility:hidden; color:var(--brand-red); font:500 14px/20px var(--font-mono); }
  .model-option.is-selected .model-option-check { visibility:visible; }
  .model-empty { padding:10px 10px; font:400 13px/18px var(--font-mono); color:var(--ink-muted); }
  .model-empty[hidden] { display:none; }

  /* Search form */
  .search-form { display:flex; align-items:center; gap:12px; flex-wrap:wrap; margin-bottom:28px; }
  .field { position:relative; display:flex; align-items:center; }
  .search-field { flex:1 1 320px; min-width:220px; }
  .filter-field { flex:0 1 240px; min-width:190px; }
  .search-field input, .filter-field select { width:100%; height:42px; background:var(--canvas); color:var(--ink); border:1px solid var(--hairline); border-radius:0; font:400 16px/24px var(--font-sans); padding:8px 16px; appearance:none; -webkit-appearance:none; }
  .search-field input { padding-left:38px; }
  .filter-field select { padding-right:36px; cursor:pointer; }
  .search-field input::placeholder { color:var(--ink-muted); opacity:1; }
  .search-field input:focus, .filter-field select:focus { border-color:var(--navy-teal); outline:none; box-shadow:0 0 0 1px var(--navy-teal); }
  .field-icon { position:absolute; left:12px; top:50%; transform:translateY(-50%); pointer-events:none; color:var(--ink-muted); }
  .field-chevron { position:absolute; right:12px; top:50%; transform:translateY(-50%); pointer-events:none; color:var(--ink); }
  .search-form .btn { height:42px; min-height:42px; padding:8px 28px; }
  .clear-link { margin-left:4px; }

  /* Observation table card */
  .table-card { background:var(--canvas); border-radius:0; box-shadow:var(--shadow-2); overflow:hidden; }
  .table-scroll { width:100%; overflow-x:auto; }
  .obs-table { width:100%; border-collapse:collapse; text-align:left; }
  .obs-table thead th { font:400 12px/15px var(--font-mono); text-transform:uppercase; letter-spacing:0.04em; color:var(--ink-muted); padding:14px 16px; background:var(--canvas); border-bottom:1px solid var(--hairline); white-space:nowrap; font-weight:400; }
  .obs-table tbody td { padding:16px; border-bottom:1px solid var(--hairline); vertical-align:top; }
  .obs-table tbody tr:last-child td { border-bottom:0; }
  .obs-table tbody tr:hover td { background:#fbfaf8; }
  .cell-id a { font:400 12px/20px var(--font-mono); color:var(--ink-muted); white-space:nowrap; }
  .cell-id a:hover { color:var(--primary); text-decoration:none; }
  .col-id { width:64px; }
  .col-type { width:136px; }
  .col-time { width:116px; white-space:nowrap; }
  .col-project { width:140px; }
  .col-files { width:170px; }
  .col-open { width:96px; white-space:nowrap; text-align:right; }
  .obs-title { display:inline-block; font:500 16px/24px var(--font-sans); color:var(--ink); }
  .obs-title:hover { color:var(--primary); text-decoration:none; }
  .obs-sub { margin-top:2px; font:400 14px/20px var(--font-sans); color:var(--ink-muted); display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; }
  .cell-time, .cell-project, .cell-files { font:400 12px/20px var(--font-mono); color:var(--ink-muted); }
  .cell-files { word-break:break-word; }
  .cell-project { color:var(--ink); }
  .cell-open .link-arrow { font:400 14px/20px var(--font-mono); text-transform:uppercase; letter-spacing:0.02em; }

  /* Type badges (small marks only) */
  .type-badge { display:inline-flex; align-items:center; min-height:20px; padding:2px 8px; border-radius:var(--rounded-badge); font:500 10px/16px var(--font-mono); text-transform:uppercase; letter-spacing:0.02em; white-space:nowrap; background:var(--surface-stone); color:var(--ink); }
  .type-bugfix { background:#ffe3de; color:#8f1f17; }
  .type-feature { background:var(--mint); color:var(--ink); }
  .type-decision { background:var(--surface-ice); color:#14455c; }
  .type-refactor { background:#e8eef1; color:#1b5162; }
  .type-discovery { background:var(--surface-warm); color:var(--ink-muted); }
  .type-change { background:var(--surface-stone); color:var(--ink); }
  .type-security_alert { background:var(--primary); color:var(--on-primary); }
  .type-note { background:var(--surface-stone); color:var(--ink-muted); }

  .empty-card { background:var(--canvas); padding:40px; box-shadow:var(--shadow-2); }
  .empty-card .heading-lg { margin-bottom:8px; }

  /* Projects band (navy) */
  .projects-head { max-width:720px; }
  .projects-head .body-lg { margin-top:16px; }
  .pill-row { display:flex; flex-wrap:wrap; gap:12px; margin-top:32px; }
  .tab-pill { display:inline-flex; align-items:center; gap:8px; min-height:40px; padding:12px 16px; border-radius:var(--rounded-pill); background:var(--navy-pill); color:var(--on-primary); font:500 16px/16px var(--font-sans); text-decoration:none; }
  .tab-pill:hover { background:var(--navy-panel); text-decoration:none; }
  .tab-pill.active { background:var(--canvas); color:var(--ink); font-weight:700; }
  .tab-pill .pill-count { font:400 12px/15px var(--font-mono); color:var(--ink-pale); }
  .tab-pill.active .pill-count { color:var(--ink-muted); }
  .pill-note { margin-top:20px; font:400 14px/20px var(--font-sans); color:var(--ink-subtle); }

  /* Detail page */
  .detail-hero { padding:56px 0 48px; }
  .back-link { font:400 14px/20px var(--font-mono); text-transform:uppercase; letter-spacing:0.02em; margin-bottom:24px; }
  .detail-title { margin:0; font:500 clamp(32px, 4.2vw, 48px)/1.18 var(--font-sans); letter-spacing:-0.01em; color:var(--ink); max-width:1000px; }
  .detail-sub { margin-top:16px; color:var(--ink-muted); }
  .meta-grid { display:grid; grid-template-columns:repeat(4, minmax(0, 1fr)); gap:0; margin:36px 0 0; border-top:1px solid var(--hairline); }
  .meta-item { padding:20px 20px 0 0; }
  .meta-item + .meta-item { padding-left:20px; border-left:1px solid var(--hairline); }
  .meta-item dt { margin:0 0 6px; font:400 12px/15px var(--font-mono); text-transform:uppercase; letter-spacing:0.04em; color:var(--ink-muted); }
  .meta-item dd { margin:0; font:400 14px/20px var(--font-mono); color:var(--ink); word-break:break-word; }
  .detail-layout { display:grid; grid-template-columns:minmax(0, 1.45fr) minmax(0, 1fr); gap:24px; align-items:start; }
  .detail-side { display:flex; flex-direction:column; gap:24px; }
  .card { background:var(--canvas); padding:32px; border-radius:0; box-shadow:var(--shadow-2); }
  .card .eyebrow { margin-bottom:14px; font-size:12px; line-height:15px; }
  .narrative { white-space:pre-wrap; word-break:break-word; font:400 16px/24px var(--font-sans); color:var(--ink); }
  .detail-card { padding:40px; box-shadow:var(--shadow-3); }
  .item-list { list-style:none; margin:0; padding:0; display:flex; flex-direction:column; }
  .item-list li { padding:10px 0; border-top:1px solid var(--hairline); font:400 14px/20px var(--font-sans); color:var(--ink); word-break:break-word; }
  .item-list li:first-child { border-top:0; padding-top:0; }
  .item-list li:last-child { padding-bottom:0; }
  .file-path { font:400 12px/20px var(--font-mono); color:var(--ink); word-break:break-all; }
  .concept-row { display:flex; flex-wrap:wrap; gap:8px; }
  .concept-tag { display:inline-flex; align-items:center; min-height:24px; padding:2px 8px; background:var(--surface-warm); border:1px solid var(--hairline); border-radius:var(--rounded-badge); font:400 12px/15px var(--font-mono); color:var(--ink); }
  .none-note { margin:0; color:var(--ink-muted); font:400 14px/20px var(--font-sans); }
  .tag-line { display:flex; flex-wrap:wrap; gap:8px 16px; align-items:center; }

  /* Footer (ink) */
  .footer { background:var(--ink); color:var(--on-primary); padding:64px 0 28px; }
  .footer-grid { display:grid; grid-template-columns:minmax(0, 1.6fr) repeat(3, minmax(0, 1fr)); gap:40px 32px; padding-bottom:48px; border-bottom:1px solid rgba(144,165,177,0.25); }
  .footer-brand .brand-name { color:var(--on-primary); }
  .footer-brand p { margin:16px 0 0; max-width:360px; font:400 14px/20px var(--font-sans); color:var(--ink-pale); }
  .footer h3 { margin:0 0 16px; font:500 16px/24px var(--font-sans); color:var(--coral); }
  .footer ul { list-style:none; margin:0; padding:0; display:flex; flex-direction:column; gap:10px; }
  .footer ul li { font:400 14px/20px var(--font-sans); color:var(--ink-pale); }
  .footer ul a { color:var(--on-primary); }
  .footer ul a:hover { color:var(--link-on-dark); text-decoration:none; }
  .footer-val { font-family:var(--font-mono); color:var(--ink-subtle); margin-left:4px; }
  .footer-legal { display:flex; justify-content:space-between; align-items:center; gap:16px; flex-wrap:wrap; padding-top:24px; font:400 12px/20px var(--font-sans); color:var(--ink-subtle); }
  .footer-legal .mono { font-family:var(--font-mono); text-transform:uppercase; letter-spacing:0.02em; }

  /* Responsive */
  @media (max-width: 1279px) {
    .nav-inner { flex-wrap:wrap; height:auto; min-height:64px; padding-top:8px; row-gap:0; }
    .nav-links { order:3; flex-basis:100%; justify-content:flex-start; gap:24px; overflow-x:auto; }
    .nav-links a { height:44px; white-space:nowrap; }
  }
  @media (max-width: 991px) {
    .band-pad, .hero-band, .page-head { padding:40px 0; }
    .detail-layout { grid-template-columns:minmax(0, 1fr); }
    .meta-grid { grid-template-columns:repeat(2, minmax(0, 1fr)); }
    .meta-item:nth-child(3) { padding-left:0; border-left:0; }
    .meta-item:nth-child(n+3) { margin-top:20px; border-top:1px solid var(--hairline); }
    .footer-grid { grid-template-columns:repeat(2, minmax(0, 1fr)); }
    .entry-grid { grid-template-columns:minmax(0, 1fr); gap:16px; }
    .entry-card { min-height:0; padding:24px; }
  }
  @media (max-width: 767px) {
    .container { padding:0 16px; }
    .nav-inner { min-height:60px; gap:8px 12px; padding-top:8px; }
    .brand { font-size:15px; white-space:nowrap; gap:8px; }
    .brand-mark { width:22px; height:auto; }
    .nav-links { gap:20px; }
    .nav-links a { height:40px; font-size:15px; }
    .nav-meta { display:none; }
    .btn-nav { padding:8px 12px; font-size:14px; white-space:nowrap; flex:none; }
    .band-pad, .hero-band, .page-head { padding:32px 0; }
    .page-body { padding-bottom:40px; }
    .project-table { display:block; overflow-x:auto; }
    .api-block pre { padding:16px; font-size:12px; line-height:18px; }
    .hero-stats { grid-template-columns:repeat(3, minmax(0, 1fr)); margin-top:32px; }
    .hero-stat { padding:16px 12px 0 0; }
    .hero-stat + .hero-stat { padding-left:12px; }
    .stat-value { font-size:30px; line-height:36px; }
    .search-form { gap:10px; }
    .search-field, .filter-field { flex:1 1 100%; width:100%; }
    .search-form .btn { width:100%; }
    .clear-link { margin-left:0; padding:6px 0; }
    .table-card { background:transparent; box-shadow:none; overflow:visible; }
    .table-scroll { overflow:visible; }
    .obs-table, .obs-table tbody, .obs-table tr, .obs-table td { display:block; width:100%; }
    .obs-table thead { display:none; }
    .obs-table tbody tr { background:var(--canvas); box-shadow:var(--shadow-2); margin-bottom:16px; padding:20px; display:grid; grid-template-columns:repeat(2, minmax(0, 1fr)); gap:12px 16px; }
    .obs-table tbody td { padding:0; border:0; white-space:normal; }
    .obs-table tbody td::before { content:attr(data-label); display:block; margin-bottom:3px; font:400 10px/16px var(--font-mono); text-transform:uppercase; letter-spacing:0.04em; color:var(--ink-muted); }
    .obs-table tbody tr:hover td { background:transparent; }
    .col-title { grid-column:1 / -1; }
    .col-open { grid-column:1 / -1; text-align:left; padding-top:4px; }
    .col-open::before { display:none !important; }
    .col-id::before, .col-type::before, .col-time::before, .col-project::before, .col-files::before { display:block; }
    .digest-band { padding-bottom:40px; }
    .digest-card { padding:24px; }
    .model-form { align-items:stretch; }
    .model-field, .model-picker { flex:1 1 100%; width:100%; min-width:0; }
    .model-menu { width:calc(100vw - 48px); }
    .model-form .btn { flex:1 1 auto; }
    .detail-card { padding:24px; }
    .card { padding:24px; }
    .meta-grid { grid-template-columns:minmax(0, 1fr); }
    .meta-item, .meta-item + .meta-item { padding:16px 0 0; border-left:0; border-top:1px solid var(--hairline); }
    .meta-item:first-child { border-top:0; padding-top:0; }
    .meta-item:nth-child(n+3) { margin-top:0; }
    .footer-grid { grid-template-columns:minmax(0, 1fr); gap:32px; }
  }
  @media (max-width: 480px) {
    .hero-stats { grid-template-columns:repeat(3, minmax(0, 1fr)); }
    .stat-value { font-size:24px; line-height:30px; }
    .pill-row { gap:8px; }
    .tab-pill { font-size:14px; padding:10px 14px; }
  }
`;

const BRAND_MARK = `<svg class="brand-mark" width="26" height="22" viewBox="0 0 26 22" aria-hidden="true"><rect x="0" y="1" width="17" height="4" fill="#eb1600"/><rect x="5" y="9" width="21" height="4" fill="#ff3621"/><rect x="0" y="17" width="17" height="4" fill="#eb1600"/></svg>`;

const SEARCH_ICON = `<svg class="field-icon" width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="7" cy="7" r="5" stroke="currentColor" stroke-width="1.5"/><path d="M11 11l3.5 3.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="square"/></svg>`;

const CHEVRON_ICON = `<svg class="field-chevron" width="12" height="8" viewBox="0 0 12 8" fill="none" aria-hidden="true"><path d="M1 1.5L6 6.5L11 1.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="square"/></svg>`;

const FAVICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="#0b2026"/><rect x="6" y="6" width="20" height="4" fill="#eb1600"/><rect x="10" y="14" width="16" height="4" fill="#ff3621"/><rect x="6" y="22" width="20" height="4" fill="#eb1600"/></svg>`;

const MODEL_PICKER_SCRIPT = `(function(){
  function init(root){
    var trigger=root.querySelector('[data-model-trigger]');
    var menu=root.querySelector('[data-model-menu]');
    var hidden=root.querySelector('input[type="hidden"][name="digestModel"]');
    if(!trigger||!menu||!hidden) return;
    var options=Array.prototype.slice.call(menu.querySelectorAll('[data-model-option]'));
    var search=menu.querySelector('[data-model-search]');
    var nameEl=trigger.querySelector('[data-model-name]');
    var specEl=trigger.querySelector('[data-model-spec]');
    var empty=menu.querySelector('[data-model-empty]');
    function setOpen(open){
      menu.hidden=!open;
      trigger.setAttribute('aria-expanded',open?'true':'false');
      if(open&&search){ search.value=''; filter(''); setTimeout(function(){search.focus();},0); }
    }
    function filter(q){
      q=(q||'').trim().toLowerCase();
      var any=false;
      for(var i=0;i<options.length;i++){
        var o=options[i];
        var hit=!q || (o.getAttribute('data-search')||'').indexOf(q)>=0;
        o.hidden=!hit;
        if(hit) any=true;
      }
      if(empty) empty.hidden=any;
    }
    function select(opt){
      hidden.value=opt.getAttribute('data-value')||'';
      for(var i=0;i<options.length;i++){
        var on=options[i]===opt;
        options[i].classList.toggle('is-selected',on);
        options[i].setAttribute('aria-selected',on?'true':'false');
      }
      if(nameEl) nameEl.textContent=opt.getAttribute('data-name')||'';
      if(specEl) specEl.textContent=opt.getAttribute('data-spec')||'';
      setOpen(false);
      trigger.focus();
    }
    trigger.addEventListener('click',function(){ setOpen(menu.hidden); });
    menu.addEventListener('click',function(event){
      var opt=event.target.closest('[data-model-option]');
      if(opt){ event.preventDefault(); select(opt); return; }
      if(event.target.closest('[data-model-close]')) setOpen(false);
    });
    if(search) search.addEventListener('input',function(){ filter(search.value); });
    document.addEventListener('click',function(event){ if(!root.contains(event.target)) setOpen(false); });
    document.addEventListener('keydown',function(event){ if(event.key==='Escape') setOpen(false); });
  }
  document.querySelectorAll('[data-model-picker]').forEach(init);
})();`;

const VALID_TYPES = new Set([
  "decision",
  "bugfix",
  "feature",
  "refactor",
  "discovery",
  "change",
  "security_alert",
  "note",
]);

function typeClass(type: string): string {
  return VALID_TYPES.has(type) ? `type-${type}` : "type-note";
}

function typeLabel(type: string): string {
  return VALID_TYPES.has(type) ? type : "note";
}

function layout(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=DM+Mono:wght@400;500&family=DM+Sans:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>${PAGE_STYLE}</style>
</head>
<body>
${body}
<script>${MODEL_PICKER_SCRIPT}</script>
</body>
</html>`;
}

/** Top-level viewer pages, each served at its own path. */
export type ViewerPage = "home" | "observations" | "projects" | "api" | "observation" | "not-found";

const NAV_ITEMS: ReadonlyArray<{ key: ViewerPage; href: string; label: string }> = [
  { key: "observations", href: "/observations", label: "Observations" },
  { key: "projects", href: "/projects", label: "Projects" },
  { key: "api", href: "/api", label: "API" },
];

function navLink(item: { key: ViewerPage; href: string; label: string }, page: ViewerPage): string {
  const current = item.key === page;
  return `<a href="${item.href}"${current ? ' aria-current="page"' : ""}>${item.label}</a>`;
}

function topNav(page: ViewerPage): string {
  return `<header class="top-nav">
  <div class="container nav-inner">
    <a class="brand" href="/">${BRAND_MARK}<span class="brand-name">pi-mem memory viewer</span></a>
    <nav class="nav-links" aria-label="Viewer navigation">
      ${NAV_ITEMS.map((item) => navLink(item, page)).join("\n      ")}
    </nav>
    <div class="nav-actions">
      <span class="nav-meta">LOCAL · READ-ONLY</span>
      <a class="btn btn-primary btn-nav" href="/observations">Explore memory</a>
    </div>
  </div>
</header>`;
}

function footer(stats: { observations: number; sessions: number; projects: number }): string {
  return `<footer class="footer">
  <div class="container">
    <div class="footer-grid">
      <div class="footer-brand">
        <a class="brand" href="/">${BRAND_MARK}<span class="brand-name">pi-mem memory viewer</span></a>
        <p>Persistent cross-session memory for Pi. Observations are compressed locally, stored in SQLite with FTS5, and never synced anywhere.</p>
      </div>
      <div>
        <h3>Viewer</h3>
        <ul>
          <li><a href="/">Home</a></li>
          <li><a href="/observations">All observations</a></li>
          <li><a href="/projects">Projects</a></li>
          <li><a href="/api">JSON API</a></li>
        </ul>
      </div>
      <div>
        <h3>Memory</h3>
        <ul>
          <li>Observations <span class="footer-val">${stats.observations}</span></li>
          <li>Sessions <span class="footer-val">${stats.sessions}</span></li>
          <li>Projects <span class="footer-val">${stats.projects}</span></li>
        </ul>
      </div>
      <div>
        <h3>Local only</h3>
        <ul>
          <li>Loopback 127.0.0.1</li>
          <li>Read-only GET viewer</li>
          <li>No cloud sync</li>
        </ul>
      </div>
    </div>
    <div class="footer-legal">
      <span>pi-mem memory viewer · persistent memory for Pi</span>
      <span class="mono">Local · Read-only</span>
    </div>
  </div>
</footer>`;
}

function renderInlineMarkdown(escaped: string): string {
  return escaped.replace(/`([^`]+)`/g, "<code>$1</code>").replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
}

function renderDigestBody(markdown: string): string {
  const out: string[] = [];
  let inList = false;
  const flush = () => {
    if (inList) {
      out.push("</ul>");
      inList = false;
    }
  };
  for (const raw of markdown.replace(/\r\n/g, "\n").split("\n")) {
    const line = raw.trim();
    if (!line) {
      flush();
      continue;
    }
    const heading = line.match(/^(#{1,3})\s+(.*)$/);
    if (heading) {
      flush();
      const tag = heading[1]!.length <= 2 ? "h3" : "h4";
      out.push(`<${tag}>${renderInlineMarkdown(escapeHtml(heading[2]!))}</${tag}>`);
      continue;
    }
    const bullet = line.match(/^[-*]\s+(.*)$/);
    if (bullet) {
      if (!inList) {
        out.push("<ul>");
        inList = true;
      }
      out.push(`<li>${renderInlineMarkdown(escapeHtml(bullet[1]!))}</li>`);
      continue;
    }
    flush();
    out.push(`<p>${renderInlineMarkdown(escapeHtml(line))}</p>`);
  }
  flush();
  return out.join("\n");
}

export interface ViewerOptions {
  /** Optional getter for the live pi-mem config (embedded in the Pi extension). */
  getConfig?: () => PiMemConfig;
  /** Static config override (primarily for tests). */
  config?: PiMemConfig;
  /** Available Pi models for the AI merge model picker. */
  models?: ModelChoice[];
  /** Current Pi default model label, e.g. "magpie/group/deepseek". */
  currentModel?: string;
  /** Called when the user saves a model from the page/API; empty string means follow Pi current model. */
  onModelChange?: (spec: string) => void | Promise<void>;
  /** Optional handler for "save and re-merge" from the page; only available inside Pi. */
  onDigestRefresh?: (spec: string) => Promise<{ ok: boolean; message?: string }> | { ok: boolean; message?: string };
}

export interface IndexPageOptions extends ViewerOptions {
  project?: string;
  q?: string;
  limit?: number;
  modelNotice?: string;
}

interface PageSharedOptions extends ViewerOptions {
  config?: PiMemConfig;
  modelNotice?: string;
}

interface ModelFormParts {
  modelForm: string;
  effectiveModelLabel: string;
}

function buildModelForm(opts: PageSharedOptions): ModelFormParts {
  const cfg = opts.config ?? loadConfig();
  const cache = readModelCache(cfg.dataDir);
  const availableModels = (opts.models ?? cache.models).slice();
  const currentModelLabel = opts.currentModel ?? cache.current ?? "";
  const selectedModel = (cfg.digestModel ?? "").trim();
  const modelItems: Array<{ value: string; name: string; spec: string; search: string }> = [
    {
      value: "",
      name: "Pi 当前默认模型",
      spec: currentModelLabel ? `跟随 · ${currentModelLabel}` : "跟随 Pi 当前会话模型",
      search: `pi 当前默认模型 default ${currentModelLabel}`.toLowerCase(),
    },
    ...availableModels.map((m) => {
      const raw = (m.label || m.value).trim();
      const parts = raw.split(" · ");
      const name = parts.length > 1 ? parts.slice(1).join(" · ") : raw;
      return {
        value: m.value,
        name,
        spec: m.value,
        search: `${m.value} ${m.provider} ${m.id} ${name}`.toLowerCase(),
      };
    }),
  ];
  if (selectedModel && !modelItems.some((m) => m.value === selectedModel)) {
    modelItems.push({ value: selectedModel, name: "自定义模型", spec: selectedModel, search: selectedModel.toLowerCase() });
  }
  const selectedItem = modelItems.find((m) => m.value === selectedModel) ?? modelItems[0]!;
  const modelOptionsHtml = modelItems
    .map((m) => {
      const selected = m.value === selectedModel;
      return `<li class="model-option${selected ? " is-selected" : ""}" role="option" tabindex="0" aria-selected="${selected ? "true" : "false"}" data-model-option data-value="${escapeHtml(m.value)}" data-name="${escapeHtml(m.name)}" data-spec="${escapeHtml(m.spec)}" data-search="${escapeHtml(m.search)}">
          <span class="model-option-main"><span class="model-option-name">${escapeHtml(m.name)}</span><span class="model-option-spec">${escapeHtml(m.spec)}</span></span>
          <span class="model-option-check" aria-hidden="true">✓</span>
        </li>`;
    })
    .join("\n");
  const effectiveModelLabel = selectedModel || `Pi 当前默认模型${currentModelLabel ? ` (${currentModelLabel})` : ""}`;
  const modelForm = `<form class="model-form" method="post" action="/settings/model">
      <div class="model-picker" data-model-picker>
        <button type="button" class="model-trigger field" data-model-trigger aria-haspopup="listbox" aria-expanded="false">
          <span class="model-trigger-name" data-model-name>${escapeHtml(selectedItem.name)}</span>
          <span class="model-trigger-spec" data-model-spec>${escapeHtml(selectedItem.spec)}</span>
          ${CHEVRON_ICON}
        </button>
        <div class="model-menu" data-model-menu role="listbox" aria-label="AI merge model" hidden>
          <input class="model-menu-search" data-model-search type="search" placeholder="搜索模型…" aria-label="搜索模型">
          <ul class="model-options">${modelOptionsHtml}</ul>
          <div class="model-empty" data-model-empty hidden>没有匹配的模型</div>
        </div>
        <input type="hidden" name="digestModel" value="${escapeHtml(selectedModel)}">
      </div>
      <button class="btn btn-primary" type="submit">保存模型</button>
      ${opts.onDigestRefresh ? `<button class="btn btn-dark" type="submit" name="refresh" value="1">保存并重新合并</button>` : ""}
      <span class="model-note">AI 合并记忆当前使用：${escapeHtml(effectiveModelLabel)}</span>
    </form>
    ${opts.modelNotice ? `<div class="model-notice">${escapeHtml(opts.modelNotice)}</div>` : ""}`;
  return { modelForm, effectiveModelLabel };
}

function digestSectionHtml(store: MemoryStore, projects: Array<{ project: string; project_name: string }>, opts: PageSharedOptions): string {
  const { modelForm } = buildModelForm(opts);
  const digestEntries: Array<{ project: string; name: string; digest: MemoryDigest }> = [];
  for (const p of projects) {
    const d = store.getDigest(p.project);
    if (d) digestEntries.push({ project: p.project, name: p.project_name || p.project, digest: d });
  }
  return `<section class="band band-white digest-band" id="digest">
  <div class="container">
    <div class="section-head">
      <div>
        <p class="eyebrow">AI-merged memory</p>
        <h2 class="heading-section">Consolidated project memory</h2>
      </div>
    </div>
    ${modelForm}
    ${digestEntries.length
      ? digestEntries
          .map(
            ({ name, digest }) => `<article class="digest-card">
      <div class="digest-meta"><span>${escapeHtml(name)}</span><span>AI-merged from ${digest.observation_count} observation${
        digest.observation_count === 1 ? "" : "s"
      } · updated ${escapeHtml(formatTime(digest.updated_at))}${digest.model ? ` · ${escapeHtml(digest.model)}` : ""}</span></div>
      <div class="md-body">${renderDigestBody(digest.content)}</div>
    </article>`,
          )
          .join("\n")
      : `<div class="empty-card">
      <h3 class="heading-lg">No merged digest yet.</h3>
      <p class="body muted">Inside Pi run <code>/mem digest refresh</code> to AI-merge this project's observations into a consolidated memory.</p>
    </div>`}
  </div>
</section>`;
}

/** Home page: overview + entry cards to the three separate pages + AI digest. */
export function renderIndexPage(store: MemoryStore, opts: IndexPageOptions = {}): string {
  const stats = store.stats();
  const projects = store.listProjects();
  const body = `${topNav("home")}
<section class="band band-white hero-band">
  <div class="container">
    <p class="eyebrow">Pi-mem · Local memory index</p>
    <h1 class="display"><span class="brand-red">pi-mem</span> memory viewer</h1>
    <p class="body-lg hero-sub">Every working session leaves a trace. Browse the structured observations pi-mem captured on this machine — read-only, loopback-only, never synced.</p>
    <div class="hero-stats">
      <div class="hero-stat"><span class="stat-label">Observations</span><span class="stat-value">${stats.observations}</span></div>
      <div class="hero-stat"><span class="stat-label">Sessions</span><span class="stat-value">${stats.sessions}</span></div>
      <div class="hero-stat"><span class="stat-label">Projects</span><span class="stat-value">${stats.projects}</span></div>
    </div>
  </div>
</section>
<section class="band band-warm band-pad">
  <div class="container">
    <div class="section-head">
      <div>
        <p class="eyebrow">Explore</p>
        <h2 class="heading-section">Three ways into your memory</h2>
      </div>
    </div>
    <div class="entry-grid">
      <a class="entry-card" href="/observations">
        <p class="eyebrow">Stored observations</p>
        <h3>Observations</h3>
        <p>Search, filter and read every structured observation captured across sessions.</p>
        <span class="entry-stat">${stats.observations} observations</span>
      </a>
      <a class="entry-card" href="/projects">
        <p class="eyebrow">Indexed by directory</p>
        <h3>Projects</h3>
        <p>Browse memory by working directory and jump straight into a project's history.</p>
        <span class="entry-stat">${stats.projects} projects</span>
      </a>
      <a class="entry-card" href="/api">
        <p class="eyebrow">Local read-only endpoints</p>
        <h3>API</h3>
        <p>Query the same observations as JSON for scripts and local tooling.</p>
        <span class="entry-stat">JSON · loopback only</span>
      </a>
    </div>
  </div>
</section>
${digestSectionHtml(store, projects, opts)}
${footer(stats)}`;
  return layout("pi-mem memory viewer", body);
}

/** Observations page: search, project filter and the full observation index. */
export function renderObservationsPage(store: MemoryStore, opts: IndexPageOptions = {}): string {
  const limit = Math.max(1, Math.min(opts.limit ?? 100, 500));
  const observations = store.searchObservations({
    query: opts.q || undefined,
    project: opts.project || undefined,
    limit,
  });
  const stats = store.stats(opts.project || undefined);
  const projects = store.listProjects();
  const projectOptions = [
    `<option value="">All projects</option>`,
    ...projects.map(
      (p) =>
        `<option value="${escapeHtml(p.project)}"${p.project === opts.project ? " selected" : ""}>${escapeHtml(
          p.project_name || p.project,
        )} (${p.observations})</option>`,
    ),
  ].join("");

  const rows = observations
    .map((o) => {
      const files = [...new Set([...o.files_modified, ...o.files_read])].slice(0, 3);
      const fileNames = files.map((f) => f.split(/[\\/]/).pop() || f);
      const [datePart, timePart] = formatTime(o.created_at).split(" ");
      return `<tr>
        <td class="col-id cell-id" data-label="ID"><a href="/observation/${o.id}">#${o.id}</a></td>
        <td class="col-type" data-label="Type"><span class="type-badge ${typeClass(o.type)}">${escapeHtml(typeLabel(o.type))}</span></td>
        <td class="col-title" data-label="Observation">
          <a class="obs-title" href="/observation/${o.id}">${escapeHtml(o.title)}</a>
          ${o.subtitle ? `<div class="obs-sub">${escapeHtml(o.subtitle)}</div>` : ""}
        </td>
        <td class="col-time cell-time" data-label="When"><span class="nowrap">${escapeHtml(datePart ?? formatTime(o.created_at))}</span><br><span class="nowrap">${escapeHtml(timePart ?? "")}</span></td>
        <td class="col-project cell-project" data-label="Project">${escapeHtml(o.project_name || o.project)}</td>
        <td class="col-files cell-files" data-label="Files"${files.length ? ` title="${escapeHtml(files.join(", "))}"` : ""}>${escapeHtml(fileNames.join(", ") || "—")}</td>
        <td class="col-open cell-open"><a class="link-arrow" href="/observation/${o.id}">Open <span class="arrow" aria-hidden="true">→</span></a></td>
      </tr>`;
    })
    .join("\n");

  const hasFilters = Boolean(opts.q || opts.project);
  const body = `${topNav("observations")}
<section class="band band-white page-head">
  <div class="container">
    <p class="eyebrow">Stored observations</p>
    <h1 class="display-lg">${opts.q ? `Results for “${escapeHtml(opts.q)}”` : "Memory index"}</h1>
    <p class="body-lg hero-sub">Every structured observation captured by pi-mem, searchable by keyword and project.</p>
  </div>
</section>
<section class="band band-warm band-pad page-body">
  <div class="container">
    <form class="search-form" method="get" action="/observations">
      <label class="field search-field">
        <span class="sr-only">Search observations</span>
        ${SEARCH_ICON}
        <input type="search" name="q" placeholder="Search observations…" value="${escapeHtml(opts.q ?? "")}">
      </label>
      <label class="field filter-field">
        <span class="sr-only">Project</span>
        <select name="project">${projectOptions}</select>
        ${CHEVRON_ICON}
      </label>
      <button class="btn btn-primary" type="submit">Search</button>
      ${hasFilters ? `<a class="link-arrow clear-link" href="/observations">Clear filters <span class="arrow" aria-hidden="true">→</span></a>` : ""}
    </form>
    ${
      observations.length === 0
        ? `<div class="empty-card">
      <h3 class="heading-lg">No observations found.</h3>
      <p class="body muted">Try broader keywords or clear the filters to see every stored observation.</p>
      ${hasFilters ? `<p style="margin:16px 0 0"><a class="link-arrow" href="/observations">Browse all observations <span class="arrow" aria-hidden="true">→</span></a></p>` : ""}
    </div>`
        : `<div class="table-card">
      <div class="table-scroll">
        <table class="obs-table">
          <thead><tr><th>ID</th><th>Type</th><th>Observation</th><th>When</th><th>Project</th><th>Files</th><th><span class="sr-only">Open</span></th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    </div>`
    }
  </div>
</section>
${footer(stats)}`;
  return layout("Observations · pi-mem", body);
}

/** Projects page: project pills and per-project counts, linking into Observations. */
export function renderProjectsPage(store: MemoryStore, opts: IndexPageOptions = {}): string {
  const stats = store.stats();
  const projects = store.listProjects();
  const projectPills = [
    `<a class="tab-pill${!opts.project ? " active" : ""}" href="/observations">All projects</a>`,
    ...projects.map((p) => {
      const active = opts.project === p.project;
      const href = `/observations?project=${encodeURIComponent(p.project)}`;
      return `<a class="tab-pill${active ? " active" : ""}" href="${escapeHtml(href)}">${escapeHtml(
        p.project_name || p.project,
      )} <span class="pill-count">${p.observations}</span></a>`;
    }),
  ].join("\n");
  const projectRows = projects
    .map((p) => {
      const href = `/observations?project=${encodeURIComponent(p.project)}`;
      return `<tr>
        <td><a href="${escapeHtml(href)}">${escapeHtml(p.project_name || p.project)}</a></td>
        <td class="mono">${escapeHtml(p.project)}</td>
        <td class="num">${p.observations}</td>
        <td class="num">${escapeHtml(formatTime(p.last_at))}</td>
        <td><a class="link-arrow" href="${escapeHtml(href)}">View <span class="arrow" aria-hidden="true">→</span></a></td>
      </tr>`;
    })
    .join("\n");

  const body = `${topNav("projects")}
<section class="band band-white page-head">
  <div class="container">
    <p class="eyebrow">Projects</p>
    <h1 class="display-lg">Browse memory by project</h1>
    <p class="body-lg hero-sub">Each project keeps its own observation index, keyed by its working directory.</p>
  </div>
</section>
<section class="band band-navy band-pad">
  <div class="container">
    <div class="pill-row">${projectPills}</div>
    <p class="pill-note">${projects.length} project${projects.length === 1 ? "" : "s"} with stored observations</p>
  </div>
</section>
<section class="band band-warm band-pad page-body">
  <div class="container">
    <h2 class="heading-section">Project index</h2>
    ${
      projects.length
        ? `<div class="table-card"><div class="table-scroll"><table class="project-table">
          <thead><tr><th>Name</th><th>Path</th><th>Observations</th><th>Last activity</th><th><span class="sr-only">Open</span></th></tr></thead>
          <tbody>${projectRows}</tbody>
        </table></div></div>`
        : `<div class="empty-card"><h3 class="heading-lg">No projects yet.</h3><p class="body muted">Start a Pi session to record the first observation.</p></div>`
    }
  </div>
</section>
${footer(stats)}`;
  return layout("Projects · pi-mem", body);
}

/** API page: endpoint reference with live counts. */
export function renderApiPage(store: MemoryStore): string {
  const stats = store.stats();
  const sample = store.searchObservations({ limit: 1 })[0];
  const body = `${topNav("api")}
<section class="band band-white page-head">
  <div class="container">
    <p class="eyebrow">Local read-only endpoints</p>
    <h1 class="display-lg">JSON API</h1>
    <p class="body-lg hero-sub">Query observations over loopback HTTP. All endpoints are read-only GET except explicit model settings.</p>
  </div>
</section>
<section class="band band-warm band-pad page-body">
  <div class="container">
    <div class="table-card"><div class="table-scroll"><table class="project-table">
      <thead><tr><th>Endpoint</th><th>Returns</th></tr></thead>
      <tbody>
        <tr><td class="mono">GET /api/observations</td><td>Observation list; supports <span class="mono">q</span>, <span class="mono">project</span>, <span class="mono">limit</span></td></tr>
        <tr><td class="mono">GET /api/observations/:id</td><td>Single observation by ID</td></tr>
        <tr><td class="mono">GET /api/model</td><td>Current AI merge model configuration</td></tr>
        <tr><td class="mono">POST /api/model</td><td>Set the AI merge model (JSON <span class="mono">{"digestModel":"..."}</span>)</td></tr>
      </tbody>
    </table></div></div>
    <div class="api-block">
      <h2 class="heading-section">Example</h2>
      <pre><span class="c"># Search observations for a keyword, capped at 10</span>
curl "http://127.0.0.1:37788/api/observations?q=sqlite&amp;limit=10"

<span class="c"># Current store: ${stats.observations} observations, ${stats.sessions} sessions, ${stats.projects} projects</span>
${escapeHtml(JSON.stringify({ format: "pi-mem-viewer", observations: sample ? [sample] : [] }, null, 2))}</pre>
    </div>
  </div>
</section>
${footer(stats)}`;
  return layout("API · pi-mem", body);
}

export function renderObservationPage(
  o: Observation,
  stats: { observations: number; sessions: number; projects: number } = { observations: 0, sessions: 0, projects: 0 },
): string {
  const list = (items: string[], asPath = false) =>
    items.length
      ? `<ul class="item-list">${items
          .map((i) => `<li>${asPath ? `<span class="file-path">${escapeHtml(i)}</span>` : escapeHtml(i)}</li>`)
          .join("")}</ul>`
      : `<p class="none-note">None recorded.</p>`;
  const concepts = o.concepts.length
    ? `<div class="concept-row">${o.concepts.map((c) => `<span class="concept-tag">${escapeHtml(c)}</span>`).join("")}</div>`
    : `<p class="none-note">None recorded.</p>`;

  const body = `${topNav("observation")}
<section class="band band-white detail-hero">
  <div class="container">
    <a class="link-arrow back-link" href="/observations"><span class="arrow" aria-hidden="true">←</span> Back to observations</a>
    <p class="eyebrow">Observation #${o.id} · ${escapeHtml(typeLabel(o.type))}</p>
    <h1 class="detail-title">${escapeHtml(o.title)}</h1>
    ${o.subtitle ? `<p class="body-lg detail-sub">${escapeHtml(o.subtitle)}</p>` : ""}
    <dl class="meta-grid">
      <div class="meta-item"><dt>When</dt><dd>${escapeHtml(formatTime(o.created_at))}</dd></div>
      <div class="meta-item"><dt>Project</dt><dd>${escapeHtml(o.project_name || o.project)}</dd></div>
      <div class="meta-item"><dt>Session</dt><dd>${escapeHtml(o.session_id || "—")}</dd></div>
      <div class="meta-item"><dt>Source</dt><dd>${escapeHtml(o.source)} · ${escapeHtml(o.summary_source)}</dd></div>
    </dl>
  </div>
</section>
<section class="band band-warm band-pad">
  <div class="container detail-layout">
    <article class="card detail-card">
      <p class="eyebrow">Narrative</p>
      <div class="narrative">${escapeHtml(o.narrative || "(none)")}</div>
    </article>
    <aside class="detail-side">
      <article class="card">
        <p class="eyebrow">Facts</p>
        ${list(o.facts)}
      </article>
      <article class="card">
        <p class="eyebrow">Files modified</p>
        ${list(o.files_modified, true)}
      </article>
      <article class="card">
        <p class="eyebrow">Files read</p>
        ${list(o.files_read, true)}
      </article>
      <article class="card">
        <p class="eyebrow">Concepts</p>
        ${concepts}
      </article>
    </aside>
  </div>
</section>
${footer(stats)}`;
  return layout(`pi-mem #${o.id}`, body);
}

export function renderNotFoundPage(): string {
  const body = `${topNav("not-found")}
<section class="band band-white band-pad">
  <div class="container">
    <p class="eyebrow">Not found</p>
    <h1 class="display-lg">Observation not found.</h1>
    <p class="body-lg hero-sub">The record may have been deleted or the ID is out of range.</p>
    <p style="margin-top:24px"><a class="link-arrow" href="/observations">Back to all observations <span class="arrow" aria-hidden="true">→</span></a></p>
  </div>
</section>
${footer({ observations: 0, sessions: 0, projects: 0 })}`;
  return layout("Not found · pi-mem", body);
}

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
          send(
            200,
            "application/json; charset=utf-8",
            JSON.stringify(
              {
                format: "pi-mem-viewer-model",
                digestModel: config.digestModel || "",
                currentModel: opts.currentModel ?? readModelCache(config.dataDir).current ?? null,
                models: cachedModels,
                canRefresh: Boolean(opts.onDigestRefresh),
              },
              null,
              2,
            ),
          );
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
            res.writeHead(303, {
              location: "/?model=error&msg=" + encodeURIComponent("Invalid model spec") + "#digest",
              "cache-control": "no-store",
            });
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
          send(
            error ? 500 : 200,
            "application/json; charset=utf-8",
            JSON.stringify({ ok: !error, digestModel: spec, refreshed, error: error ?? null }),
          );
          return;
        }
        const location = error
          ? `/?model=error&msg=${encodeURIComponent(error.slice(0, 200))}#digest`
          : refreshed
            ? "/?model=refreshed#digest"
            : "/?model=saved#digest";
        res.writeHead(303, {
          location,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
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
        const project = url.searchParams.get("project") || undefined;
        const q = url.searchParams.get("q") || undefined;
        if ((project || q) && !url.searchParams.has("model")) {
          const target = new URL("/observations", "http://127.0.0.1");
          if (q) target.searchParams.set("q", q);
          if (project) target.searchParams.set("project", project);
          res.writeHead(303, { location: target.pathname + target.search, "cache-control": "no-store" });
          res.end();
          return;
        }
        const modelParam = url.searchParams.get("model");
        let modelNotice: string | undefined;
        if (modelParam === "saved") modelNotice = "模型设置已保存。下次自动 AI 合并或 /mem digest refresh 生效。";
        else if (modelParam === "refreshed") modelNotice = "模型已保存，AI 合并摘要已重新生成。";
        else if (modelParam === "error") modelNotice = `模型保存或重新合并失败：${url.searchParams.get("msg") ?? "unknown error"}`;
        send(
          200,
          "text/html; charset=utf-8",
          renderIndexPage(store, {
            config,
            models: cachedModels,
            currentModel: opts.currentModel,
            onDigestRefresh: opts.onDigestRefresh,
            modelNotice,
          }),
        );
        return;
      }
      if (url.pathname === "/observations") {
        const project = url.searchParams.get("project") || undefined;
        const q = url.searchParams.get("q") || undefined;
        const limit = Number(url.searchParams.get("limit") ?? 100);
        send(200, "text/html; charset=utf-8", renderObservationsPage(store, { project, q, limit }));
        return;
      }
      if (url.pathname === "/projects") {
        const project = url.searchParams.get("project") || undefined;
        send(200, "text/html; charset=utf-8", renderProjectsPage(store, { project }));
        return;
      }
      if (url.pathname === "/api") {
        send(200, "text/html; charset=utf-8", renderApiPage(store));
        return;
      }
      if (url.pathname === "/api/observations") {
        const project = url.searchParams.get("project") || undefined;
        const q = url.searchParams.get("q") || undefined;
        const limit = Number(url.searchParams.get("limit") ?? 50);
        const observations = store.searchObservations({ query: q, project, limit });
        send(200, "application/json; charset=utf-8", JSON.stringify({ format: "pi-mem-viewer", observations }, null, 2));
        return;
      }
      const detail = url.pathname.match(/^\/observation\/(\d+)$/);
      if (detail) {
        const obs = store.getObservation(Number(detail[1]));
        if (!obs) {
          send(404, "text/html; charset=utf-8", renderNotFoundPage());
          return;
        }
        send(200, "text/html; charset=utf-8", renderObservationPage(obs, store.stats()));
        return;
      }
      const apiDetail = url.pathname.match(/^\/api\/observations\/(\d+)$/);
      if (apiDetail) {
        const obs = store.getObservation(Number(apiDetail[1]));
        if (!obs) {
          send(404, "application/json; charset=utf-8", JSON.stringify({ error: "not_found" }));
          return;
        }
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

/** Start the viewer on loopback. */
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
        close: () =>
          new Promise<void>((res2) => {
            server.close(() => res2());
            server.closeAllConnections?.();
          }),
      });
    });
  });
}
