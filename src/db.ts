import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  ExportPayload,
  MemoryDigest,
  MemoryStats,
  Observation,
  ObservationInput,
  ObservationType,
  PromptRecord,
  SearchQuery,
  SessionRecord,
} from "./types.ts";

export interface InsertResult {
  id: number;
  inserted: boolean;
}

export interface TimelineSlice {
  before: Observation[];
  anchor: Observation;
  after: Observation[];
}

interface RawObservationRow {
  id: number;
  session_id: string;
  project: string;
  project_name: string;
  prompt_number: number;
  type: string;
  title: string;
  subtitle: string;
  narrative: string;
  facts: string;
  concepts: string;
  files_read: string;
  files_modified: string;
  source: string;
  summary_source: string;
  created_at: number;
  updated_at: number;
  fingerprint: string;
}

function parseJsonArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value !== "string" || !value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function mapObservation(row: RawObservationRow | undefined | null): Observation | null {
  if (!row) return null;
  return {
    id: Number(row.id),
    session_id: row.session_id,
    project: row.project,
    project_name: row.project_name,
    prompt_number: Number(row.prompt_number),
    type: (row.type as ObservationType) || "note",
    title: row.title || "",
    subtitle: row.subtitle || "",
    narrative: row.narrative || "",
    facts: parseJsonArray(row.facts),
    concepts: parseJsonArray(row.concepts),
    files_read: parseJsonArray(row.files_read),
    files_modified: parseJsonArray(row.files_modified),
    source: row.source === "manual" ? "manual" : "auto",
    summary_source:
      row.summary_source === "model" ? "model" : row.summary_source === "manual" ? "manual" : "heuristic",
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
    fingerprint: row.fingerprint || "",
  };
}

function mapSession(row: Record<string, unknown> | undefined | null): SessionRecord | null {
  if (!row) return null;
  return {
    id: String(row.id),
    project: String(row.project ?? ""),
    project_name: String(row.project_name ?? ""),
    cwd: String(row.cwd ?? ""),
    started_at: Number(row.started_at ?? 0),
    last_seen_at: Number(row.last_seen_at ?? 0),
    ended_at: row.ended_at === null || row.ended_at === undefined ? null : Number(row.ended_at),
    summary: String(row.summary ?? ""),
    prompt_count: Number(row.prompt_count ?? 0),
  };
}

function computeFingerprint(input: ObservationInput, now: number): string {
  const base = [input.project, input.session_id, input.prompt_number, input.type, input.title, input.narrative].join("\n");
  if (input.source === "manual") {
    return crypto.createHash("sha1").update(`${base}\n${now}\n${Math.random()}`).digest("hex");
  }
  return crypto.createHash("sha1").update(base).digest("hex");
}

export class MemoryStore {
  readonly path: string;
  private db: DatabaseSync;
  private closed = false;
  private txDepth = 0;

  constructor(dbPath: string) {
    this.path = dbPath;
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ":memory:") {
      try {
        this.db.exec("PRAGMA journal_mode = WAL");
      } catch {
        // Best effort; some filesystems do not support WAL.
      }
    }
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        project TEXT NOT NULL,
        project_name TEXT NOT NULL DEFAULT '',
        cwd TEXT NOT NULL DEFAULT '',
        started_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        ended_at INTEGER,
        summary TEXT NOT NULL DEFAULT '',
        prompt_count INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS prompts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        project TEXT NOT NULL,
        prompt_number INTEGER NOT NULL,
        text TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE(session_id, prompt_number)
      );
      CREATE TABLE IF NOT EXISTS observations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        project TEXT NOT NULL,
        project_name TEXT NOT NULL DEFAULT '',
        prompt_number INTEGER NOT NULL DEFAULT 0,
        type TEXT NOT NULL DEFAULT 'note',
        title TEXT NOT NULL,
        subtitle TEXT NOT NULL DEFAULT '',
        narrative TEXT NOT NULL DEFAULT '',
        facts TEXT NOT NULL DEFAULT '[]',
        concepts TEXT NOT NULL DEFAULT '[]',
        files_read TEXT NOT NULL DEFAULT '[]',
        files_modified TEXT NOT NULL DEFAULT '[]',
        source TEXT NOT NULL DEFAULT 'auto',
        summary_source TEXT NOT NULL DEFAULT 'heuristic',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        fingerprint TEXT NOT NULL UNIQUE
      );
      CREATE TABLE IF NOT EXISTS digests (
        project TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        observation_count INTEGER NOT NULL DEFAULT 0,
        last_observation_id INTEGER NOT NULL DEFAULT 0,
        model TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_observations_project_time ON observations(project, created_at, id);
      CREATE INDEX IF NOT EXISTS idx_observations_session ON observations(session_id, created_at, id);
      CREATE INDEX IF NOT EXISTS idx_prompts_session ON prompts(session_id, prompt_number);
      CREATE VIRTUAL TABLE IF NOT EXISTS observations_fts USING fts5(
        title,
        narrative,
        facts,
        concepts,
        files,
        project_name,
        tokenize = 'unicode61 remove_diacritics 2'
      );
      INSERT INTO meta(key, value) VALUES ('schema_version', '1')
        ON CONFLICT(key) DO NOTHING;
    `);
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("pi-mem store is closed");
  }

  private transaction<T>(fn: () => T): T {
    // Nested calls (e.g. importData -> insertObservation) reuse the outer transaction.
    if (this.txDepth > 0) return fn();
    this.txDepth += 1;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback failure
      }
      throw err;
    } finally {
      this.txDepth -= 1;
    }
  }

  private replaceFtsRow(obs: Observation): void {
    this.db.prepare("DELETE FROM observations_fts WHERE rowid = ?").run(obs.id);
    this.db
      .prepare(
        "INSERT INTO observations_fts(rowid, title, narrative, facts, concepts, files, project_name) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        obs.id,
        obs.title,
        obs.narrative,
        obs.facts.join("\n"),
        obs.concepts.join("\n"),
        [...obs.files_read, ...obs.files_modified].join("\n"),
        obs.project_name,
      );
  }

  // ── Sessions & prompts ────────────────────────────────────────────────────

  upsertSession(sessionId: string, project: string, projectName: string, cwd: string, now = Date.now()): void {
    this.assertOpen();
    this.db
      .prepare(
        `INSERT INTO sessions(id, project, project_name, cwd, started_at, last_seen_at, ended_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL)
         ON CONFLICT(id) DO UPDATE SET
           project = excluded.project,
           project_name = excluded.project_name,
           cwd = excluded.cwd,
           last_seen_at = excluded.last_seen_at,
           ended_at = NULL`,
      )
      .run(sessionId, project, projectName, cwd, now, now);
  }

  getSession(sessionId: string): SessionRecord | null {
    this.assertOpen();
    const row = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(sessionId) as Record<string, unknown> | undefined;
    return mapSession(row);
  }

  endSession(sessionId: string, now = Date.now(), summary?: string): void {
    this.assertOpen();
    if (summary !== undefined) {
      this.db
        .prepare("UPDATE sessions SET ended_at = ?, last_seen_at = ?, summary = ? WHERE id = ?")
        .run(now, now, summary, sessionId);
    } else {
      this.db.prepare("UPDATE sessions SET ended_at = ?, last_seen_at = ? WHERE id = ?").run(now, now, sessionId);
    }
  }

  setSessionSummary(sessionId: string, summary: string, now = Date.now()): void {
    this.assertOpen();
    this.db.prepare("UPDATE sessions SET summary = ?, last_seen_at = ? WHERE id = ?").run(summary, now, sessionId);
  }

  insertPrompt(sessionId: string, project: string, promptNumber: number, text: string, now = Date.now()): number {
    this.assertOpen();
    const result = this.db
      .prepare(
        "INSERT OR IGNORE INTO prompts(session_id, project, prompt_number, text, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(sessionId, project, promptNumber, text, now);
    this.db
      .prepare(
        "UPDATE sessions SET prompt_count = (SELECT COUNT(*) FROM prompts WHERE session_id = ?), last_seen_at = ? WHERE id = ?",
      )
      .run(sessionId, now, sessionId);
    return Number(result.lastInsertRowid ?? 0);
  }

  getLastPrompt(sessionId: string): PromptRecord | null {
    this.assertOpen();
    const row = this.db
      .prepare("SELECT * FROM prompts WHERE session_id = ? ORDER BY prompt_number DESC LIMIT 1")
      .get(sessionId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: Number(row.id),
      session_id: String(row.session_id),
      project: String(row.project),
      prompt_number: Number(row.prompt_number),
      text: String(row.text),
      created_at: Number(row.created_at),
    };
  }

  getPrompt(sessionId: string, promptNumber: number): PromptRecord | null {
    this.assertOpen();
    const row = this.db
      .prepare("SELECT * FROM prompts WHERE session_id = ? AND prompt_number = ?")
      .get(sessionId, promptNumber) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: Number(row.id),
      session_id: String(row.session_id),
      project: String(row.project),
      prompt_number: Number(row.prompt_number),
      text: String(row.text),
      created_at: Number(row.created_at),
    };
  }

  countPrompts(sessionId: string): number {
    this.assertOpen();
    const row = this.db.prepare("SELECT COUNT(*) AS c FROM prompts WHERE session_id = ?").get(sessionId) as
      | { c: number }
      | undefined;
    return Number(row?.c ?? 0);
  }

  // ── Observations ──────────────────────────────────────────────────────────

  insertObservation(input: ObservationInput): InsertResult {
    this.assertOpen();
    const now = input.created_at ?? Date.now();
    const fingerprint = input.fingerprint || computeFingerprint(input, now);
    const obs: Observation = {
      id: 0,
      session_id: input.session_id,
      project: input.project,
      project_name: input.project_name || path.basename(input.project || ""),
      prompt_number: input.prompt_number ?? 0,
      type: input.type || "note",
      title: input.title,
      subtitle: input.subtitle ?? "",
      narrative: input.narrative,
      facts: input.facts ?? [],
      concepts: input.concepts ?? [],
      files_read: input.files_read ?? [],
      files_modified: input.files_modified ?? [],
      source: input.source ?? "auto",
      summary_source: input.summary_source ?? (input.source === "manual" ? "manual" : "heuristic"),
      created_at: now,
      updated_at: now,
      fingerprint,
    };
    const result = this.transaction(() => {
      const res = this.db
        .prepare(
          `INSERT OR IGNORE INTO observations(
             session_id, project, project_name, prompt_number, type, title, subtitle, narrative,
             facts, concepts, files_read, files_modified, source, summary_source,
             created_at, updated_at, fingerprint
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          obs.session_id,
          obs.project,
          obs.project_name,
          obs.prompt_number,
          obs.type,
          obs.title,
          obs.subtitle,
          obs.narrative,
          JSON.stringify(obs.facts),
          JSON.stringify(obs.concepts),
          JSON.stringify(obs.files_read),
          JSON.stringify(obs.files_modified),
          obs.source,
          obs.summary_source,
          obs.created_at,
          obs.updated_at,
          obs.fingerprint,
        );
      if (Number(res.changes) > 0) {
        obs.id = Number(res.lastInsertRowid);
        this.replaceFtsRow(obs);
        return { id: obs.id, inserted: true };
      }
      const existing = this.db.prepare("SELECT id FROM observations WHERE fingerprint = ?").get(obs.fingerprint) as
        | { id: number }
        | undefined;
      return { id: Number(existing?.id ?? 0), inserted: false };
    });
    return result;
  }

  getObservation(id: number): Observation | null {
    this.assertOpen();
    const row = this.db.prepare("SELECT * FROM observations WHERE id = ?").get(id) as RawObservationRow | undefined;
    return mapObservation(row);
  }

  getObservationsByIds(ids: number[]): Observation[] {
    this.assertOpen();
    const out: Observation[] = [];
    for (const id of ids) {
      const obs = this.getObservation(Number(id));
      if (obs) out.push(obs);
    }
    return out;
  }

  updateObservation(id: number, patch: Partial<ObservationInput>): Observation | null {
    this.assertOpen();
    const existing = this.getObservation(id);
    if (!existing) return null;
    const next: Observation = {
      ...existing,
      ...patch,
      id: existing.id,
      created_at: existing.created_at,
      updated_at: Date.now(),
      facts: patch.facts ?? existing.facts,
      concepts: patch.concepts ?? existing.concepts,
      files_read: patch.files_read ?? existing.files_read,
      files_modified: patch.files_modified ?? existing.files_modified,
      fingerprint: existing.fingerprint,
    };
    this.transaction(() => {
      this.db
        .prepare(
          `UPDATE observations SET
             project = ?, project_name = ?, type = ?, title = ?, subtitle = ?, narrative = ?,
             facts = ?, concepts = ?, files_read = ?, files_modified = ?,
             summary_source = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          next.project,
          next.project_name,
          next.type,
          next.title,
          next.subtitle,
          next.narrative,
          JSON.stringify(next.facts),
          JSON.stringify(next.concepts),
          JSON.stringify(next.files_read),
          JSON.stringify(next.files_modified),
          next.summary_source,
          next.updated_at,
          id,
        );
      this.replaceFtsRow(next);
    });
    return next;
  }

  deleteObservation(id: number): boolean {
    this.assertOpen();
    return this.transaction(() => {
      this.db.prepare("DELETE FROM observations_fts WHERE rowid = ?").run(id);
      const res = this.db.prepare("DELETE FROM observations WHERE id = ?").run(id);
      return Number(res.changes) > 0;
    });
  }

  private buildFilters(q: SearchQuery, alias = "o"): { clauses: string[]; params: Array<string | number> } {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (q.project) {
      clauses.push(`${alias}.project = ?`);
      params.push(q.project);
    }
    if (q.type) {
      clauses.push(`${alias}.type = ?`);
      params.push(q.type);
    }
    if (q.sessionId) {
      clauses.push(`${alias}.session_id = ?`);
      params.push(q.sessionId);
    }
    if (q.source) {
      clauses.push(`${alias}.source = ?`);
      params.push(q.source);
    }
    if (q.sinceMs !== undefined) {
      clauses.push(`${alias}.created_at >= ?`);
      params.push(q.sinceMs);
    }
    if (q.untilMs !== undefined) {
      clauses.push(`${alias}.created_at <= ?`);
      params.push(q.untilMs);
    }
    return { clauses, params };
  }

  private tokenize(query: string): string[] {
    return query
      .trim()
      .split(/\s+/)
      .map((t) => t.replace(/^["'()]+|["'()]+$/g, ""))
      .filter((t) => t.length > 0)
      .slice(0, 12);
  }

  private likeSearch(tokens: string[], filters: { clauses: string[]; params: Array<string | number> }, limit: number): Observation[] {
    const clauses = [...filters.clauses];
    const params = [...filters.params];
    for (const token of tokens) {
      const like = `%${token.replace(/[\\%_]/g, "\\$&")}%`;
      clauses.push(
        `(o.title LIKE ? ESCAPE '\\' OR o.narrative LIKE ? ESCAPE '\\' OR o.facts LIKE ? ESCAPE '\\'
          OR o.concepts LIKE ? ESCAPE '\\' OR o.files_read LIKE ? ESCAPE '\\'
          OR o.files_modified LIKE ? ESCAPE '\\' OR o.project_name LIKE ? ESCAPE '\\')`,
      );
      for (let i = 0; i < 7; i++) params.push(like);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT o.* FROM observations o ${where} ORDER BY o.created_at DESC, o.id DESC LIMIT ?`)
      .all(...params, limit) as unknown as RawObservationRow[];
    return rows.map((r) => mapObservation(r)).filter((o): o is Observation => Boolean(o));
  }

  searchObservations(query: SearchQuery): Observation[] {
    this.assertOpen();
    const limit = Math.max(1, Math.min(query.limit ?? 10, 500));
    const text = (query.query ?? "").trim();
    const filters = this.buildFilters(query);
    if (!text) {
      const where = filters.clauses.length ? `WHERE ${filters.clauses.join(" AND ")}` : "";
      const rows = this.db
        .prepare(`SELECT o.* FROM observations o ${where} ORDER BY o.created_at DESC, o.id DESC LIMIT ?`)
        .all(...filters.params, limit) as unknown as RawObservationRow[];
      return rows.map((r) => mapObservation(r)).filter((o): o is Observation => Boolean(o));
    }

    const tokens = this.tokenize(text);
    if (tokens.length === 0) return [];
    const hasCjk = /[\u3400-\u9fff\uf900-\ufaff]/.test(text);
    if (!hasCjk) {
      try {
        const match = tokens.map((t) => `"${t.replace(/"/g, '""')}"*`).join(" AND ");
        const whereParts = ["observations_fts MATCH ?", ...filters.clauses];
        const rows = this.db
          .prepare(
            `SELECT o.* FROM observations_fts f
             JOIN observations o ON o.id = f.rowid
             WHERE ${whereParts.join(" AND ")}
             ORDER BY bm25(observations_fts), o.created_at DESC
             LIMIT ?`,
          )
          .all(match, ...filters.params, limit) as unknown as RawObservationRow[];
        if (rows.length > 0) {
          return rows.map((r) => mapObservation(r)).filter((o): o is Observation => Boolean(o));
        }
      } catch {
        // Fall through to LIKE search on FTS syntax issues.
      }
    }
    return this.likeSearch(tokens, filters, limit);
  }

  recentObservations(opts: { project?: string; limit?: number } = {}): Observation[] {
    return this.searchObservations({ project: opts.project, limit: opts.limit ?? 10 });
  }

  getSessionObservations(sessionId: string, limit = 200): Observation[] {
    this.assertOpen();
    const rows = this.db
      .prepare("SELECT * FROM observations WHERE session_id = ? ORDER BY created_at ASC, id ASC LIMIT ?")
      .all(sessionId, limit) as unknown as RawObservationRow[];
    return rows.map((r) => mapObservation(r)).filter((o): o is Observation => Boolean(o));
  }

  getSessionFirstObservation(sessionId: string): Observation | null {
    this.assertOpen();
    const row = this.db
      .prepare("SELECT * FROM observations WHERE session_id = ? ORDER BY created_at ASC, id ASC LIMIT 1")
      .get(sessionId) as RawObservationRow | undefined;
    return mapObservation(row);
  }

  findNearestObservation(project: string, timeMs: number): Observation | null {
    this.assertOpen();
    const row = this.db
      .prepare(
        "SELECT * FROM observations WHERE project = ? ORDER BY ABS(created_at - ?) ASC, id ASC LIMIT 1",
      )
      .get(project, timeMs) as RawObservationRow | undefined;
    return mapObservation(row);
  }

  timelineAround(project: string, anchor: Observation, depthBefore: number, depthAfter: number): TimelineSlice {
    this.assertOpen();
    const beforeRows = this.db
      .prepare(
        `SELECT * FROM observations
         WHERE project = ? AND (created_at < ? OR (created_at = ? AND id < ?))
         ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
      .all(project, anchor.created_at, anchor.created_at, anchor.id, Math.max(0, depthBefore)) as unknown as RawObservationRow[];
    const afterRows = this.db
      .prepare(
        `SELECT * FROM observations
         WHERE project = ? AND (created_at > ? OR (created_at = ? AND id > ?))
         ORDER BY created_at ASC, id ASC LIMIT ?`,
      )
      .all(project, anchor.created_at, anchor.created_at, anchor.id, Math.max(0, depthAfter)) as unknown as RawObservationRow[];
    const before = beforeRows
      .map((r) => mapObservation(r))
      .filter((o): o is Observation => Boolean(o))
      .reverse();
    const after = afterRows.map((r) => mapObservation(r)).filter((o): o is Observation => Boolean(o));
    return { before, anchor, after };
  }

  // ── Stats / projects / export / import ────────────────────────────────────

  /** Exact count of observations created at or after sinceMs (no result limit). */
  countObservationsSince(sinceMs: number): number {
    this.assertOpen();
    const row = this.db.prepare("SELECT COUNT(*) AS c FROM observations WHERE created_at >= ?").get(sinceMs) as
      | { c: number }
      | undefined;
    return Number(row?.c ?? 0);
  }

  stats(project?: string): MemoryStats {
    this.assertOpen();
    const whereObs = project ? "WHERE project = ?" : "";
    const obsParams = project ? [project] : [];
    const obsRow = this.db
      .prepare(
        `SELECT COUNT(*) AS c, MIN(created_at) AS first_at, MAX(created_at) AS last_at FROM observations ${whereObs}`,
      )
      .get(...obsParams) as { c: number; first_at: number | null; last_at: number | null } | undefined;
    const sessionRow = this.db
      .prepare(`SELECT COUNT(*) AS c FROM sessions ${project ? "WHERE project = ?" : ""}`)
      .get(...obsParams) as { c: number } | undefined;
    const promptRow = this.db
      .prepare(`SELECT COUNT(*) AS c FROM prompts ${project ? "WHERE project = ?" : ""}`)
      .get(...obsParams) as { c: number } | undefined;
    const projectsRow = this.db.prepare("SELECT COUNT(DISTINCT project) AS c FROM observations").get() as
      | { c: number }
      | undefined;
    return {
      observations: Number(obsRow?.c ?? 0),
      sessions: Number(sessionRow?.c ?? 0),
      prompts: Number(promptRow?.c ?? 0),
      projects: Number(projectsRow?.c ?? 0),
      first_at: obsRow?.first_at === null || obsRow?.first_at === undefined ? null : Number(obsRow.first_at),
      last_at: obsRow?.last_at === null || obsRow?.last_at === undefined ? null : Number(obsRow.last_at),
    };
  }

  /** Number of distinct sessions that actually produced observations (used for the session banner). */
  countObservedSessions(project?: string): number {
    this.assertOpen();
    const row = this.db
      .prepare(
        `SELECT COUNT(DISTINCT session_id) AS c FROM observations ${project ? "WHERE project = ?" : ""}`,
      )
      .get(...(project ? [project] : [])) as { c: number } | undefined;
    return Number(row?.c ?? 0);
  }

  /** All observations for a project in chronological order (used to build the AI merged digest). */
  allObservations(project: string, limit = 500): Observation[] {
    this.assertOpen();
    const rows = this.db
      .prepare("SELECT * FROM observations WHERE project = ? ORDER BY created_at ASC, id ASC LIMIT ?")
      .all(project, Math.max(1, limit)) as unknown as RawObservationRow[];
    return rows.map((r) => mapObservation(r)).filter((o): o is Observation => Boolean(o));
  }

  latestObservationId(project: string): number {
    this.assertOpen();
    const row = this.db
      .prepare("SELECT MAX(id) AS id FROM observations WHERE project = ?")
      .get(project) as { id: number | null } | undefined;
    return Number(row?.id ?? 0);
  }

  getDigest(project: string): MemoryDigest | null {
    this.assertOpen();
    const row = this.db.prepare("SELECT * FROM digests WHERE project = ?").get(project) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    return {
      project: String(row.project ?? project),
      content: String(row.content ?? ""),
      observation_count: Number(row.observation_count ?? 0),
      last_observation_id: Number(row.last_observation_id ?? 0),
      model: String(row.model ?? ""),
      updated_at: Number(row.updated_at ?? 0),
    };
  }

  setDigest(
    project: string,
    content: string,
    observationCount: number,
    lastObservationId: number,
    model = "",
    now = Date.now(),
  ): MemoryDigest {
    this.assertOpen();
    this.db
      .prepare(
        `INSERT INTO digests(project, content, observation_count, last_observation_id, model, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(project) DO UPDATE SET
           content = excluded.content,
           observation_count = excluded.observation_count,
           last_observation_id = excluded.last_observation_id,
           model = excluded.model,
           updated_at = excluded.updated_at`,
      )
      .run(project, content, observationCount, lastObservationId, model, now);
    return {
      project,
      content,
      observation_count: observationCount,
      last_observation_id: lastObservationId,
      model,
      updated_at: now,
    };
  }

  deleteDigest(project: string): boolean {
    this.assertOpen();
    const res = this.db.prepare("DELETE FROM digests WHERE project = ?").run(project);
    return Number(res.changes ?? 0) > 0;
  }

  listProjects(): Array<{ project: string; project_name: string; observations: number; last_at: number }> {
    this.assertOpen();
    const rows = this.db
      .prepare(
        `SELECT project, project_name, COUNT(*) AS c, MAX(created_at) AS last_at
         FROM observations GROUP BY project ORDER BY last_at DESC`,
      )
      .all() as Array<{ project: string; project_name: string; c: number; last_at: number }>;
    return rows.map((r) => ({
      project: String(r.project),
      project_name: String(r.project_name ?? ""),
      observations: Number(r.c),
      last_at: Number(r.last_at),
    }));
  }

  exportData(filter: { project?: string } = {}): ExportPayload {
    this.assertOpen();
    const obsRows = this.db
      .prepare(
        `SELECT * FROM observations ${filter.project ? "WHERE project = ?" : ""} ORDER BY created_at ASC, id ASC`,
      )
      .all(...(filter.project ? [filter.project] : [])) as unknown as RawObservationRow[];
    const observations = obsRows.map((r) => mapObservation(r)).filter((o): o is Observation => Boolean(o));
    const sessionRows = this.db
      .prepare(`SELECT * FROM sessions ${filter.project ? "WHERE project = ?" : ""} ORDER BY started_at ASC`)
      .all(...(filter.project ? [filter.project] : [])) as Array<Record<string, unknown>>;
    const sessions = sessionRows.map((r) => mapSession(r)).filter((s): s is SessionRecord => Boolean(s));
    return { format: "pi-mem-export", version: 1, exported_at: Date.now(), sessions, observations };
  }

  importData(payload: unknown): { observations: number; skipped: number; sessions: number } {
    this.assertOpen();
    if (!payload || typeof payload !== "object") throw new Error("Invalid import payload");
    const data = payload as Partial<ExportPayload>;
    if (data.format !== "pi-mem-export" || !Array.isArray(data.observations)) {
      throw new Error("Not a pi-mem export file");
    }
    let insertedObs = 0;
    let skipped = 0;
    let sessions = 0;
    this.transaction(() => {
      if (Array.isArray(data.sessions)) {
        for (const s of data.sessions) {
          if (!s || typeof s.id !== "string") continue;
          const existing = this.getSession(s.id);
          if (existing) continue;
          this.db
            .prepare(
              `INSERT INTO sessions(id, project, project_name, cwd, started_at, last_seen_at, ended_at, summary, prompt_count)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              s.id,
              s.project ?? "",
              s.project_name ?? "",
              s.cwd ?? "",
              s.started_at ?? Date.now(),
              s.last_seen_at ?? Date.now(),
              s.ended_at ?? null,
              s.summary ?? "",
              s.prompt_count ?? 0,
            );
          sessions++;
        }
      }
      for (const o of data.observations!) {
        if (!o || typeof o.title !== "string" || typeof o.narrative !== "string") {
          skipped++;
          continue;
        }
        const fingerprint =
          typeof o.fingerprint === "string" && o.fingerprint
            ? o.fingerprint
            : crypto
                .createHash("sha1")
                .update([o.project ?? "", o.session_id ?? "", o.prompt_number ?? 0, o.type ?? "note", o.title, o.narrative].join("\n"))
                .digest("hex");
        const res = this.insertObservation({
          session_id: o.session_id ?? "",
          project: o.project ?? "",
          project_name: o.project_name ?? "",
          prompt_number: Number(o.prompt_number ?? 0),
          type: (o.type as ObservationType) ?? "note",
          title: o.title,
          subtitle: o.subtitle ?? "",
          narrative: o.narrative,
          facts: Array.isArray(o.facts) ? o.facts : [],
          concepts: Array.isArray(o.concepts) ? o.concepts : [],
          files_read: Array.isArray(o.files_read) ? o.files_read : [],
          files_modified: Array.isArray(o.files_modified) ? o.files_modified : [],
          source: o.source === "manual" ? "manual" : "auto",
          summary_source: o.summary_source === "model" ? "model" : o.summary_source === "manual" ? "manual" : "heuristic",
          created_at: Number(o.created_at ?? Date.now()),
          fingerprint,
        });
        if (res.inserted) insertedObs++;
        else skipped++;
      }
    });
    return { observations: insertedObs, skipped, sessions };
  }

  rebuildFts(): number {
    this.assertOpen();
    const rows = this.db.prepare("SELECT * FROM observations").all() as unknown as RawObservationRow[];
    const obs = rows.map((r) => mapObservation(r)).filter((o): o is Observation => Boolean(o));
    this.transaction(() => {
      this.db.exec("DELETE FROM observations_fts");
      for (const o of obs) this.replaceFtsRow(o);
    });
    return obs.length;
  }

  /** Integrity check for the doctor command. */
  check(): { ok: boolean; issues: string[] } {
    this.assertOpen();
    const issues: string[] = [];
    try {
      const row = this.db.prepare("PRAGMA integrity_check").get() as { integrity_check?: string } | undefined;
      if (row?.integrity_check !== "ok") issues.push(`integrity_check: ${row?.integrity_check ?? "unknown"}`);
    } catch (err) {
      issues.push(`integrity_check failed: ${(err as Error).message}`);
    }
    try {
      const obsCount = Number(
        (this.db.prepare("SELECT COUNT(*) AS c FROM observations").get() as { c: number } | undefined)?.c ?? 0,
      );
      const ftsCount = Number(
        (this.db.prepare("SELECT COUNT(*) AS c FROM observations_fts").get() as { c: number } | undefined)?.c ?? 0,
      );
      if (obsCount !== ftsCount) issues.push(`FTS index mismatch: observations=${obsCount}, fts=${ftsCount}`);
    } catch (err) {
      issues.push(`FTS check failed: ${(err as Error).message}`);
    }
    return { ok: issues.length === 0, issues };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }

  get isClosed(): boolean {
    return this.closed;
  }
}
