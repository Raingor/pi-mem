import { sanitizeInline, sanitizeText } from "./redact.ts";
import type { Observation, ObservationInput, ObservationType, TurnActivity } from "./types.ts";

const CONCEPT_DICTIONARY: RegExp[] = [
  /sqlite|fts5?|database|数据库/i,
  /typescript|\bts\b/i,
  /javascript|\bjs\b|node(?:\.js)?/i,
  /react|vue|svelte|angular|frontend|前端/i,
  /python|django|flask|fastapi/i,
  /\bgo\b|golang/i,
  /rust|cargo/i,
  /docker|container|容器/i,
  /\bgit\b|commit|branch|merge|提交|分支/i,
  /test|spec|vitest|jest|pytest|测试/i,
  /\bapi\b|http|rest|graphql|endpoint|接口/i,
  /websocket|socket|实时/i,
  /css|html|style|样式|布局/i,
  /auth|login|token|session|登录|认证|鉴权/i,
  /security|vulnerab|安全|漏洞/i,
  /cli|command|终端|命令/i,
  /config|setting|配置/i,
  /memory|记忆|pi-mem|claude-mem/i,
  /\bpi\b|extension|plugin|插件|扩展/i,
  /build|deploy|ci|cd|构建|部署/i,
  /bug|fix|error|修复|错误/i,
  /refactor|重构/i,
];

const TYPE_CONCEPT: Record<ObservationType, string> = {
  decision: "decision",
  bugfix: "bugfix",
  feature: "feature",
  refactor: "refactor",
  discovery: "discovery",
  change: "change",
  security_alert: "security",
  note: "note",
};

function stripMarkdown(s: string): string {
  return s
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/^[\s>*-]+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, max - 1).trimEnd() + "…";
}

function firstLine(text: string): string {
  for (const line of text.split("\n")) {
    const cleaned = line.replace(/^[\s#>*\-\d.)]+/, "").trim();
    if (cleaned.length >= 4) return cleaned;
  }
  return text.trim();
}

function toolArgString(args: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const v = args[key];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

function filePathFromArgs(args: Record<string, unknown>): string {
  return toolArgString(args, ["path", "file_path", "file", "filename", "target"]);
}

function commandFromArgs(args: Record<string, unknown>): string {
  return toolArgString(args, ["command", "cmd", "script"]);
}

const READ_TOOLS = new Set(["read", "view", "view_file", "open_file", "cat_file"]);
const WRITE_TOOLS = new Set(["write", "edit", "multi_edit", "apply_patch", "patch", "create_file", "replace_in_file"]);

/** Extract concrete file/command activity from tool calls. */
export function extractFileActivity(activity: TurnActivity, redact = true): {
  filesRead: string[];
  filesModified: string[];
  commands: string[];
  toolCounts: Record<string, number>;
} {
  const filesRead = new Set<string>();
  const filesModified = new Set<string>();
  const commands: string[] = [];
  const toolCounts: Record<string, number> = {};

  for (const call of activity.toolCalls) {
    const name = call.name.toLowerCase();
    toolCounts[name] = (toolCounts[name] ?? 0) + 1;
    const p = filePathFromArgs(call.args ?? {});
    if (p) {
      const clean = sanitizeInline(p, redact, 240);
      if (READ_TOOLS.has(name)) filesRead.add(clean);
      if (WRITE_TOOLS.has(name)) filesModified.add(clean);
      if (name === "edit" || name === "write") filesRead.delete(clean);
    }
    const cmd = commandFromArgs(call.args ?? {});
    if (cmd && (name === "bash" || name === "shell" || name === "exec" || name === "terminal")) {
      const clean = sanitizeInline(cmd, redact, 160);
      if (clean) commands.push(clean);
    }
  }
  return {
    filesRead: [...filesRead].slice(0, 30),
    filesModified: [...filesModified].slice(0, 30),
    commands: commands.slice(0, 10),
    toolCounts,
  };
}

export function detectType(activity: TurnActivity, filesModified: string[], hasErrors: boolean): ObservationType {
  const text = `${activity.prompt}\n${activity.assistantText}`.toLowerCase();
  const errorSignal = hasErrors || /\b(error|failed|failure|exception|traceback|bug|fix(ed|ing)?|broken)\b|错误|失败|报错|修复|异常|排查/.test(text);
  const securitySignal = /security|vulnerab|漏洞|xss|csrf|injection|注入|secret leak|凭据泄露/.test(text);
  if (securitySignal && (errorSignal || /漏洞|vulnerab|security/.test(text))) return "security_alert";
  if (errorSignal) return "bugfix";
  if (/refactor|restructure|clean ?up|rename|重构|重构代码|整理代码|提取|简化/.test(text)) return "refactor";
  if (/\b(decided|decision|chose|chosen|trade-?off|instead of|we will use|let's use|approach)\b|决定|采用|选择了|方案是|权衡/.test(text)) return "decision";
  if (/\b(implement|add(ed|ing)?|feature|create(d)?|build|support)\b|实现|新增|添加|功能|支持/.test(text) && filesModified.length > 0) return "feature";
  if (filesModified.length === 0) return "discovery";
  return "change";
}

function deriveTitle(activity: TurnActivity, filesModified: string[], toolCounts: Record<string, number>, redact: boolean): string {
  const assistant = activity.assistantText.trim();
  const prompt = activity.prompt.trim();
  let candidate = "";
  if (assistant) {
    const lines = assistant.split("\n").map((l) => l.trim()).filter(Boolean);
    // Prefer the first substantial prose line, skipping fences and headings.
    for (const line of lines) {
      if (line.startsWith("```")) continue;
      const cleaned = stripMarkdown(line);
      if (cleaned.length >= 10 && !/^(done|ok|okay|sure|完成|好的)[.!。！]?$/i.test(cleaned)) {
        candidate = cleaned;
        break;
      }
    }
  }
  if (!candidate && prompt) {
    candidate = stripMarkdown(firstLine(prompt));
  }
  if (!candidate) {
    const toolNames = Object.keys(toolCounts);
    if (filesModified.length > 0) {
      candidate = `Updated ${filesModified.map((f) => f.split("/").pop()).slice(0, 3).join(", ")}`;
    } else if (toolNames.length > 0) {
      candidate = `Session activity: ${toolNames.slice(0, 4).join(", ")}`;
    } else {
      candidate = "Session activity";
    }
  }
  candidate = candidate.replace(/[.。!！?？\s]+$/g, "").trim();
  return truncate(sanitizeInline(candidate, redact, 120), 84);
}

function deriveFacts(
  activity: TurnActivity,
  filesRead: string[],
  filesModified: string[],
  commands: string[],
  redact: boolean,
): string[] {
  const facts: string[] = [];
  for (const f of filesModified.slice(0, 10)) facts.push(`Modified ${f}`);
  for (const f of filesRead.slice(0, 10)) facts.push(`Read ${f}`);
  for (const c of commands.slice(0, 5)) facts.push(`Ran ${c}`);
  for (const r of activity.toolResults) {
    if (r.isError) {
      const excerpt = sanitizeInline(r.text || "tool call failed", redact, 160);
      facts.push(`Error in ${r.toolName}: ${excerpt}`);
    }
  }
  // Key outcome sentences from the assistant response.
  const sentences = activity.assistantText
    .replace(/```[\s\S]*?```/g, " ")
    .split(/\n+|(?<=[.!?。！？])\s+/)
    .map((s) => stripMarkdown(s))
    .filter((s) => s.length >= 20 && s.length <= 220);
  for (const s of sentences.slice(0, 3)) {
    const clean = sanitizeInline(s, redact, 220);
    if (clean && !facts.some((f) => f.endsWith(clean))) facts.push(clean);
  }
  return facts.slice(0, 24);
}

function deriveConcepts(activity: TurnActivity, type: ObservationType, filesModified: string[]): string[] {
  const haystack = `${activity.prompt}\n${activity.assistantText}\n${filesModified.join(" ")}`;
  const concepts = new Set<string>();
  concepts.add(TYPE_CONCEPT[type]);
  for (const re of CONCEPT_DICTIONARY) {
    const m = haystack.match(re);
    if (m && m[0]) {
      const label = m[0].toLowerCase();
      const normalized = /sqlite|fts/.test(label)
        ? "sqlite"
        : /测试|test/.test(label)
          ? "tests"
          : label.slice(0, 24);
      concepts.add(normalized);
    }
  }
  for (const f of filesModified.slice(0, 3)) {
    const base = f.split("/").pop();
    if (base) concepts.add(base.replace(/\.[a-z0-9]+$/i, "").toLowerCase().slice(0, 24));
  }
  return [...concepts].filter(Boolean).slice(0, 10);
}

/** Deterministic, dependency-free compression of one turn into a structured observation. */
export function heuristicSummarize(activity: TurnActivity, redact = true): ObservationInput {
  const prompt = sanitizeText(activity.prompt, redact, 600);
  const assistantText = sanitizeText(activity.assistantText, redact, 1600);
  const { filesRead, filesModified, commands, toolCounts } = extractFileActivity(activity, redact);
  const errorResults = activity.toolResults.filter((r) => r.isError);
  const type = detectType(activity, filesModified, errorResults.length > 0);
  const title = deriveTitle(
    { ...activity, prompt, assistantText },
    filesModified,
    toolCounts,
    redact,
  );
  const subtitleParts: string[] = [];
  const actionCount = Object.values(toolCounts).reduce((a, b) => a + b, 0) + errorResults.length;
  if (actionCount > 0) subtitleParts.push(`${actionCount} action${actionCount === 1 ? "" : "s"}`);
  if (filesModified.length > 0) subtitleParts.push(`${filesModified.length} file${filesModified.length === 1 ? "" : "s"} modified`);
  if (prompt && title !== truncate(stripMarkdown(firstLine(prompt)), 84)) subtitleParts.push(truncate(stripMarkdown(firstLine(prompt)), 80));
  const subtitle = sanitizeInline(subtitleParts.join(" · "), redact, 160);

  const narrativeParts: string[] = [];
  if (prompt) narrativeParts.push(`Task: ${prompt}`);
  if (assistantText) narrativeParts.push(`Outcome: ${truncate(assistantText, 900)}`);
  if (commands.length > 0) narrativeParts.push(`Commands: ${commands.join(" | ")}`);
  if (filesModified.length > 0) narrativeParts.push(`Files modified: ${filesModified.join(", ")}`);
  if (filesRead.length > 0) narrativeParts.push(`Files read: ${filesRead.join(", ")}`);
  if (errorResults.length > 0) {
    narrativeParts.push(
      `Errors: ${errorResults
        .map((r) => `${r.toolName}: ${sanitizeInline(r.text || "failed", redact, 160)}`)
        .join(" | ")}`,
    );
  }
  const narrative = narrativeParts.join("\n\n");
  const facts = deriveFacts(activity, filesRead, filesModified, commands, redact);
  const concepts = deriveConcepts(activity, type, filesModified);

  return {
    session_id: activity.sessionId,
    project: activity.project,
    project_name: activity.projectName,
    prompt_number: activity.promptNumber,
    type,
    title,
    subtitle,
    narrative,
    facts,
    concepts,
    files_read: filesRead,
    files_modified: filesModified,
    source: "auto",
    summary_source: "heuristic",
    created_at: activity.createdAt,
  };
}

// ── Optional model-based compression ────────────────────────────────────────

export interface ModelSummarizerRuntime {
  modelRegistry: {
    complete: (model: unknown, context: unknown, options?: unknown) => Promise<unknown>;
  };
  model: unknown;
}

const MODEL_SYSTEM_PROMPT =
  "You compress one coding-agent turn into a durable memory record. Respond with ONLY a JSON object: " +
  '{"type": one of "decision"|"bugfix"|"feature"|"refactor"|"discovery"|"change"|"security_alert"|"note", ' +
  '"title": short past-tense title (<=80 chars), "subtitle": one line, "narrative": concise 2-5 sentence account of task, outcome, key files and errors, ' +
  '"facts": array of short factual bullets, "concepts": array of 1-8 short topic tags}. ' +
  "Never invent actions that did not happen. Keep exact file paths and commands that were used. Do not include secrets.";

function extractTextFromAssistantMessage(message: unknown): string {
  if (!message || typeof message !== "object") return "";
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === "object" && (block as { type?: string }).type === "text") {
      const text = (block as { text?: unknown }).text;
      if (typeof text === "string") parts.push(text);
    }
  }
  return parts.join("\n").trim();
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1]! : text;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Refine a heuristic observation with a host-model summary (claude-mem style second-pass
 * compression). Returns null on any failure so callers can keep the heuristic record.
 */
export async function modelRefine(
  activity: TurnActivity,
  heuristic: ObservationInput,
  runtime: ModelSummarizerRuntime,
  opts: { redact?: boolean; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<Partial<ObservationInput> | null> {
  if (!runtime?.modelRegistry || typeof runtime.modelRegistry.complete !== "function" || !runtime.model) {
    return null;
  }
  const redact = opts.redact !== false;
  const digest = [
    `User prompt:\n${sanitizeText(activity.prompt, redact, 1200)}`,
    `Assistant response:\n${sanitizeText(activity.assistantText, redact, 2400)}`,
    `Tool calls: ${JSON.stringify(
      activity.toolCalls.slice(0, 25).map((c) => ({ name: c.name, args: sanitizeText(JSON.stringify(c.args ?? {}), redact, 300) })),
    )}`,
    `Tool errors: ${JSON.stringify(
      activity.toolResults
        .filter((r) => r.isError)
        .slice(0, 10)
        .map((r) => ({ tool: r.toolName, error: sanitizeInline(r.text, redact, 300) })),
    )}`,
    `Heuristic draft:\n${JSON.stringify({ type: heuristic.type, title: heuristic.title, narrative: heuristic.narrative })}`,
  ].join("\n\n");

  const timeout = opts.timeoutMs ?? 20000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const call = runtime.modelRegistry.complete(
      runtime.model,
      {
        systemPrompt: MODEL_SYSTEM_PROMPT,
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: digest }],
            timestamp: Date.now(),
          },
        ],
      },
      opts.signal ? { signal: opts.signal } : undefined,
    );
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("pi-mem model summary timed out")), timeout);
      timer.unref?.();
    });
    const result = await Promise.race([call, timeoutPromise]);
    const text = extractTextFromAssistantMessage(result);
    const obj = parseJsonObject(text);
    if (!obj) return null;
    const allowedTypes: ObservationType[] = ["decision", "bugfix", "feature", "refactor", "discovery", "change", "security_alert", "note"];
    const type = allowedTypes.includes(String(obj.type) as ObservationType)
      ? (String(obj.type) as ObservationType)
      : heuristic.type;
    const title = typeof obj.title === "string" && obj.title.trim() ? sanitizeInline(obj.title, redact, 100) : heuristic.title;
    const narrative =
      typeof obj.narrative === "string" && obj.narrative.trim()
        ? sanitizeText(obj.narrative, redact, 1600)
        : heuristic.narrative;
    const subtitle = typeof obj.subtitle === "string" ? sanitizeInline(obj.subtitle, redact, 160) : heuristic.subtitle;
    const facts = Array.isArray(obj.facts)
      ? obj.facts.map((f) => sanitizeInline(f, redact, 240)).filter(Boolean).slice(0, 24)
      : heuristic.facts;
    const concepts = Array.isArray(obj.concepts)
      ? obj.concepts.map((c) => sanitizeInline(c, redact, 40)).filter(Boolean).slice(0, 10)
      : heuristic.concepts;
    return {
      type,
      title: title || heuristic.title,
      subtitle,
      narrative: narrative || heuristic.narrative,
      facts: facts && facts.length > 0 ? facts : heuristic.facts,
      concepts: concepts && concepts.length > 0 ? concepts : heuristic.concepts,
      summary_source: "model",
    };
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ── AI-consolidated project memory digest ───────────────────────────────────

const DIGEST_SYSTEM_PROMPT =
  "You maintain the consolidated long-term memory of a software project for a coding agent. " +
  "Merge the provided observations into ONE deduplicated, coherent Markdown digest.\n" +
  "Rules:\n" +
  "- Merge duplicates and repeated themes; keep every durable decision, preference, rule, architecture fact, bugfix, command, file path and open task.\n" +
  "- Preserve exact file paths, commands, identifiers and error messages that matter.\n" +
  "- Never invent facts that are not in the observations. If something is tentative or unresolved, say so.\n" +
  "- Write in the dominant language of the observations (use Chinese if they are mainly Chinese).\n" +
  "- Use short Markdown sections with '## ' headings; only include sections that have real content.\n" +
  "- Prefer bullets. Be concise but complete, at most about 1200 words. Do not include secrets or credentials.\n" +
  "- Output ONLY the digest Markdown, no preamble and no code fences.";

function serializeObservationForDigest(o: Observation): string {
  const lines = [
    `#${o.id} [${o.type}] ${o.title}`, 
    o.subtitle ? `summary: ${o.subtitle}` : "",
    o.narrative ? `narrative: ${o.narrative.replace(/\s+/g, " ").slice(0, 700)}` : "",
    o.facts.length ? `facts: ${o.facts.slice(0, 12).join(" | ")}` : "",
    o.concepts.length ? `concepts: ${o.concepts.slice(0, 10).join(", ")}` : "",
    o.files_modified.length ? `files_modified: ${o.files_modified.slice(0, 12).join(", ")}` : "",
    o.files_read.length ? `files_read: ${o.files_read.slice(0, 12).join(", ")}` : "",
  ];
  return lines.filter(Boolean).join("\n");
}

function chunkDigestTexts(texts: string[], maxChars: number): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let size = 0;
  for (const text of texts) {
    if (current.length > 0 && size + text.length > maxChars) {
      chunks.push(current);
      current = [];
      size = 0;
    }
    current.push(text);
    size += text.length + 2;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

type DigestCompletion = { ok: true; text: string } | { ok: false; reason: string };

async function completeDigestText(
  runtime: ModelSummarizerRuntime,
  userText: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<DigestCompletion> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const call = runtime.modelRegistry.complete(
      runtime.model,
      {
        systemPrompt: DIGEST_SYSTEM_PROMPT,
        messages: [{ role: "user", content: [{ type: "text", text: userText }], timestamp: Date.now() }],
      },
      signal ? { signal } : undefined,
    );
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("pi-mem digest model timed out")), timeoutMs);
      timer.unref?.();
    });
    const result = await Promise.race([call, timeoutPromise]);
    const text = extractTextFromAssistantMessage(result).trim();
    return text ? { ok: true, text } : { ok: false, reason: "empty model response" };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Consolidate all observations of a project into one deduplicated AI digest.
 * Long histories are summarized in chunks first, then merged in a final pass.
 * Returns null on any failure so callers can keep the previous digest; the
 * optional onError callback reports which pass failed and why.
 */
export async function consolidateObservations(
  observations: Observation[],
  runtime: ModelSummarizerRuntime,
  opts: { redact?: boolean; timeoutMs?: number; signal?: AbortSignal; onError?: (reason: string) => void } = {},
): Promise<string | null> {
  if (!Array.isArray(observations) || observations.length === 0) return null;
  if (!runtime?.modelRegistry || typeof runtime.modelRegistry.complete !== "function" || !runtime.model) {
    return null;
  }
  const redact = opts.redact !== false;
  const timeout = opts.timeoutMs ?? 45000;
  const capped = observations.slice(-1000);
  const serialized = capped.map((o) => serializeObservationForDigest(o));
  const chunks = chunkDigestTexts(serialized, 20000);

  let sourceText: string;
  if (chunks.length <= 1) {
    sourceText = `Project observations to merge (${capped.length} records):\n\n${serialized.join("\n\n")}`;
  } else {
    const partials: string[] = [];
    for (let i = 0; i < chunks.length; i++) {
      const part = await completeDigestText(
        runtime,
        `This is part ${i + 1}/${chunks.length} of the project history. Merge this slice into a concise intermediate summary; a final pass will merge all slices.\n\n${chunks[i]!.join("\n\n")}`,
        timeout,
        opts.signal,
      );
      if (!part.ok) {
        opts.onError?.(`part ${i + 1}/${chunks.length}: ${part.reason}`);
        return null;
      }
      partials.push(part.text);
      if (opts.signal?.aborted) return null;
    }
    sourceText =
      `Merge these intermediate summaries of ${capped.length} observations into the final project digest, removing duplicates and resolving repetition:\n\n` +
      partials.map((p, i) => `--- PART ${i + 1} ---\n${p}`).join("\n\n");
  }
  const result = await completeDigestText(runtime, sourceText, timeout, opts.signal);
  if (!result.ok) {
    opts.onError?.(`final merge: ${result.reason}`);
    return null;
  }
  return sanitizeText(result.text, redact, 8000).trim() || null;
}

/** Human-readable model identity for digest metadata. */
export function modelIdentity(model: unknown): string {
  if (!model) return "";
  if (typeof model === "string") return model;
  if (typeof model === "object") {
    const m = model as { id?: unknown; name?: unknown; provider?: unknown; model?: unknown };
    const id = String(m.id ?? m.name ?? m.model ?? "");
    const provider = String(m.provider ?? "");
    if (id && provider) return `${provider}/${id}`;
    if (id) return id;
  }
  return "host-model";
}
