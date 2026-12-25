import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Runtime configuration for pi-mem. Every field can be overridden by config file or env. */
export interface PiMemConfig {
  /** Master switch. */
  enabled: boolean;
  /** Capture session activity into observations. */
  capture: boolean;
  /** Inject project memory into the system prompt. */
  inject: boolean;
  /** Summarization mode: deterministic heuristic, host model, or off (no new observations). */
  summarizer: "heuristic" | "model" | "off";
  /** Merge all project observations into an AI-consolidated digest when the host model is available. */
  consolidate: boolean;
  /** Model override for AI digest merging ("provider/model"); empty follows Pi's current default model. */
  digestModel: string;
  /** Maximum number of recent observations injected into the prompt. */
  maxContextObservations: number;
  /** Character budget for injected context. */
  maxContextChars: number;
  /** Default limit for search results. */
  searchLimit: number;
  /** Default depth before/after an anchor in timeline results. */
  timelineDepth: number;
  /** Project paths / glob patterns to exclude from capture and injection. */
  excludeProjects: string[];
  /** Tool names that are never captured as activity. */
  excludeTools: string[];
  /** Redact secrets and strip <private> blocks before storage. */
  redact: boolean;
  /** SQLite database path (defaults to <dataDir>/memory.db). */
  dbPath: string;
  /** Data directory (defaults to $PI_CODING_AGENT_DIR/pi-mem or ~/.pi/agent/pi-mem). */
  dataDir: string;
  /** Port for the optional localhost viewer. */
  viewerPort: number;
  /** Log level. */
  logLevel: "silent" | "error" | "warn" | "info" | "debug";
}

export const DEFAULT_EXCLUDED_TOOLS = [
  "mem_search",
  "mem_timeline",
  "mem_get_observations",
  "mem_save",
  "mem_context",
];

/** Resolve Pi's agent directory (respecting PI_CODING_AGENT_DIR). */
export function resolveAgentDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.PI_CODING_AGENT_DIR?.trim();
  if (override) return path.resolve(override);
  return path.join(os.homedir(), ".pi", "agent");
}

/** Resolve pi-mem's data directory. */
export function resolveDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.PI_MEM_DIR?.trim();
  if (override) return path.resolve(override);
  return path.join(resolveAgentDir(env), "pi-mem");
}

export function configPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveDataDir(env), "config.json");
}

export function defaultConfig(env: NodeJS.ProcessEnv = process.env): PiMemConfig {
  const dataDir = resolveDataDir(env);
  return {
    enabled: true,
    capture: true,
    inject: true,
    summarizer: "heuristic",
    consolidate: true,
    digestModel: "",
    maxContextObservations: 8,
    maxContextChars: 3000,
    searchLimit: 10,
    timelineDepth: 5,
    excludeProjects: [],
    excludeTools: [...DEFAULT_EXCLUDED_TOOLS],
    redact: true,
    dataDir,
    dbPath: path.join(dataDir, "memory.db"),
    viewerPort: 37788,
    logLevel: "warn",
  };
}

function envBool(value: string | undefined): boolean | undefined {
  if (value === undefined || value === "") return undefined;
  const v = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(v)) return true;
  if (["0", "false", "no", "off"].includes(v)) return false;
  return undefined;
}

function envInt(value: string | undefined): number | undefined {
  if (value === undefined || value === "") return undefined;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : undefined;
}

function readConfigFile(file: string): Partial<PiMemConfig> {
  try {
    if (!fs.existsSync(file)) return {};
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    return raw as Partial<PiMemConfig>;
  } catch {
    return {};
  }
}

/** Load config: defaults <- config.json <- environment overrides. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env, overrides?: Partial<PiMemConfig>): PiMemConfig {
  const base = defaultConfig(env);
  const filePath = path.join(env.PI_MEM_DIR?.trim() ? path.resolve(env.PI_MEM_DIR) : base.dataDir, "config.json");
  const fileCfg = readConfigFile(filePath);
  const cfg: PiMemConfig = { ...base, ...fileCfg, ...overrides };

  // Keep derived paths coherent unless explicitly overridden.
  if (!overrides?.dataDir && fileCfg.dataDir) cfg.dataDir = path.resolve(fileCfg.dataDir);
  // dbPath from env has highest priority.
  if (!overrides?.dbPath && !fileCfg.dbPath) cfg.dbPath = path.join(cfg.dataDir, "memory.db");

  const envEnabled = envBool(env.PI_MEM_ENABLED);
  if (envEnabled !== undefined) cfg.enabled = envEnabled;
  const envCapture = envBool(env.PI_MEM_CAPTURE);
  if (envCapture !== undefined) cfg.capture = envCapture;
  const envInject = envBool(env.PI_MEM_INJECT);
  if (envInject !== undefined) cfg.inject = envInject;
  const envRedact = envBool(env.PI_MEM_REDACT);
  if (envRedact !== undefined) cfg.redact = envRedact;
  const envConsolidate = envBool(env.PI_MEM_CONSOLIDATE);
  if (envConsolidate !== undefined) cfg.consolidate = envConsolidate;
  const envDigestModel = env.PI_MEM_DIGEST_MODEL?.trim();
  if (envDigestModel !== undefined) cfg.digestModel = envDigestModel;
  const envDb = env.PI_MEM_DB?.trim();
  if (envDb) cfg.dbPath = path.resolve(envDb);
  const envDir = env.PI_MEM_DIR?.trim();
  if (envDir) cfg.dataDir = path.resolve(envDir);
  const envSumm = env.PI_MEM_SUMMARIZER?.trim().toLowerCase();
  if (envSumm === "heuristic" || envSumm === "model" || envSumm === "off") cfg.summarizer = envSumm;
  const envLimit = envInt(env.PI_MEM_SEARCH_LIMIT);
  if (envLimit !== undefined && envLimit > 0) cfg.searchLimit = Math.min(envLimit, 50);
  const envCtxObs = envInt(env.PI_MEM_MAX_CONTEXT_OBSERVATIONS);
  if (envCtxObs !== undefined && envCtxObs >= 0) cfg.maxContextObservations = envCtxObs;
  const envCtxChars = envInt(env.PI_MEM_MAX_CONTEXT_CHARS);
  if (envCtxChars !== undefined && envCtxChars > 0) cfg.maxContextChars = envCtxChars;
  const envPort = envInt(env.PI_MEM_VIEWER_PORT);
  if (envPort !== undefined && envPort > 0) cfg.viewerPort = envPort;
  const envLog = env.PI_MEM_LOG_LEVEL?.trim().toLowerCase();
  if (envLog === "silent" || envLog === "error" || envLog === "warn" || envLog === "info" || envLog === "debug") {
    cfg.logLevel = envLog;
  }
  if (env.PI_MEM_EXCLUDE_TOOLS !== undefined) {
    cfg.excludeTools = env.PI_MEM_EXCLUDE_TOOLS.split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (typeof cfg.consolidate !== "boolean") cfg.consolidate = true;
  if (typeof cfg.digestModel !== "string") cfg.digestModel = "";
  cfg.digestModel = cfg.digestModel.trim();
  if (!Array.isArray(cfg.excludeProjects)) cfg.excludeProjects = [];
  if (!Array.isArray(cfg.excludeTools)) cfg.excludeTools = [...DEFAULT_EXCLUDED_TOOLS];
  cfg.summarizer = (["heuristic", "model", "off"].includes(String(cfg.summarizer))
    ? cfg.summarizer
    : "heuristic") as PiMemConfig["summarizer"];
  return cfg;
}

/** Patch config.json in place (used by `/mem enable|disable`). */
export function writeConfigPatch(patch: Partial<PiMemConfig>, env: NodeJS.ProcessEnv = process.env): PiMemConfig {
  const dataDir = resolveDataDir(env);
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, "config.json");
  const current = readConfigFile(file);
  const merged = { ...current, ...patch };
  fs.writeFileSync(file, JSON.stringify(merged, null, 2) + "\n", "utf8");
  return loadConfig(env);
}

/** Minimal glob matcher supporting *, ** and ? against a path. */
export function matchGlob(pattern: string, value: string): boolean {
  if (!pattern) return false;
  if (pattern === value) return true;
  const normalizedPattern = pattern.replace(/\\/g, "/");
  const normalizedValue = value.replace(/\\/g, "/");
  let re = "";
  for (let i = 0; i < normalizedPattern.length; i++) {
    const ch = normalizedPattern[i]!;
    if (ch === "*") {
      if (normalizedPattern[i + 1] === "*") {
        re += ".*";
        i++;
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  try {
    return new RegExp(`^${re}$`, "i").test(normalizedValue);
  } catch {
    return false;
  }
}

export function isProjectExcluded(project: string, config: PiMemConfig): boolean {
  return config.excludeProjects.some((pattern) => matchGlob(pattern, project) || project.includes(pattern));
}

export function isToolExcluded(toolName: string, config: PiMemConfig): boolean {
  return config.excludeTools.includes(toolName) || config.excludeTools.includes("*");
}

export type { PiMemConfig as Config };
