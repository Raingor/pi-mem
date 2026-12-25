import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  configPath,
  defaultConfig,
  isProjectExcluded,
  isToolExcluded,
  loadConfig,
  matchGlob,
  resolveAgentDir,
  resolveDataDir,
  writeConfigPatch,
} from "../src/config.ts";

function freshDir(prefix = "pi-mem-cfg-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("resolveAgentDir honors PI_CODING_AGENT_DIR and resolveDataDir honors PI_MEM_DIR", () => {
  const dir = freshDir();
  assert.equal(resolveAgentDir({ PI_CODING_AGENT_DIR: dir } as NodeJS.ProcessEnv), path.resolve(dir));
  assert.equal(resolveDataDir({ PI_CODING_AGENT_DIR: dir } as NodeJS.ProcessEnv), path.join(path.resolve(dir), "pi-mem"));
  const data = freshDir("pi-mem-data-");
  assert.equal(resolveDataDir({ PI_MEM_DIR: data } as NodeJS.ProcessEnv), path.resolve(data));
  assert.ok(resolveAgentDir({} as NodeJS.ProcessEnv).endsWith(path.join(".pi", "agent")));
});

test("defaultConfig paths and flags are coherent", () => {
  const dir = freshDir();
  const cfg = defaultConfig({ PI_MEM_DIR: dir } as NodeJS.ProcessEnv);
  assert.equal(cfg.dataDir, path.resolve(dir));
  assert.equal(cfg.dbPath, path.join(path.resolve(dir), "memory.db"));
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.summarizer, "heuristic");
  assert.ok(cfg.excludeTools.includes("mem_search"));
});

test("config file overrides defaults and env overrides config file", () => {
  const dir = freshDir();
  const env = { PI_MEM_DIR: dir } as NodeJS.ProcessEnv;
  fs.writeFileSync(
    path.join(dir, "config.json"),
    JSON.stringify({ maxContextObservations: 3, summarizer: "model", dbPath: path.join(dir, "custom.db") }),
  );
  const cfg = loadConfig(env);
  assert.equal(cfg.maxContextObservations, 3);
  assert.equal(cfg.summarizer, "model");
  assert.equal(cfg.dbPath, path.join(dir, "custom.db"));

  const envOverridden = loadConfig({
    ...env,
    PI_MEM_ENABLED: "false",
    PI_MEM_CAPTURE: "0",
    PI_MEM_INJECT: "no",
    PI_MEM_DB: path.join(dir, "env.db"),
    PI_MEM_SUMMARIZER: "off",
    PI_MEM_SEARCH_LIMIT: "7",
    PI_MEM_MAX_CONTEXT_OBSERVATIONS: "2",
    PI_MEM_LOG_LEVEL: "debug",
    PI_MEM_EXCLUDE_TOOLS: "bash, edit",
  } as NodeJS.ProcessEnv);
  assert.equal(envOverridden.enabled, false);
  assert.equal(envOverridden.capture, false);
  assert.equal(envOverridden.inject, false);
  assert.equal(envOverridden.dbPath, path.join(dir, "env.db"));
  assert.equal(envOverridden.summarizer, "off");
  assert.equal(envOverridden.searchLimit, 7);
  assert.equal(envOverridden.maxContextObservations, 2);
  assert.equal(envOverridden.logLevel, "debug");
  assert.deepEqual(envOverridden.excludeTools, ["bash", "edit"]);
});

test("invalid config file falls back to defaults", () => {
  const dir = freshDir();
  fs.writeFileSync(path.join(dir, "config.json"), "{not json");
  const cfg = loadConfig({ PI_MEM_DIR: dir } as NodeJS.ProcessEnv);
  assert.equal(cfg.summarizer, "heuristic");
  assert.equal(cfg.enabled, true);
});

test("writeConfigPatch persists and reloads", () => {
  const dir = freshDir();
  const env = { PI_MEM_DIR: dir } as NodeJS.ProcessEnv;
  const cfg = writeConfigPatch({ enabled: false, maxContextObservations: 4 }, env);
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.maxContextObservations, 4);
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8"));
  assert.equal(onDisk.enabled, false);
  assert.equal(configPath(env), path.join(dir, "config.json"));
  const reloaded = loadConfig(env);
  assert.equal(reloaded.enabled, false);
});

test("glob matching and exclusion helpers", () => {
  assert.equal(matchGlob("/work/*", "/work/abc"), true);
  assert.equal(matchGlob("/work/**", "/work/a/b"), true);
  assert.equal(matchGlob("/work/*", "/work/a/b"), false);
  assert.equal(matchGlob("/work/a?c", "/work/abc"), true);
  assert.equal(matchGlob("", "/work/abc"), false);
  const cfg = defaultConfig({ PI_MEM_DIR: freshDir() } as NodeJS.ProcessEnv);
  cfg.excludeProjects = ["/secret/*"];
  cfg.excludeTools = ["bash", "mem_search"];
  assert.equal(isProjectExcluded("/secret/proj", cfg), true);
  assert.equal(isProjectExcluded("/public/proj", cfg), false);
  assert.equal(isToolExcluded("bash", cfg), true);
  assert.equal(isToolExcluded("read", cfg), false);
});
