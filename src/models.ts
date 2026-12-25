import fs from "node:fs";
import path from "node:path";

export interface ModelChoice {
  value: string;
  provider: string;
  id: string;
  label?: string;
}

export interface ModelCache {
  models: ModelChoice[];
  current?: string;
  updated_at?: number;
}

interface ModelLike {
  provider?: unknown;
  id?: unknown;
  model?: unknown;
  name?: unknown;
}

/** Canonical "provider/model-id" spec for a Pi model object, or null when not a model. */
export function modelSpec(model: unknown): string | null {
  if (!model) return null;
  if (typeof model === "string") return model.trim() || null;
  if (typeof model !== "object") return null;
  const m = model as ModelLike;
  const provider = typeof m.provider === "string" ? m.provider.trim() : "";
  const id =
    typeof m.id === "string" && m.id.trim()
      ? m.id.trim()
      : typeof m.model === "string" && m.model.trim()
        ? m.model.trim()
        : "";
  if (provider && id) return `${provider}/${id}`;
  if (id) return id;
  if (typeof m.name === "string" && m.name.trim()) return m.name.trim();
  return null;
}

/** Extract usable model list from a Pi model registry facade. */
export function modelChoices(registry: unknown): ModelChoice[] {
  if (!registry || typeof registry !== "object") return [];
  const reg = registry as { getAvailable?: () => unknown[]; getAll?: () => unknown[] };
  let list: unknown[] = [];
  try {
    if (typeof reg.getAvailable === "function") list = reg.getAvailable() ?? [];
    else if (typeof reg.getAll === "function") list = reg.getAll() ?? [];
  } catch {
    list = [];
  }
  const seen = new Set<string>();
  const choices: ModelChoice[] = [];
  for (const item of list) {
    const spec = modelSpec(item);
    if (!spec || seen.has(spec)) continue;
    seen.add(spec);
    const obj = (item ?? {}) as ModelLike;
    const provider = typeof obj.provider === "string" ? obj.provider : "";
    const id =
      typeof obj.id === "string" ? obj.id : typeof obj.model === "string" ? obj.model : "";
    const displayName =
      typeof obj.name === "string" && obj.name.trim() && obj.name.trim() !== id ? obj.name.trim() : "";
    choices.push({
      value: spec,
      provider,
      id,
      label: displayName ? `${spec} · ${displayName}` : spec,
    });
  }
  choices.sort((a, b) => a.value.localeCompare(b.value));
  return choices;
}

/** Resolve a model spec ("provider/id" or bare id) from the registry. */
export function resolveModelSpec(registry: unknown, spec: string): unknown | null {
  const wanted = spec.trim();
  if (!wanted || !registry || typeof registry !== "object") return null;
  const reg = registry as {
    getAvailable?: () => unknown[];
    getAll?: () => unknown[];
    find?: (provider: string, id: string) => unknown;
  };
  let list: unknown[] = [];
  try {
    if (typeof reg.getAvailable === "function") list = reg.getAvailable() ?? [];
    else if (typeof reg.getAll === "function") list = reg.getAll() ?? [];
  } catch {
    list = [];
  }
  for (const item of list) {
    if (modelSpec(item) === wanted) return item;
  }
  for (const item of list) {
    const obj = item as ModelLike;
    if (typeof obj.id === "string" && obj.id === wanted) return item;
  }
  if (typeof reg.find === "function") {
    const slash = wanted.indexOf("/");
    if (slash > 0) {
      try {
        const found = reg.find(wanted.slice(0, slash), wanted.slice(slash + 1));
        if (found) return found;
      } catch {
        // ignore lookup errors
      }
    }
  }
  return null;
}

/**
 * Decide which model a digest merge uses.
 * - Empty override: Pi's current default/session model (ctx.model).
 * - Non-empty override: the explicitly selected model from the registry.
 */
export function resolveDigestModel(
  registry: unknown,
  currentModel: unknown,
  override?: string,
): { model: unknown | null; error?: string } {
  const wanted = (override ?? "").trim();
  if (!wanted) {
    if (!currentModel) return { model: null, error: "Pi current default model is unavailable" };
    return { model: currentModel };
  }
  const resolved = resolveModelSpec(registry, wanted);
  if (!resolved) {
    return { model: null, error: `selected digest model not available: ${wanted}` };
  }
  return { model: resolved };
}

export function modelCachePath(dataDir: string): string {
  return path.join(dataDir, "models.json");
}

export function readModelCache(dataDir: string): ModelCache {
  try {
    const file = modelCachePath(dataDir);
    if (!fs.existsSync(file)) return { models: [] };
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<ModelCache>;
    const models = Array.isArray(raw.models)
      ? raw.models
          .filter((m): m is ModelChoice => Boolean(m && typeof m.value === "string" && m.value.trim()))
          .map((m) => ({ value: String(m.value), provider: String(m.provider ?? ""), id: String(m.id ?? ""), label: m.label ? String(m.label) : undefined }))
      : [];
    return {
      models,
      current: typeof raw.current === "string" && raw.current.trim() ? raw.current.trim() : undefined,
      updated_at: typeof raw.updated_at === "number" ? raw.updated_at : undefined,
    };
  } catch {
    return { models: [] };
  }
}

/** Persist the available model catalogue so the standalone viewer can show a model picker. */
export function writeModelCache(dataDir: string, models: ModelChoice[], current?: string): void {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const payload: ModelCache = {
      models,
      current: current || undefined,
      updated_at: Date.now(),
    };
    fs.writeFileSync(modelCachePath(dataDir), JSON.stringify(payload, null, 2) + "\n", "utf8");
  } catch {
    // Cache is best-effort; never break Pi over it.
  }
}
