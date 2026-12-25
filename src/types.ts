/**
 * Shared types for pi-mem.
 */

export type ObservationType =
  | "decision"
  | "bugfix"
  | "feature"
  | "refactor"
  | "discovery"
  | "change"
  | "security_alert"
  | "note";

export const OBSERVATION_TYPES: ObservationType[] = [
  "decision",
  "bugfix",
  "feature",
  "refactor",
  "discovery",
  "change",
  "security_alert",
  "note",
];

export interface Observation {
  id: number;
  session_id: string;
  project: string;
  project_name: string;
  prompt_number: number;
  type: ObservationType;
  title: string;
  subtitle: string;
  narrative: string;
  facts: string[];
  concepts: string[];
  files_read: string[];
  files_modified: string[];
  source: "auto" | "manual";
  summary_source: "heuristic" | "model" | "manual";
  created_at: number;
  updated_at: number;
  fingerprint: string;
}

export interface ObservationInput {
  session_id: string;
  project: string;
  project_name: string;
  prompt_number: number;
  type: ObservationType;
  title: string;
  subtitle?: string;
  narrative: string;
  facts?: string[];
  concepts?: string[];
  files_read?: string[];
  files_modified?: string[];
  source?: "auto" | "manual";
  summary_source?: "heuristic" | "model" | "manual";
  created_at?: number;
  fingerprint?: string;
}

export interface SessionRecord {
  id: string;
  project: string;
  project_name: string;
  cwd: string;
  started_at: number;
  last_seen_at: number;
  ended_at: number | null;
  summary: string;
  prompt_count: number;
}

export interface PromptRecord {
  id: number;
  session_id: string;
  project: string;
  prompt_number: number;
  text: string;
  created_at: number;
}

export interface SearchQuery {
  query?: string;
  limit?: number;
  type?: ObservationType | string;
  project?: string;
  source?: "auto" | "manual";
  sessionId?: string;
  sinceMs?: number;
  untilMs?: number;
}

export interface MemoryStats {
  observations: number;
  sessions: number;
  prompts: number;
  projects: number;
  first_at: number | null;
  last_at: number | null;
}

export interface MemoryDigest {
  project: string;
  content: string;
  observation_count: number;
  last_observation_id: number;
  model: string;
  updated_at: number;
}

export interface ExportPayload {
  format: "pi-mem-export";
  version: 1;
  exported_at: number;
  sessions: SessionRecord[];
  observations: Observation[];
}

/** Minimal shape of a Pi assistant/tool message used by the capture layer. */
export interface MessageLike {
  role?: string;
  content?: unknown;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  timestamp?: number;
}

export interface ContentBlockLike {
  type?: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  arguments?: Record<string, unknown>;
}

export interface ToolCallInfo {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface ToolResultInfo {
  toolCallId: string;
  toolName: string;
  isError: boolean;
  text: string;
}

export interface TurnActivity {
  sessionId: string;
  project: string;
  projectName: string;
  promptNumber: number;
  prompt: string;
  assistantText: string;
  toolCalls: ToolCallInfo[];
  toolResults: ToolResultInfo[];
  createdAt: number;
}
