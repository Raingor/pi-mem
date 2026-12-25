import path from "node:path";
import { sanitizeInline, sanitizeText } from "./redact.ts";
import type {
  ContentBlockLike,
  MessageLike,
  Observation,
  ToolCallInfo,
  ToolResultInfo,
  TurnActivity,
} from "./types.ts";

export interface ProjectIdentity {
  project: string;
  projectName: string;
}

/** Stable project identity derived from the session cwd. */
export function projectFromCwd(cwd: string): ProjectIdentity {
  const resolved = path.resolve(cwd || process.cwd());
  const projectName = path.basename(resolved) || resolved;
  return { project: resolved, projectName };
}

/** Extract visible assistant text and tool calls from a finalized assistant message. */
export function extractAssistantMessage(message: unknown): { text: string; toolCalls: ToolCallInfo[] } {
  const msg = message as MessageLike | undefined;
  if (!msg || msg.role !== "assistant") return { text: "", toolCalls: [] };
  const content = msg.content;
  if (typeof content === "string") return { text: content, toolCalls: [] };
  if (!Array.isArray(content)) return { text: "", toolCalls: [] };
  const texts: string[] = [];
  const toolCalls: ToolCallInfo[] = [];
  for (const raw of content) {
    const block = raw as ContentBlockLike | null;
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") {
      texts.push(block.text);
    } else if (block.type === "toolCall" && typeof block.name === "string") {
      toolCalls.push({
        id: typeof block.id === "string" ? block.id : "",
        name: block.name,
        args: block.arguments && typeof block.arguments === "object" ? block.arguments : {},
      });
    }
  }
  return { text: texts.join("\n").trim(), toolCalls };
}

/** Extract tool result summaries (including validation failures). */
export function extractToolResults(toolResults: unknown, redact = true, maxChars = 400): ToolResultInfo[] {
  if (!Array.isArray(toolResults)) return [];
  const out: ToolResultInfo[] = [];
  for (const raw of toolResults) {
    const r = raw as MessageLike | null;
    if (!r || typeof r !== "object") continue;
    const content = r.content;
    let text = "";
    if (typeof content === "string") {
      text = content;
    } else if (Array.isArray(content)) {
      const parts: string[] = [];
      for (const block of content) {
        const b = block as ContentBlockLike | null;
        if (!b || typeof b !== "object") continue;
        if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
        else if (b.type === "image") parts.push("[image]");
      }
      text = parts.join("\n");
    }
    out.push({
      toolCallId: typeof r.toolCallId === "string" ? r.toolCallId : "",
      toolName: typeof r.toolName === "string" ? r.toolName : "unknown",
      isError: Boolean(r.isError),
      text: sanitizeText(text, redact, maxChars),
    });
  }
  return out;
}

/** Build the normalized activity record used by the compressor. */
export function buildTurnActivity(params: {
  sessionId: string;
  project: string;
  projectName: string;
  promptNumber: number;
  prompt: string;
  assistantMessage?: unknown;
  toolResults?: unknown;
  createdAt?: number;
  redact?: boolean;
  excludeTools?: string[];
}): TurnActivity {
  const redact = params.redact !== false;
  const excluded = new Set(params.excludeTools ?? []);
  const { text, toolCalls } = extractAssistantMessage(params.assistantMessage);
  const results = extractToolResults(params.toolResults, redact, 500);
  const keptCalls = toolCalls.filter((c) => !excluded.has(c.name));
  const keptResults = results.filter((r) => !excluded.has(r.toolName));
  return {
    sessionId: params.sessionId,
    project: params.project,
    projectName: params.projectName,
    promptNumber: params.promptNumber,
    prompt: sanitizeText(params.prompt, redact, 800),
    assistantText: sanitizeText(text, redact, 4000),
    toolCalls: keptCalls,
    toolResults: keptResults,
    createdAt: params.createdAt ?? Date.now(),
  };
}

/** Compact session summary derived from a session's observations. */
export function buildSessionSummary(observations: Observation[]): string {
  if (observations.length === 0) return "";
  const counts = new Map<string, number>();
  for (const o of observations) counts.set(o.type, (counts.get(o.type) ?? 0) + 1);
  const typeSummary = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([t, c]) => `${t}×${c}`)
    .join(", ");
  const lines = observations
    .slice(-8)
    .map((o) => `- [${o.type}] ${sanitizeInline(o.title, true, 100)} (#${o.id})`);
  return `${observations.length} observation${observations.length === 1 ? "" : "s"} (${typeSummary})\n${lines.join("\n")}`;
}

/** Build a short human-readable title for a manual `/mem remember` entry. */
export function titleFromContent(content: string): string {
  const firstLine = content
    .split("\n")
    .map((l) => l.replace(/^[#>\s*-]+/, "").trim())
    .find((l) => l.length > 0);
  const title = (firstLine ?? "Manual note").slice(0, 80);
  return title || "Manual note";
}
