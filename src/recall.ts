import path from "node:path";
import type { PiMemConfig } from "./config.ts";
import type { MemoryStore } from "./db.ts";
import { sanitizeInline, sanitizeText } from "./redact.ts";
import type { Observation, ObservationInput, ObservationType } from "./types.ts";

export function formatTime(ms: number): string {
  try {
    return new Date(ms).toISOString().replace("T", " ").slice(0, 16) + "Z";
  } catch {
    return String(ms);
  }
}

export function escapeCell(value: string, max = 60): string {
  const single = value.replace(/\s+/g, " ").replace(/\|/g, "\\|").trim();
  return single.length > max ? single.slice(0, max - 1) + "…" : single;
}

export function shortSession(sessionId: string): string {
  if (!sessionId) return "-";
  return sessionId.length > 10 ? sessionId.slice(0, 8) : sessionId;
}

/** Parse relative ("7d", "24h", "30m") or absolute date strings into epoch ms. */
export function parseSince(spec?: string, now = Date.now()): number | undefined {
  if (!spec) return undefined;
  const s = spec.trim();
  if (!s) return undefined;
  const rel = s.match(/^(\d+)\s*(m|h|d|w)$/i);
  if (rel) {
    const n = Number(rel[1]);
    const unit = rel[2]!.toLowerCase();
    const mult = unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : unit === "d" ? 86_400_000 : 604_800_000;
    return now - n * mult;
  }
  if (/^\d{10,16}$/.test(s)) {
    const n = Number(s);
    return s.length <= 10 ? n * 1000 : n;
  }
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Build the compact progressive-disclosure index injected into the system prompt.
 * The section itself is XML-wrapped by Pi under the key `pi-mem-context`.
 */
export function buildContextBlock(store: MemoryStore, project: string, config: PiMemConfig): string | null {
  if (!project) return null;
  const recent =
    config.maxContextObservations > 0
      ? store.recentObservations({ project, limit: config.maxContextObservations })
      : [];
  const digest = store.getDigest(project);
  if (recent.length === 0 && !digest) return null;
  const stats = store.stats(project);
  const projectName = path.basename(project) || project;

  const header =
    `pi-mem persistent memory for project "${projectName}" (${project}): ` +
    `${stats.observations} observation${stats.observations === 1 ? "" : "s"} across ${stats.sessions} session${stats.sessions === 1 ? "" : "s"}. ` +
    (digest ? `An AI-merged digest covers all stored observations; the recent index follows it. ` : `This is a short index, not full records. `) +
    `Recall on demand: mem_search → mem_timeline → mem_get_observations; save important decisions with mem_save.`;
  const footerFor = (count: number) =>
    `Showing the ${count} most recent of ${stats.observations}. Use mem_search for older or specific records.`;

  const bullets = recent.map((o) => {
    const files = [...o.files_modified, ...o.files_read].slice(0, 2);
    const meta = [o.subtitle, files.length ? `files: ${files.join(", ")}` : ""].filter(Boolean).join("; ");
    return `- #${o.id} [${o.type}] ${sanitizeInline(o.title, true, 96)} (${formatTime(o.created_at)})` + (meta ? ` — ${sanitizeInline(meta, true, 140)}` : "");
  });

  const digestCap = Math.max(400, Math.min(1600, Math.floor(config.maxContextChars * 0.5)));
  const digestBody = digest
    ? digest.content.length > digestCap
      ? digest.content.slice(0, digestCap - 1) + "…"
      : digest.content
    : "";
  const digestSection = digest
    ? `## AI-merged memory digest (${digest.observation_count} observation${digest.observation_count === 1 ? "" : "s"}, updated ${formatTime(digest.updated_at)})\n${digestBody}`
    : "";

  const compose = (items: string[]): string => {
    const hidden = Math.max(0, stats.observations - items.length);
    const lines = [header];
    if (digestSection) lines.push("", digestSection);
    if (items.length > 0) {
      lines.push("");
      if (digestSection) lines.push("## Recent observations index");
      lines.push(...items);
      if (hidden > 0) lines.push(`… (${hidden} older observation${hidden === 1 ? "" : "s"} not shown)`);
      lines.push("", footerFor(items.length));
    }
    return lines.join("\n");
  };

  let shown = [...bullets];
  let text = compose(shown);
  while (shown.length > 1 && text.length > config.maxContextChars) {
    shown.pop();
    text = compose(shown);
  }
  if (text.length > config.maxContextChars) {
    // Last resort: hard trim the header-preserving block.
    const budget = config.maxContextChars;
    text = budget > 20 ? text.slice(0, budget - 1) + "…" : text.slice(0, budget);
  }
  return text;
}

export interface SearchParams {
  query?: string;
  limit?: number;
  type?: string;
  scope?: "project" | "all";
  project?: string;
  since?: string;
  sessionId?: string;
}

export interface SearchOutcome {
  text: string;
  details: {
    query: string;
    project?: string;
    count: number;
    ids: number[];
  };
}

export function runSearch(
  store: MemoryStore,
  params: SearchParams,
  ctxProject: string,
  config: PiMemConfig,
  now = Date.now(),
): SearchOutcome {
  const scope = params.scope === "all" ? "all" : "project";
  const project = scope === "all" ? params.project : params.project || ctxProject;
  const query = (params.query ?? "").trim();
  const limitRaw = Number(params.limit ?? config.searchLimit);
  const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(Math.trunc(limitRaw), 50)) : config.searchLimit;
  const sinceMs = parseSince(params.since, now);
  const observations = store.searchObservations({
    query: query || undefined,
    limit,
    type: params.type,
    project,
    sessionId: params.sessionId,
    sinceMs,
  });
  const scopeLabel = scope === "all" ? "all projects" : `project ${project}`;
  const filterNotes: string[] = [];
  if (params.type) filterNotes.push(`type=${params.type}`);
  if (params.since) filterNotes.push(`since=${params.since}`);
  if (params.sessionId) filterNotes.push(`session=${shortSession(params.sessionId)}`);
  const filterSuffix = filterNotes.length ? ` (${filterNotes.join(", ")})` : "";

  if (observations.length === 0) {
    const text = [
      `No pi-mem observations found for ${query ? `"${query}"` : "current filters"} in ${scopeLabel}${filterSuffix}.`,
      scope === "project" ? `Try broader keywords, mem_search({query, scope: "all"}), or mem_timeline/ recent memories.` : `Try broader keywords or check available tools.`,
    ].join("\n");
    return { text, details: { query, project, count: 0, ids: [] } };
  }

  const rows = observations.map((o) => {
    const files = [...o.files_modified, ...o.files_read];
    const fileLabel = files.length ? files.map((f) => f.split("/").pop() || f).slice(0, 3).join(", ") : "-";
    return `| #${o.id} | ${o.type} | ${escapeCell(o.title, 70)} | ${formatTime(o.created_at)} | ${shortSession(o.session_id)} | ${escapeCell(fileLabel, 40)} |`;
  });
  const text = [
    `pi-mem search: ${query ? `"${query}"` : "(filters only)"} — ${observations.length} result${observations.length === 1 ? "" : "s"} in ${scopeLabel}${filterSuffix}`,
    "",
    "| ID | Type | Title | When | Session | Files |",
    "|---|---|---|---|---|---|",
    ...rows,
    "",
    `Next: mem_get_observations({ ids: [${observations.map((o) => o.id).join(", ")}] }) for full records, or mem_timeline({ anchor: ${observations[0]!.id} }) for surrounding context.`,
  ].join("\n");
  return { text, details: { query, project, count: observations.length, ids: observations.map((o) => o.id) } };
}

export interface TimelineParams {
  anchor?: string | number;
  query?: string;
  depthBefore?: number;
  depthAfter?: number;
  scope?: "project" | "all";
  project?: string;
}

export interface TimelineOutcome {
  text: string;
  details: { anchorId: number | null; project?: string; ids: number[] };
}

export function runTimeline(
  store: MemoryStore,
  params: TimelineParams,
  ctxProject: string,
  config: PiMemConfig,
): TimelineOutcome {
  const scope = params.scope === "all" ? "all" : "project";
  const requestedProject = params.project || ctxProject;
  const before = clampDepth(params.depthBefore, config.timelineDepth);
  const after = clampDepth(params.depthAfter, config.timelineDepth);
  const anchorRaw = params.anchor;

  let anchor: Observation | null = null;

  if (anchorRaw !== undefined && anchorRaw !== null && String(anchorRaw).trim() !== "") {
    const anchorStr = String(anchorRaw).trim();
    if (/^\d+$/.test(anchorStr)) {
      anchor = store.getObservation(Number(anchorStr));
      if (!anchor) {
        return {
          text: `pi-mem timeline: observation #${anchorStr} not found.`,
          details: { anchorId: null, ids: [] },
        };
      }
    } else if (/^S/i.test(anchorStr)) {
      const sessionId = anchorStr.slice(1);
      anchor = store.getSessionFirstObservation(sessionId);
      if (!anchor) {
        return {
          text: `pi-mem timeline: no observations found for session ${sessionId}.`,
          details: { anchorId: null, ids: [] },
        };
      }
    } else {
      const timeMs = parseSince(anchorStr);
      if (timeMs === undefined) {
        return {
          text: `pi-mem timeline: invalid anchor "${anchorStr}". Use an observation ID (e.g. 12), S<session-id>, ISO timestamp, or query.`,
          details: { anchorId: null, ids: [] },
        };
      }
      anchor = store.findNearestObservation(requestedProject, timeMs);
      if (!anchor) {
        return {
          text: `pi-mem timeline: no observations near ${anchorStr} in project ${requestedProject}.`,
          details: { anchorId: null, ids: [] },
        };
      }
    }
  } else if (params.query && params.query.trim()) {
    const hits = store.searchObservations({
      query: params.query.trim(),
      limit: 1,
      project: scope === "project" ? requestedProject : undefined,
    });
    anchor = hits[0] ?? null;
    if (!anchor) {
      return {
        text: `pi-mem timeline: no matches for query "${params.query}".`,
        details: { anchorId: null, ids: [] },
      };
    }
  } else {
    return {
      text: `pi-mem timeline: provide an anchor (observation ID, S<session-id>, ISO timestamp) or query.`,
      details: { anchorId: null, ids: [] },
    };
  }

  if (scope === "project" && anchor.project !== requestedProject) {
    return {
      text:
        `pi-mem timeline: anchor #${anchor.id} belongs to another project (${anchor.project}). ` +
        `Pass scope: "all" or omit anchor and use the current project.`,
      details: { anchorId: anchor.id, project: anchor.project, ids: [] },
    };
  }

  const slice = store.timelineAround(anchor.project, anchor, before, after);
  const all = [...slice.before, slice.anchor, ...slice.after];
  const rows = all.map((o) => {
    const marker = o.id === anchor.id ? "▶" : " ";
    return `${marker} | #${o.id} | ${o.type} | ${formatTime(o.created_at)} | ${escapeCell(o.title, 60)} | ${shortSession(o.session_id)}`;
  });
  const text = [
    `pi-mem timeline around #${anchor.id} (${formatTime(anchor.created_at)}) in project ${anchor.project} — ${slice.before.length} before, ${slice.after.length} after`,
    "",
    "| | ID | Type | When | Title | Session |",
    "|---|---|---|---|---|---|",
    ...rows,
    "",
    `Full records: mem_get_observations({ ids: [${all.map((o) => o.id).join(", ")}] }).`,
  ].join("\n");
  return {
    text,
    details: { anchorId: anchor.id, project: anchor.project, ids: all.map((o) => o.id) },
  };
}

function clampDepth(value: unknown, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(Math.trunc(n), 50));
}

export function formatObservationsJson(observations: Observation[]): string {
  return JSON.stringify(observations, null, 2);
}

export function formatObservationDetail(o: Observation): string {
  const lines = [
    `#${o.id} [${o.type}] ${o.title}`,
    o.subtitle ? `Subtitle: ${o.subtitle}` : "",
    `When: ${formatTime(o.created_at)} · Session: ${o.session_id} · Prompt #: ${o.prompt_number} · Project: ${o.project}`,
    `Source: ${o.source} (${o.summary_source})`,
    "",
    o.narrative || "(no narrative)",
    "",
  ].filter((l) => l !== "");
  if (o.facts.length) lines.push("Facts:", ...o.facts.map((f) => `- ${f}`), "");
  if (o.files_modified.length) lines.push(`Files modified: ${o.files_modified.join(", ")}`);
  if (o.files_read.length) lines.push(`Files read: ${o.files_read.join(", ")}`);
  if (o.concepts.length) lines.push(`Concepts: ${o.concepts.join(", ")}`);
  return lines.join("\n").trim();
}

export function formatObservationList(observations: Observation[], heading?: string): string {
  if (observations.length === 0) return heading ? `${heading}\n(no observations)` : "(no observations)";
  const rows = observations.map((o) => {
    const files = [...o.files_modified, ...o.files_read].slice(0, 2);
    const meta = files.length ? ` — ${files.join(", ")}` : "";
    return `#${o.id} [${o.type}] ${formatTime(o.created_at)} ${sanitizeInline(o.title, true, 90)}${meta}`;
  });
  return (heading ? `${heading}\n` : "") + rows.join("\n");
}

export function saveManualObservation(
  store: MemoryStore,
  input: {
    title?: string;
    content: string;
    type?: string;
    facts?: string[];
    concepts?: string[];
    files_read?: string[];
    files_modified?: string[];
    project: string;
    projectName: string;
    sessionId?: string;
    promptNumber?: number;
    redact?: boolean;
  },
): { observation: Observation; inserted: boolean } {
  const redact = input.redact !== false;
  const content = sanitizeText(input.content, redact, 4000) || "(empty)";
  const title = sanitizeInline(input.title?.trim() || content.split("\n")[0] || "Manual note", redact, 90);
  const allowed: ObservationType[] = [
    "decision",
    "bugfix",
    "feature",
    "refactor",
    "discovery",
    "change",
    "security_alert",
    "note",
  ];
  const type = allowed.includes(String(input.type) as ObservationType) ? (input.type as ObservationType) : "note";
  const payload: ObservationInput = {
    session_id: input.sessionId || "manual",
    project: input.project,
    project_name: input.projectName,
    prompt_number: input.promptNumber ?? 0,
    type,
    title,
    subtitle: "manual memory",
    narrative: content,
    facts: (input.facts ?? []).map((f) => sanitizeInline(f, redact, 240)).filter(Boolean),
    concepts: (input.concepts ?? []).map((c) => sanitizeInline(c, redact, 40)).filter(Boolean),
    files_read: (input.files_read ?? []).map((f) => sanitizeInline(f, redact, 240)).filter(Boolean),
    files_modified: (input.files_modified ?? []).map((f) => sanitizeInline(f, redact, 240)).filter(Boolean),
    source: "manual",
    summary_source: "manual",
  };
  const res = store.insertObservation(payload);
  const observation = store.getObservation(res.id)!;
  return { observation, inserted: res.inserted };
}
