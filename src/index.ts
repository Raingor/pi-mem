import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { buildSessionSummary, buildTurnActivity, extractAssistantMessage, projectFromCwd, titleFromContent } from "./capture.ts";
import {
  configPath,
  isProjectExcluded,
  isToolExcluded,
  loadConfig,
  writeConfigPatch,
  type PiMemConfig,
} from "./config.ts";
import { MemoryStore } from "./db.ts";
import {
  buildContextBlock,
  formatObservationDetail,
  formatObservationList,
  formatObservationsJson,
  formatTime,
  runSearch,
  runTimeline,
  saveManualObservation,
} from "./recall.ts";
import {
  modelChoices,
  modelSpec,
  resolveDigestModel,
  resolveModelSpec,
  writeModelCache,
} from "./models.ts";
import { sanitizeInline, sanitizeText } from "./redact.ts";
import { consolidateObservations, heuristicSummarize, modelIdentity, modelRefine } from "./summarize.ts";
import type { ObservationInput, TurnActivity } from "./types.ts";
import { startViewer, type ViewerHandle } from "./viewer.ts";

interface ModelQueueItem {
  id: number;
  activity: TurnActivity;
  heuristic: ObservationInput;
}

interface SessionState {
  sessionId: string;
  project: string;
  projectName: string;
  cwd: string;
  promptNumber: number;
  currentPrompt: string;
  contextBlock: string | null;
  modelQueue: ModelQueueItem[];
}

function logError(config: PiMemConfig, context: string, err: unknown): void {
  if (config.logLevel === "silent") return;
  const msg = err instanceof Error ? err.message : String(err);
  try {
    process.stderr.write(`[pi-mem] ${context}: ${msg}\n`);
  } catch {
    // ignore stderr failures
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Returns true once per installation/data dir so the viewer URL hint is shown on first run. */
function markInstallNoticeShown(dataDir: string): boolean {
  const marker = path.join(dataDir, ".install-notice-shown");
  try {
    if (fs.existsSync(marker)) return false;
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(marker, `${new Date().toISOString()}\n`);
    return true;
  } catch {
    return true;
  }
}

function resolveProjectFromCtx(ctx: ExtensionContext | ExtensionCommandContext): { project: string; projectName: string; cwd: string } {
  let cwd = "";
  try {
    cwd = ctx.cwd || ctx.sessionManager?.getCwd?.() || "";
  } catch {
    cwd = "";
  }
  if (!cwd) cwd = process.cwd();
  const { project, projectName } = projectFromCwd(cwd);
  return { project, projectName, cwd };
}

function resolveSessionId(ctx: ExtensionContext | ExtensionCommandContext): string {
  try {
    const id = ctx.sessionManager?.getSessionId?.();
    if (id) return id;
    const file = ctx.sessionManager?.getSessionFile?.();
    if (file) return path.basename(file).replace(/\.jsonl?$/i, "");
  } catch {
    // fall through
  }
  return "ephemeral";
}

const SUBCOMMANDS = [
  "status",
  "search",
  "recent",
  "timeline",
  "show",
  "remember",
  "forget",
  "export",
  "import",
  "compress",
  "digest",
  "model",
  "doctor",
  "rebuild",
  "projects",
  "viewer",
  "enable",
  "disable",
  "help",
];

export default function piMem(pi: ExtensionAPI): void {
  let config: PiMemConfig = loadConfig();
  let store: MemoryStore | null = null;
  let state: SessionState | null = null;
  let viewer: ViewerHandle | null = null;

  function ensureStore(): MemoryStore {
    if (!store || store.isClosed) {
      store = new MemoryStore(config.dbPath);
    }
    return store;
  }

  function openStore(): MemoryStore {
    if (store && !store.isClosed) {
      try {
        store.close();
      } catch {
        // ignore
      }
    }
    store = new MemoryStore(config.dbPath);
    return store;
  }

  function ensureState(ctx: ExtensionContext | ExtensionCommandContext): SessionState {
    const sessionId = resolveSessionId(ctx);
    const { project, projectName, cwd } = resolveProjectFromCtx(ctx);
    if (state && state.sessionId === sessionId && state.project === project) return state;
    const st = ensureStore();
    const existing = st.getSession(sessionId);
    const lastPrompt = st.getLastPrompt(sessionId);
    state = {
      sessionId,
      project,
      projectName,
      cwd,
      promptNumber: lastPrompt?.prompt_number ?? existing?.prompt_count ?? 0,
      currentPrompt: lastPrompt?.text ?? "",
      contextBlock: null,
      modelQueue: [],
    };
    return state;
  }

  function buildStatus(project: string): string {
    const st = ensureStore();
    const stats = st.stats();
    const projectStats = st.stats(project);
    let dbSize = "";
    try {
      if (config.dbPath !== ":memory:" && fs.existsSync(config.dbPath)) {
        dbSize = ` (${formatBytes(fs.statSync(config.dbPath).size)})`;
      }
    } catch {
      // ignore
    }
    return [
      "pi-mem status",
      `enabled: ${config.enabled ? "yes" : "no"} · capture: ${config.capture ? "yes" : "no"} · inject: ${config.inject ? "yes" : "no"} · summarizer: ${config.summarizer}`,
      `db: ${config.dbPath}${dbSize}`,
      `stored: ${stats.observations} observations · ${stats.sessions} sessions · ${stats.prompts} prompts · ${stats.projects} projects`,
      `current project: ${project} — ${projectStats.observations} observations, ${projectStats.sessions} sessions`,
      `digest: ${(() => {
        const d = st.getDigest(project);
        return d
          ? `${d.observation_count} observations merged ${formatTime(d.updated_at)} (${d.model || "host-model"})`
          : "not generated yet";
      })()}`,
      `AI merge model: ${config.digestModel ? `override ${config.digestModel}` : "follow Pi current default model"}`,
      `config: ${configPath()}`,
      "tools: mem_search, mem_timeline, mem_get_observations, mem_save, mem_context",
      "commands: /mem status|search|recent|timeline|show|remember|forget|export|import|compress|digest|model|doctor|rebuild|projects|viewer|enable|disable",
    ].join("\n");
  }

  async function flushModelQueue(ctx: ExtensionContext | ExtensionCommandContext, max = 4): Promise<number> {
    if (!state || config.summarizer !== "model" || state.modelQueue.length === 0) return 0;
    const runtime = ctx as unknown as {
      modelRegistry?: { complete?: (model: unknown, context: unknown, options?: unknown) => Promise<unknown> };
      model?: unknown;
    };
    if (!runtime.modelRegistry || typeof runtime.modelRegistry.complete !== "function" || !runtime.model) {
      state.modelQueue = [];
      return 0;
    }
    const items = state.modelQueue.splice(0, Math.max(1, max));
    let refined = 0;
    for (const item of items) {
      try {
        const patch = await modelRefine(
          item.activity,
          item.heuristic,
          runtime as { modelRegistry: { complete: (model: unknown, context: unknown, options?: unknown) => Promise<unknown> }; model: unknown },
          { redact: config.redact, timeoutMs: 20000 },
        );
        if (patch) {
          ensureStore().updateObservation(item.id, patch);
          refined++;
        }
      } catch (err) {
        logError(config, "model summarize", err);
      }
    }
    return refined;
  }

  async function refreshDigest(
    ctx: ExtensionContext | ExtensionCommandContext,
    project: string,
    force = false,
  ): Promise<{ updated: boolean; count: number; error?: string }> {
    const st = ensureStore();
    const stats = st.stats(project);
    if (stats.observations === 0) {
      return { updated: false, count: 0, error: "no observations stored for this project" };
    }
    const latestId = st.latestObservationId(project);
    const current = st.getDigest(project);
    if (
      !force &&
      current &&
      current.observation_count === stats.observations &&
      current.last_observation_id === latestId
    ) {
      return { updated: false, count: stats.observations };
    }
    const runtime = ctx as unknown as {
      modelRegistry?: {
        complete?: (model: unknown, context: unknown, options?: unknown) => Promise<unknown>;
        getAvailable?: () => unknown[];
        getAll?: () => unknown[];
      };
      model?: unknown;
    };
    if (!runtime.modelRegistry || typeof runtime.modelRegistry.complete !== "function") {
      return { updated: false, count: stats.observations, error: "no active host model registry available" };
    }
    const selected = resolveDigestModel(runtime.modelRegistry, runtime.model, config.digestModel);
    if (!selected.model) {
      return { updated: false, count: stats.observations, error: selected.error ?? "no model available for digest" };
    }
    const observations = st.allObservations(project, 1000);
    let digestFailure = "";
    const content = await consolidateObservations(
      observations,
      {
        modelRegistry: { complete: runtime.modelRegistry.complete.bind(runtime.modelRegistry) },
        model: selected.model,
      },
      { redact: config.redact, timeoutMs: 45000, onError: (reason) => { digestFailure = reason; } },
    );
    if (!content) {
      return {
        updated: false,
        count: stats.observations,
        error: digestFailure
          ? `host model did not return a digest (${digestFailure.slice(0, 240)})`
          : "host model did not return a digest",
      };
    }
    st.setDigest(project, content, stats.observations, latestId, modelIdentity(selected.model));
    if (state && state.project === project) state.contextBlock = null;
    return { updated: true, count: stats.observations };
  }

  async function ensureViewerForSession(
    ctx: ExtensionContext | ExtensionCommandContext,
    project: string,
  ): Promise<{ url: string; error?: string; started?: boolean }> {
    if (viewer) return { url: viewer.url, started: false };
    const port = config.viewerPort;
    const modelRuntime = ctx as unknown as { modelRegistry?: unknown; model?: unknown };
    const choices = modelChoices(modelRuntime.modelRegistry);
    const currentModel = modelSpec(modelRuntime.model) ?? undefined;
    if (choices.length > 0) {
      try {
        writeModelCache(config.dataDir, choices, currentModel);
      } catch {
        // cache best effort
      }
    }
    try {
      viewer = await startViewer(ensureStore(), {
        port,
        getConfig: () => config,
        models: choices.length > 0 ? choices : undefined,
        currentModel,
        onModelChange: async (spec: string) => {
          config = writeConfigPatch({ digestModel: spec });
        },
        onDigestRefresh: async () => {
          const res = await refreshDigest(ctx, project, true);
          if (state && state.project === project) state.contextBlock = null;
          return { ok: res.updated, message: res.error };
        },
      });
      return { url: viewer.url, started: true };
    } catch (err) {
      const message = (err as Error).message;
      const fallbackUrl = `http://127.0.0.1:${port}/`;
      if (/EADDRINUSE|address already in use/i.test(message)) {
        try {
          const res = await fetch(fallbackUrl, { signal: AbortSignal.timeout(1500) });
          const html = await res.text();
          if (res.ok && /pi-mem/i.test(html)) return { url: fallbackUrl, started: false };
        } catch {
          // not an existing pi-mem viewer
        }
        return { url: fallbackUrl, error: `端口 ${port} 已被其它服务占用，可用 /mem viewer <port> 指定其它端口` };
      }
      return { url: fallbackUrl, error: message };
    }
  }

  function refreshSessionSummary(sessionId: string): void {
    try {
      const st = ensureStore();
      const observations = st.getSessionObservations(sessionId, 200);
      if (observations.length > 0) {
        st.setSessionSummary(sessionId, buildSessionSummary(observations));
      }
    } catch (err) {
      logError(config, "session summary", err);
    }
  }

  // ── Lifecycle hooks ────────────────────────────────────────────────────────

  pi.on("session_start", async (event, ctx) => {
    try {
      config = loadConfig();
      viewer = null;
      state = null;
      if (!config.enabled) return;
      const st = openStore();
      try {
        const modelRuntime = ctx as unknown as { modelRegistry?: unknown; model?: unknown };
        const choices = modelChoices(modelRuntime.modelRegistry);
        if (choices.length > 0) {
          writeModelCache(config.dataDir, choices, modelSpec(modelRuntime.model) ?? undefined);
        }
      } catch {
        // Model catalogue cache is best-effort.
      }
      const s = ensureState(ctx);
      st.upsertSession(s.sessionId, s.project, s.projectName, s.cwd);
      const projectStats = st.stats(s.project);
      const observedSessions = st.countObservedSessions(s.project);
      if (config.inject && !isProjectExcluded(s.project, config)) {
        // Use the shared store instance: buildContextBlock only reads.
        s.contextBlock = buildContextBlock(st, s.project, config);
      }
      if (ctx.hasUI) {
        const memoryCount = projectStats.observations;
        if (memoryCount > 0) {
          const sessionCount = observedSessions;
          ctx.ui.notify?.(
            `pi-mem: loaded ${memoryCount} memor${memoryCount === 1 ? "y" : "ies"} from ${sessionCount} session${sessionCount === 1 ? "" : "s"} for ${s.projectName}`,
            "info",
          );
        }
        ctx.ui.setStatus?.("pi-mem", memoryCount > 0 ? `mem ${memoryCount}` : undefined);
        const firstNotice = markInstallNoticeShown(config.dataDir);
        const v = await ensureViewerForSession(ctx, s.project);
        if (firstNotice) {
          if (v.error) {
            ctx.ui.notify?.(`pi-mem: Viewer 可以通过 ${v.url} 访问（提示：${v.error}）`, "warning");
          } else {
            ctx.ui.notify?.(`pi-mem: Viewer 可以通过 ${v.url} 访问（只读，仅本机）`, "info");
          }
        }
      }
      // Session reason is informational only; "reload" reopens the store above.
      void event;
    } catch (err) {
      logError(config, "session_start", err);
    }
  });

  pi.on("before_agent_start", async (event, ctx) => {
    try {
      if (!config.enabled) return;
      const s = ensureState(ctx);
      if (isProjectExcluded(s.project, config)) return;

      if (event.messageType === "user" && config.capture && config.summarizer !== "off") {
        const prompt = sanitizeText(event.prompt ?? "", config.redact, 800);
        if (prompt) {
          s.promptNumber += 1;
          s.currentPrompt = prompt;
          ensureStore().insertPrompt(s.sessionId, s.project, s.promptNumber, prompt);
        }
      }

      if (config.inject) {
        if (!s.contextBlock) {
          const block = buildContextBlock(ensureStore(), s.project, config);
          if (block) s.contextBlock = block;
        }
        if (s.contextBlock) {
          try {
            event.systemPromptOptions.sections["pi-mem-context"] = s.contextBlock;
          } catch {
            // Fallback for hosts where sections is frozen: return systemPrompt.
            return { systemPrompt: `${event.systemPrompt}\n\n<pi-mem-context>\n${s.contextBlock}\n</pi-mem-context>` };
          }
        }
      }
    } catch (err) {
      logError(config, "before_agent_start", err);
    }
  });

  pi.on("turn_end", async (event, ctx) => {
    try {
      if (!config.enabled || !config.capture || config.summarizer === "off") return;
      const s = ensureState(ctx);
      if (isProjectExcluded(s.project, config)) return;
      const st = ensureStore();

      const assistant = extractAssistantMessage(event.message);
      const hasActivity =
        assistant.text.trim().length > 0 ||
        assistant.toolCalls.length > 0 ||
        (Array.isArray(event.toolResults) && event.toolResults.length > 0);
      if (!hasActivity) return;

      const activity = buildTurnActivity({
        sessionId: s.sessionId,
        project: s.project,
        projectName: s.projectName,
        promptNumber: s.promptNumber,
        prompt: s.currentPrompt,
        assistantMessage: event.message,
        toolResults: event.toolResults,
        createdAt: Date.now(),
        redact: config.redact,
        excludeTools: config.excludeTools,
      });
      const filteredCalls = activity.toolCalls.filter((c) => !isToolExcluded(c.name, config));
      const filteredResults = activity.toolResults.filter((r) => !isToolExcluded(r.toolName, config));
      if (filteredCalls.length === 0 && filteredResults.length === 0 && !activity.assistantText && !activity.prompt) {
        return;
      }
      const input = heuristicSummarize(activity, config.redact);
      const res = st.insertObservation(input);
      st.upsertSession(s.sessionId, s.project, s.projectName, s.cwd);
      if (res.inserted && config.summarizer === "model") {
        s.modelQueue.push({ id: res.id, activity, heuristic: input });
        if (s.modelQueue.length > 20) s.modelQueue.splice(0, s.modelQueue.length - 20);
      }
    } catch (err) {
      logError(config, "turn_end", err);
    }
  });

  pi.on("agent_settled", async (event, ctx) => {
    try {
      if (!config.enabled) return;
      if (state) {
        if (config.summarizer === "model") {
          await flushModelQueue(ctx);
        }
        refreshSessionSummary(state.sessionId);
        ensureStore().upsertSession(state.sessionId, state.project, state.projectName, state.cwd);
        if (config.summarizer === "model" && config.consolidate) {
          const res = await refreshDigest(ctx, state.project, false);
          if (res.error) logError(config, "digest", new Error(res.error));
        }
      }
      void event;
    } catch (err) {
      logError(config, "agent_settled", err);
    }
  });

  pi.on("session_shutdown", async (_event, _ctx) => {
    try {
      if (state) {
        refreshSessionSummary(state.sessionId);
        try {
          ensureStore().endSession(state.sessionId);
        } catch {
          // store may already be closed
        }
      }
      if (viewer) {
        try {
          await viewer.close();
        } catch {
          // ignore
        }
        viewer = null;
      }
      if (store && !store.isClosed) store.close();
      store = null;
      state = null;
    } catch (err) {
      logError(config, "session_shutdown", err);
    }
  });

  // ── Tools (progressive disclosure recall) ──────────────────────────────────

  const disabledText = "pi-mem is disabled. Enable it with `/mem enable` or set PI_MEM_ENABLED=true.";

  pi.registerTool({
    name: "mem_search",
    label: "Memory Search",
    description:
      "Search pi-mem persistent memory (past decisions, bugfixes, features, discoveries) for this project or all projects. " +
      "Returns a compact table with observation IDs; then use mem_timeline for surrounding context and mem_get_observations for full records.",
    promptSnippet: "Search persistent cross-session memory (observations) for this project",
    promptGuidelines: [
      "Use mem_search before re-investigating prior decisions, fixes, or discoveries; follow it with mem_timeline for context and mem_get_observations only for the records you need.",
    ],
    parameters: Type.Object({
      query: Type.Optional(Type.String({ description: "Keywords to search for in titles, narratives, facts, concepts and files." })),
      limit: Type.Optional(Type.Number({ description: "Maximum results (1-50, default 10)." })),
      type: Type.Optional(
        Type.String({
          description: "Filter by observation type: decision, bugfix, feature, refactor, discovery, change, security_alert, note.",
        }),
      ),
      scope: Type.Optional(
        Type.Union([Type.Literal("project"), Type.Literal("all")], {
          description: "Search only the current project (default) or all projects.",
        }),
      ),
      project: Type.Optional(Type.String({ description: "Explicit project path filter (optional)." })),
      since: Type.Optional(Type.String({ description: "Only observations newer than this (e.g. 7d, 24h, or ISO date)." })),
      session_id: Type.Optional(Type.String({ description: "Restrict to a specific session ID." })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      try {
        if (!config.enabled) return { content: [{ type: "text", text: disabledText }], details: {} };
        const { project } = resolveProjectFromCtx(ctx);
        const out = runSearch(
          ensureStore(),
          {
            query: params.query,
            limit: params.limit,
            type: params.type,
            scope: params.scope,
            project: params.project,
            since: params.since,
            sessionId: params.session_id,
          },
          project,
          config,
        );
        return { content: [{ type: "text", text: out.text }], details: out.details };
      } catch (err) {
        return { content: [{ type: "text", text: `pi-mem search error: ${(err as Error).message}` }], details: { error: true } };
      }
    },
  });

  pi.registerTool({
    name: "mem_timeline",
    label: "Memory Timeline",
    description:
      "Show observations around an anchor in chronological order (progressive-disclosure step 2). " +
      "Anchor can be an observation ID, S<session-id>, ISO timestamp, or a search query; returns neighboring observation IDs.",
    promptSnippet: "Show memory observations before/after an anchor (observation ID, session, time, or query)",
    promptGuidelines: [
      "Use mem_timeline after mem_search to see what happened around an observation before fetching full records.",
    ],
    parameters: Type.Object({
      anchor: Type.Optional(
        Type.Union([Type.String(), Type.Number()], {
          description: "Observation ID (e.g. 12), S<session-id>, ISO timestamp, or query text.",
        }),
      ),
      query: Type.Optional(Type.String({ description: "Use the best matching observation for the query as the anchor." })),
      depth_before: Type.Optional(Type.Number({ description: "Observations before the anchor (default 5)." })),
      depth_after: Type.Optional(Type.Number({ description: "Observations after the anchor (default 5)." })),
      scope: Type.Optional(
        Type.Union([Type.Literal("project"), Type.Literal("all")], {
          description: "Whether the anchor must belong to the current project (default project).",
        }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      try {
        if (!config.enabled) return { content: [{ type: "text", text: disabledText }], details: {} };
        const { project } = resolveProjectFromCtx(ctx);
        const out = runTimeline(
          ensureStore(),
          {
            anchor: params.anchor,
            query: params.query,
            depthBefore: params.depth_before,
            depthAfter: params.depth_after,
            scope: params.scope,
          },
          project,
          config,
        );
        return { content: [{ type: "text", text: out.text }], details: out.details };
      } catch (err) {
        return { content: [{ type: "text", text: `pi-mem timeline error: ${(err as Error).message}` }], details: { error: true } };
      }
    },
  });

  pi.registerTool({
    name: "mem_get_observations",
    label: "Memory Get Observations",
    description:
      "Fetch full observation records (title, narrative, facts, concepts, files, timestamps) as JSON for IDs returned by mem_search or mem_timeline.",
    promptSnippet: "Fetch full pi-mem observation records as JSON by ID",
    promptGuidelines: [
      "Use mem_get_observations only for the specific IDs returned by mem_search or mem_timeline that you actually need.",
    ],
    parameters: Type.Object({
      ids: Type.Array(Type.Number(), { description: "Observation IDs to fetch (max 50)." }),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      try {
        if (!config.enabled) return { content: [{ type: "text", text: disabledText }], details: {} };
        const requested = [...new Set((params.ids ?? []).map((n) => Number(n)).filter((n) => Number.isFinite(n)))].slice(0, 50);
        const st = ensureStore();
        const found = st.getObservationsByIds(requested);
        const foundIds = new Set(found.map((o) => o.id));
        const missing = requested.filter((id) => !foundIds.has(id));
        return {
          content: [{ type: "text", text: formatObservationsJson(found) }],
          details: { requested, found: found.map((o) => o.id), missing },
        };
      } catch (err) {
        return { content: [{ type: "text", text: `pi-mem get error: ${(err as Error).message}` }], details: { error: true } };
      }
    },
  });

  pi.registerTool({
    name: "mem_save",
    label: "Memory Save",
    description:
      "Save an explicit long-term memory (decision, preference, finding, bugfix) into pi-mem for this project so future sessions can recall it.",
    promptSnippet: "Save an explicit long-term memory record for this project",
    promptGuidelines: [
      "Use mem_save when the user asks to remember something or when a durable decision or discovery should survive future sessions.",
    ],
    parameters: Type.Object({
      content: Type.String({ description: "The memory content to store (self-contained narrative)." }),
      title: Type.Optional(Type.String({ description: "Short title (defaults to first line of content)." })),
      type: Type.Optional(
        Type.String({
          description: "Observation type: decision, bugfix, feature, refactor, discovery, change, security_alert, note (default note).",
        }),
      ),
      facts: Type.Optional(Type.Array(Type.String(), { description: "Short factual bullets." })),
      concepts: Type.Optional(Type.Array(Type.String(), { description: "Topic tags." })),
      files_modified: Type.Optional(Type.Array(Type.String(), { description: "Relevant modified files." })),
      files_read: Type.Optional(Type.Array(Type.String(), { description: "Relevant read files." })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      try {
        if (!config.enabled) return { content: [{ type: "text", text: disabledText }], details: {} };
        const { project, projectName } = resolveProjectFromCtx(ctx);
        const sessionId = resolveSessionId(ctx);
        const { observation } = saveManualObservation(ensureStore(), {
          title: params.title,
          content: params.content,
          type: params.type,
          facts: params.facts,
          concepts: params.concepts,
          files_modified: params.files_modified,
          files_read: params.files_read,
          project,
          projectName,
          sessionId,
          promptNumber: state?.sessionId === sessionId ? state.promptNumber : 0,
          redact: config.redact,
        });
        return {
          content: [
            {
              type: "text",
              text: `Saved pi-mem observation #${observation.id} [${observation.type}] "${observation.title}" for project ${project}.`,
            },
          ],
          details: { id: observation.id, project, type: observation.type },
        };
      } catch (err) {
        return { content: [{ type: "text", text: `pi-mem save error: ${(err as Error).message}` }], details: { error: true } };
      }
    },
  });

  pi.registerTool({
    name: "mem_context",
    label: "Memory Context",
    description: "Return the current compact pi-mem context index for this project (the same index injected into the system prompt).",
    promptSnippet: "Show the compact pi-mem project memory index",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      try {
        if (!config.enabled) return { content: [{ type: "text", text: disabledText }], details: {} };
        const { project } = resolveProjectFromCtx(ctx);
        const block = buildContextBlock(ensureStore(), project, config);
        const stats = ensureStore().stats(project);
        return {
          content: [
            {
              type: "text",
              text: block ?? `No pi-mem observations stored yet for project ${project}. Memories are captured automatically as you work, or saved with mem_save.`,
            },
          ],
          details: { project, hasContext: Boolean(block), observations: stats.observations },
        };
      } catch (err) {
        return { content: [{ type: "text", text: `pi-mem context error: ${(err as Error).message}` }], details: { error: true } };
      }
    },
  });

  // ── Slash command: /mem ────────────────────────────────────────────────────

  pi.registerCommand("mem", {
    description: "pi-mem: status, search, recent, timeline, show, remember, forget, export, import, doctor, viewer, enable/disable",
    getArgumentCompletions(prefix: string) {
      const p = prefix.trim().toLowerCase();
      return SUBCOMMANDS.filter((c) => c.startsWith(p)).map((c) => ({ value: c, label: c }));
    },
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const notify = (msg: string, type: "info" | "warning" | "error" = "info") => {
        if (ctx.hasUI) ctx.ui.notify(msg, type);
        else process.stdout.write(msg + "\n");
      };
      const trimmed = args.trim();
      const parts = trimmed.length ? trimmed.split(/\s+/) : [];
      const sub = (parts[0] ?? "status").toLowerCase();
      const rest = trimmed.slice(parts[0]?.length ?? 0).trim();
      try {
        if (!config.enabled && !["enable", "help", "status"].includes(sub)) {
          notify(disabledText, "warning");
          return;
        }
        const st = ensureStore();
        const { project } = resolveProjectFromCtx(ctx);

        switch (sub) {
          case "status":
            notify(buildStatus(project));
            return;
          case "help":
            notify(
              [
                "pi-mem commands:",
                "/mem status — show config and stored memory counts",
                "/mem search <query> — search observations",
                "/mem recent [n] — list recent observations",
                "/mem timeline <id|S<session>|ISO date|query> — show observations around an anchor",
                "/mem show <id> — show a full observation",
                "/mem remember <content> — save a manual memory",
                "/mem forget <id> — delete an observation",
                "/mem export [path] — export observations to JSON",
                "/mem import <path> — import a pi-mem JSON export",
                "/mem compress — run optional model summarization for queued turns",
                "/mem digest [refresh] — show or AI-merge all project observations into one digest",
                "/mem model [default|<provider/model>|current <provider/model>] — show or switch the AI merge model / Pi current model",
                "/mem doctor — check database integrity and configuration",
                "/mem rebuild — rebuild the full-text index",
                "/mem projects — list projects with stored observations",
                "/mem viewer [port|stop] — start/stop the read-only localhost viewer",
                "/mem enable | /mem disable — toggle pi-mem",
              ].join("\n"),
            );
            return;
          case "search": {
            if (!rest) {
              notify("Usage: /mem search <query>", "warning");
              return;
            }
            const out = runSearch(st, { query: rest, limit: config.searchLimit }, project, config);
            notify(out.text);
            return;
          }
          case "recent": {
            const n = Math.max(1, Math.min(Number.parseInt(rest || "10", 10) || 10, 50));
            const obs = st.recentObservations({ project, limit: n });
            notify(formatObservationList(obs, `Recent pi-mem observations for ${project}:`));
            return;
          }
          case "timeline": {
            if (!rest) {
              notify("Usage: /mem timeline <observation-id | S<session-id> | ISO date | query>", "warning");
              return;
            }
            const isAnchor = /^\d+$/.test(rest) || /^S/i.test(rest) || /^\d{4}-\d{2}-\d{2}/.test(rest);
            const out = runTimeline(st, isAnchor ? { anchor: rest } : { query: rest }, project, config);
            notify(out.text);
            return;
          }
          case "show": {
            const id = Number.parseInt(rest, 10);
            if (!Number.isFinite(id)) {
              notify("Usage: /mem show <id>", "warning");
              return;
            }
            const obs = st.getObservation(id);
            notify(obs ? formatObservationDetail(obs) : `pi-mem: observation #${id} not found.`, obs ? "info" : "warning");
            return;
          }
          case "remember": {
            if (!rest) {
              notify("Usage: /mem remember <content>", "warning");
              return;
            }
            const { projectName } = resolveProjectFromCtx(ctx);
            const { observation } = saveManualObservation(st, {
              content: rest,
              title: titleFromContent(rest),
              project,
              projectName,
              sessionId: resolveSessionId(ctx),
              promptNumber: state?.promptNumber ?? 0,
              redact: config.redact,
            });
            notify(`Saved pi-mem observation #${observation.id} [${observation.type}] "${observation.title}"`);
            return;
          }
          case "forget": {
            const id = Number.parseInt(rest, 10);
            if (!Number.isFinite(id)) {
              notify("Usage: /mem forget <id>", "warning");
              return;
            }
            const ok = st.deleteObservation(id);
            notify(ok ? `Deleted pi-mem observation #${id}.` : `pi-mem: observation #${id} not found.`, ok ? "info" : "warning");
            return;
          }
          case "export": {
            const outPath = rest ? path.resolve(rest) : path.join(config.dataDir, "exports", `pi-mem-${Date.now()}.json`);
            fs.mkdirSync(path.dirname(outPath), { recursive: true });
            const payload = st.exportData({});
            fs.writeFileSync(outPath, JSON.stringify(payload, null, 2) + "\n", "utf8");
            notify(`Exported ${payload.observations.length} observations to ${outPath}`);
            return;
          }
          case "import": {
            if (!rest) {
              notify("Usage: /mem import <path>", "warning");
              return;
            }
            const filePath = path.resolve(rest);
            if (!fs.existsSync(filePath)) {
              notify(`pi-mem: import file not found: ${filePath}`, "error");
              return;
            }
            const payload = JSON.parse(fs.readFileSync(filePath, "utf8"));
            const res = st.importData(payload);
            notify(`Imported ${res.observations} observations (${res.skipped} skipped, ${res.sessions} sessions) from ${filePath}`);
            return;
          }
          case "compress": {
            if (config.summarizer !== "model") {
              notify(`Automatic compression runs at every turn using the "${config.summarizer}" summarizer. Set summarizer="model" in config to enable host-model refinement.`);
              return;
            }
            const refined = await flushModelQueue(ctx, 20);
            notify(`Model compression finished: ${refined} observation(s) refined.`);
            return;
          }
          case "digest": {
            const force = /^(refresh|rebuild|update)$/i.test(rest);
            if (!force) {
              const current = st.getDigest(project);
              if (current) {
                notify(
                  `AI-merged memory digest for ${project} (${current.observation_count} observations, updated ${formatTime(current.updated_at)}, ${current.model || "host-model"}):\n\n${current.content}`,
                );
                return;
              }
            }
            const res = await refreshDigest(ctx, project, force);
            if (res.updated) {
              notify(`Merged ${res.count} observation(s) into the AI memory digest for ${project}.`);
            } else if (res.error) {
              notify(`pi-mem digest not updated: ${res.error}`, "warning");
            } else {
              notify("pi-mem digest is already up to date.");
            }
            return;
          }
          case "model": {
            const runtime = ctx as unknown as { modelRegistry?: unknown; model?: unknown };
            const registry = runtime.modelRegistry;
            const choices = modelChoices(registry);
            const current = modelSpec(runtime.model) ?? modelIdentity(runtime.model) ?? "unknown";
            const arg = rest.trim();
            if (!arg) {
              const lines = [
                "pi-mem AI merge model",
                `Pi current model: ${current}`,
                `AI merged-memory model: ${config.digestModel ? `override ${config.digestModel}` : `follow Pi current model (${current})`}`,
                `available models (${choices.length}):`,
                ...choices.slice(0, 60).map((c) => `  ${c.value}${c.value === current ? "  ← current" : ""}`),
              ];
              if (choices.length > 60) lines.push(`  … ${choices.length - 60} more models`);
              lines.push("usage: /mem model default | /mem model <provider/model> | /mem model current <provider/model>");
              notify(lines.join("\n"));
              return;
            }
            const parts = arg.split(/\s+/);
            const first = (parts[0] ?? "").toLowerCase();
            const tail = parts.slice(1).join(" ").trim();
            if (first === "default" || first === "reset") {
              config = writeConfigPatch({ digestModel: "" });
              notify(`AI merged memory will follow Pi current model (${current}).`);
              return;
            }
            if (first === "current" || first === "switch" || first === "use") {
              if (!tail) {
                notify("Usage: /mem model current <provider/model>", "warning");
                return;
              }
              const resolved = resolveModelSpec(registry, tail);
              if (!resolved) {
                notify(`Model not found: ${tail}. Run /mem model to list available models.`, "warning");
                return;
              }
              const ok = await pi.setModel(resolved as Parameters<typeof pi.setModel>[0]);
              if (!ok) {
                notify(`Pi refused to switch model to ${tail} (authentication missing?).`, "warning");
                return;
              }
              const switched = modelSpec(resolved) ?? tail;
              writeModelCache(config.dataDir, choices, switched);
              notify(
                `Pi current model switched to ${switched}. ` +
                  (config.digestModel
                    ? `AI merged memory still uses override ${config.digestModel}; run /mem model default to follow Pi current model.`
                    : "AI merged memory follows the Pi current model."),
              );
              return;
            }
            const resolved = resolveModelSpec(registry, arg);
            if (choices.length > 0 && !resolved) {
              notify(`Model not found: ${arg}. Run /mem model to list available models.`, "warning");
              return;
            }
            const canonical = resolved ? modelSpec(resolved) ?? arg : arg;
            if (!/^[A-Za-z0-9._:@/+~-]{1,200}$/.test(canonical)) {
              notify("Invalid model spec. Use provider/model.", "warning");
              return;
            }
            config = writeConfigPatch({ digestModel: canonical });
            writeModelCache(config.dataDir, choices, current);
            notify(`AI merged memory model set to ${canonical}. Takes effect on next auto merge or /mem digest refresh.`);
            return;
          }
          case "doctor": {
            const check = st.check();
            let dbSize = "n/a";
            try {
              if (config.dbPath !== ":memory:" && fs.existsSync(config.dbPath)) {
                dbSize = formatBytes(fs.statSync(config.dbPath).size);
              }
            } catch {
              // ignore
            }
            const stats = st.stats();
            notify(
              [
                "pi-mem doctor",
                `database: ${config.dbPath} (${dbSize})`,
                `integrity: ${check.ok ? "ok" : "issues: " + check.issues.join("; ")}`,
                `observations: ${stats.observations} · sessions: ${stats.sessions} · prompts: ${stats.prompts} · projects: ${stats.projects}`,
                `config: ${configPath()} (exists: ${fs.existsSync(configPath()) ? "yes" : "no (using defaults)"})`,
                `node: ${process.version} · node:sqlite: available`,
                `summarizer: ${config.summarizer} · consolidate: ${config.consolidate ? "on" : "off"} · redact: ${config.redact ? "on" : "off"}`,
                `AI merge model: ${config.digestModel ? `override ${config.digestModel}` : "follow Pi current default model"}`,
                `digest: ${st.getDigest(project) ? "present" : "not generated"}`,
              ].join("\n"),
              check.ok ? "info" : "warning",
            );
            return;
          }
          case "rebuild": {
            const n = st.rebuildFts();
            notify(`Rebuilt pi-mem full-text index for ${n} observations.`);
            return;
          }
          case "projects": {
            const projects = st.listProjects();
            if (projects.length === 0) {
              notify("pi-mem: no projects with observations yet.");
              return;
            }
            notify(
              projects
                .map((p) => `${p.project_name || p.project} — ${p.observations} obs · last ${new Date(p.last_at).toISOString().slice(0, 16).replace("T", " ")}Z\n  ${p.project}`)
                .join("\n"),
            );
            return;
          }
          case "viewer": {
            if (rest.toLowerCase() === "stop") {
              if (viewer) {
                await viewer.close();
                const old = viewer;
                viewer = null;
                notify(`Stopped pi-mem viewer (${old.url}).`);
              } else {
                notify("pi-mem viewer is not running.");
              }
              return;
            }
            const portArg = Number.parseInt(rest, 10);
            const port = Number.isFinite(portArg) && portArg > 0 ? portArg : config.viewerPort;
            if (viewer) {
              notify(`pi-mem viewer already running at ${viewer.url}`);
              return;
            }
            try {
              const modelRuntime = ctx as unknown as { modelRegistry?: unknown; model?: unknown };
              const choices = modelChoices(modelRuntime.modelRegistry);
              const currentModel = modelSpec(modelRuntime.model) ?? undefined;
              if (choices.length > 0) writeModelCache(config.dataDir, choices, currentModel);
              const viewerProject = project;
              viewer = await startViewer(st, {
                port,
                getConfig: () => config,
                models: choices.length > 0 ? choices : undefined,
                currentModel,
                onModelChange: async (spec: string) => {
                  config = writeConfigPatch({ digestModel: spec });
                },
                onDigestRefresh: async () => {
                  const res = await refreshDigest(ctx, viewerProject, true);
                  if (state && state.project === viewerProject) state.contextBlock = null;
                  return { ok: res.updated, message: res.error };
                },
              });
              notify(`pi-mem viewer started (read-only, loopback): ${viewer.url}`);
            } catch (err) {
              notify(`pi-mem viewer failed to start on port ${port}: ${(err as Error).message}`, "error");
            }
            return;
          }
          case "enable":
          case "disable": {
            config = writeConfigPatch({ enabled: sub === "enable" });
            notify(`pi-mem ${config.enabled ? "enabled" : "disabled"} (saved to ${configPath()}).`);
            return;
          }
          default:
            notify(`Unknown /mem subcommand "${sub}". Run /mem help for usage.`, "warning");
        }
      } catch (err) {
        notify(`pi-mem error: ${(err as Error).message}`, "error");
      }
    },
  });
}
