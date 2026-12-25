#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { projectFromCwd, titleFromContent } from "./capture.ts";
import { configPath, loadConfig } from "./config.ts";
import { MemoryStore } from "./db.ts";
import {
  formatObservationDetail,
  formatObservationList,
  formatObservationsJson,
  runSearch,
  runTimeline,
  saveManualObservation,
} from "./recall.ts";
import { parseSince } from "./recall.ts";
import { startViewer } from "./viewer.ts";

interface Parsed {
  cmd: string;
  pos: string[];
  flags: Record<string, string | boolean>;
}

const VALUE_FLAGS = new Set([
  "db",
  "project",
  "limit",
  "type",
  "since",
  "before",
  "after",
  "query",
  "title",
  "content",
  "port",
  "session",
]);
const BOOL_FLAGS = new Set(["json", "all", "help", "version"]);

function parseArgs(argv: string[]): Parsed {
  const pos: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-h") {
      flags.help = true;
    } else if (arg === "-j") {
      flags.json = true;
    } else if (arg === "-a") {
      flags.all = true;
    } else if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const key = (eq >= 0 ? arg.slice(2, eq) : arg.slice(2)).toLowerCase();
      if (VALUE_FLAGS.has(key)) {
        let value = eq >= 0 ? arg.slice(eq + 1) : argv[++i];
        if (value === undefined) value = "";
        flags[key] = value;
      } else if (BOOL_FLAGS.has(key)) {
        flags[key] = true;
      } else {
        flags[key] = eq >= 0 ? arg.slice(eq + 1) : true;
      }
    } else {
      pos.push(arg);
    }
  }
  return { cmd: (pos.shift() ?? "help").toLowerCase(), pos, flags };
}

const HELP = `pi-mem — persistent cross-session memory for Pi (inspired by claude-mem)

Usage: pi-mem <command> [options]

Commands:
  status                          Show configuration and stored memory counts
  search <query>                  Search observations (progressive disclosure step 1)
  recent [n]                      List recent observations for the project
  timeline <anchor>               Show observations around ID, S<session>, ISO date, or --query
  show <id>                       Show one observation in full
  get <id...>                     Fetch raw JSON records by ID
  remember <content>              Save a manual memory (--title, --type)
  forget <id...>                  Delete observations
  export <file>                   Export all observations to JSON
  import <file>                   Import a pi-mem JSON export
  doctor                          Check database integrity and configuration
  rebuild                         Rebuild the full-text search index
  projects                        List projects with stored observations
  viewer [--port N]               Start the read-only loopback memory viewer

Global options:
  --db <path>        Override the SQLite database path (or set PI_MEM_DB)
  --project <path>   Project path (defaults to the current directory)
  --all              Search/timeline across all projects
  --json             Print machine-readable JSON where supported
  -h, --help         Show this help
  --version          Show version
`;

function out(text: string): void {
  process.stdout.write(text.endsWith("\n") ? text : text + "\n");
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

async function main(): Promise<number> {
  const parsed = parseArgs(process.argv.slice(2));
  const { cmd, pos, flags } = parsed;
  if (flags.version) {
    out("pi-mem 0.1.0");
    return 0;
  }
  if (flags.help && cmd !== "viewer") {
    out(HELP);
    return 0;
  }

  const overrides: { dbPath?: string } = {};
  if (typeof flags.db === "string" && flags.db) {
    overrides.dbPath = path.resolve(flags.db);
  }
  const config = loadConfig(process.env, overrides as never);
  const projectPath =
    typeof flags.project === "string" && flags.project
      ? path.resolve(flags.project)
      : projectFromCwd(process.cwd()).project;
  const projectName = path.basename(projectPath) || projectPath;
  const scopeAll = Boolean(flags.all);

  if (cmd === "help") {
    out(HELP);
    return 0;
  }
  if (cmd === "version") {
    out("pi-mem 0.1.0");
    return 0;
  }

  const store = new MemoryStore(config.dbPath);
  try {
    switch (cmd) {
      case "status": {
        const stats = store.stats();
        const projectStats = store.stats(projectPath);
        let size = "";
        try {
          if (config.dbPath !== ":memory:" && fs.existsSync(config.dbPath)) {
            size = ` (${formatBytes(fs.statSync(config.dbPath).size)})`;
          }
        } catch {
          // ignore
        }
        if (flags.json) {
          out(JSON.stringify({ dbPath: config.dbPath, enabled: config.enabled, config: configPath(), stats, project: projectPath, projectStats }, null, 2));
        } else {
          out(
            [
              "pi-mem status",
              `db: ${config.dbPath}${size}`,
              `enabled: ${config.enabled ? "yes" : "no"} · capture: ${config.capture ? "yes" : "no"} · inject: ${config.inject ? "yes" : "no"} · summarizer: ${config.summarizer}`,
              `stored: ${stats.observations} observations · ${stats.sessions} sessions · ${stats.prompts} prompts · ${stats.projects} projects`,
              `project: ${projectPath} — ${projectStats.observations} observations, ${projectStats.sessions} sessions`,
              `config: ${configPath()}`,
            ].join("\n"),
          );
        }
        return 0;
      }
      case "search": {
        const query = pos.join(" ") || (typeof flags.query === "string" ? flags.query : "");
        if (!query) {
          out("Usage: pi-mem search <query> [--limit N] [--type T] [--since 7d] [--all] [--json]");
          return 2;
        }
        const limit = Number.parseInt(String(flags.limit ?? config.searchLimit), 10) || config.searchLimit;
        const sinceRaw = typeof flags.since === "string" ? flags.since : undefined;
        if (sinceRaw && parseSince(sinceRaw) === undefined) {
          out(`pi-mem: invalid --since value "${sinceRaw}"`);
          return 2;
        }
        if (flags.json) {
          const observations = store.searchObservations({
            query,
            limit,
            type: typeof flags.type === "string" ? flags.type : undefined,
            project: scopeAll ? (typeof flags.project === "string" ? projectPath : undefined) : projectPath,
            sessionId: typeof flags.session === "string" ? flags.session : undefined,
            sinceMs: sinceRaw ? parseSince(sinceRaw) : undefined,
          });
          out(JSON.stringify(observations, null, 2));
          return 0;
        }
        const res = runSearch(
          store,
          {
            query,
            limit,
            type: typeof flags.type === "string" ? flags.type : undefined,
            scope: scopeAll ? "all" : "project",
            since: sinceRaw,
            sessionId: typeof flags.session === "string" ? flags.session : undefined,
          },
          projectPath,
          config,
        );
        out(res.text);
        return 0;
      }
      case "recent": {
        const n = Math.max(1, Math.min(Number.parseInt(pos[0] ?? "10", 10) || 10, 100));
        const obs = store.recentObservations({ project: scopeAll ? undefined : projectPath, limit: n });
        if (flags.json) out(JSON.stringify(obs, null, 2));
        else out(formatObservationList(obs, `Recent pi-mem observations${scopeAll ? " (all projects)" : ` for ${projectPath}`}:`));
        return 0;
      }
      case "timeline": {
        const anchor = pos.length ? pos.join(" ") : typeof flags.query === "string" ? undefined : undefined;
        const query = typeof flags.query === "string" ? flags.query : anchor && !/^\d+$|^S/i.test(anchor) && !/^\d{4}-\d{2}-\d{2}/.test(anchor) ? anchor : undefined;
        const anchorValue = query ? undefined : anchor;
        if (!anchorValue && !query) {
          out("Usage: pi-mem timeline <id|S<session>|ISO date> | --query <text> [--before N] [--after N]");
          return 2;
        }
        const res = runTimeline(
          store,
          {
            anchor: anchorValue,
            query,
            depthBefore: flags.before ? Number(flags.before) : undefined,
            depthAfter: flags.after ? Number(flags.after) : undefined,
            scope: scopeAll ? "all" : "project",
          },
          projectPath,
          config,
        );
        if (flags.json) out(JSON.stringify(res.details, null, 2));
        else out(res.text);
        return res.details.anchorId ? 0 : 1;
      }
      case "show": {
        const id = Number.parseInt(pos[0] ?? "", 10);
        if (!Number.isFinite(id)) {
          out("Usage: pi-mem show <id>");
          return 2;
        }
        const obs = store.getObservation(id);
        if (!obs) {
          out(`pi-mem: observation #${id} not found.`);
          return 1;
        }
        out(flags.json ? formatObservationsJson([obs]) : formatObservationDetail(obs));
        return 0;
      }
      case "get": {
        const ids = pos
          .flatMap((p) => p.split(","))
          .map((p) => Number.parseInt(p, 10))
          .filter((n) => Number.isFinite(n));
        if (ids.length === 0) {
          out("Usage: pi-mem get <id...>");
          return 2;
        }
        const found = store.getObservationsByIds([...new Set(ids)].slice(0, 50));
        out(formatObservationsJson(found));
        return found.length > 0 ? 0 : 1;
      }
      case "remember": {
        const content = (typeof flags.content === "string" ? flags.content : pos.join(" ")).trim();
        if (!content) {
          out("Usage: pi-mem remember <content> [--title T] [--type T]");
          return 2;
        }
        const { observation } = saveManualObservation(store, {
          title: typeof flags.title === "string" ? flags.title : titleFromContent(content),
          content,
          type: typeof flags.type === "string" ? flags.type : "note",
          project: projectPath,
          projectName,
          redact: config.redact,
        });
        if (flags.json) out(JSON.stringify(observation, null, 2));
        else out(`Saved pi-mem observation #${observation.id} [${observation.type}] "${observation.title}" for ${projectPath}`);
        return 0;
      }
      case "forget": {
        const ids = pos.map((p) => Number.parseInt(p, 10)).filter((n) => Number.isFinite(n));
        if (ids.length === 0) {
          out("Usage: pi-mem forget <id...>");
          return 2;
        }
        let deleted = 0;
        for (const id of ids) {
          if (store.deleteObservation(id)) deleted++;
        }
        out(`Deleted ${deleted} of ${ids.length} observation(s).`);
        return deleted === ids.length ? 0 : 1;
      }
      case "export": {
        const file = pos[0] ? path.resolve(pos[0]) : path.join(config.dataDir, "exports", `pi-mem-${Date.now()}.json`);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const payload = store.exportData(scopeAll ? {} : { project: projectPath });
        fs.writeFileSync(file, JSON.stringify(payload, null, 2) + "\n", "utf8");
        out(`Exported ${payload.observations.length} observation(s) to ${file}`);
        return 0;
      }
      case "import": {
        const file = pos[0];
        if (!file) {
          out("Usage: pi-mem import <file>");
          return 2;
        }
        const payload = JSON.parse(fs.readFileSync(path.resolve(file), "utf8"));
        const res = store.importData(payload);
        out(`Imported ${res.observations} observation(s) (${res.skipped} skipped, ${res.sessions} sessions).`);
        return 0;
      }
      case "doctor": {
        const check = store.check();
        const stats = store.stats();
        let size = "n/a";
        try {
          if (config.dbPath !== ":memory:" && fs.existsSync(config.dbPath)) {
            size = formatBytes(fs.statSync(config.dbPath).size);
          }
        } catch {
          // ignore
        }
        const lines = [
          "pi-mem doctor",
          `database: ${config.dbPath} (${size})`,
          `integrity: ${check.ok ? "ok" : "issues: " + check.issues.join("; ")}`,
          `observations: ${stats.observations} · sessions: ${stats.sessions} · prompts: ${stats.prompts} · projects: ${stats.projects}`,
          `config: ${configPath()} (exists: ${fs.existsSync(configPath()) ? "yes" : "no (defaults)"})`,
          `node: ${process.version} · node:sqlite: available`,
          `summarizer: ${config.summarizer} · redact: ${config.redact ? "on" : "off"}`,
        ];
        out(flags.json ? JSON.stringify({ ok: check.ok, issues: check.issues, dbPath: config.dbPath, stats }, null, 2) : lines.join("\n"));
        return check.ok ? 0 : 1;
      }
      case "rebuild": {
        const n = store.rebuildFts();
        out(`Rebuilt pi-mem full-text index for ${n} observation(s).`);
        return 0;
      }
      case "projects": {
        const projects = store.listProjects();
        if (flags.json) out(JSON.stringify(projects, null, 2));
        else if (projects.length === 0) out("No projects with observations yet.");
        else {
          out(
            projects
              .map(
                (p) =>
                  `${p.project_name || p.project} — ${p.observations} obs · last ${new Date(p.last_at).toISOString().slice(0, 16).replace("T", " ")}Z\n  ${p.project}`,
              )
              .join("\n"),
          );
        }
        return 0;
      }
      case "viewer": {
        const portArg = Number.parseInt(String(flags.port ?? "0"), 10);
        const port = Number.isFinite(portArg) && portArg > 0 ? portArg : config.viewerPort;
        const handle = await startViewer(store, { port });
        out(`pi-mem viewer (read-only, loopback): ${handle.url}`);
        out("Press Ctrl+C to stop.");
        await new Promise<void>((resolve) => {
          const stop = () => {
            handle.close().finally(resolve);
          };
          process.once("SIGINT", stop);
          process.once("SIGTERM", stop);
        });
        return 0;
      }
      default:
        out(`Unknown command "${cmd}".\n\n${HELP}`);
        return 2;
    }
  } finally {
    store.close();
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    process.stderr.write(`pi-mem: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
