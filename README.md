# pi-mem

为 [Pi](https://docs.earendil.com/pi/latest/) 提供**跨会话持久记忆**的 Pi 包（Pi Package），设计参考 [thedotmack/claude-mem](https://github.com/thedotmack/claude-mem)：自动把会话活动压缩成结构化 observation，存入本地 SQLite/FTS5，下一会话自动注入项目记忆索引，并提供 claude-mem 同款三层渐进式召回工具（`mem_search` → `mem_timeline` → `mem_get_observations`）。

与 `@husniadil/pi-mem` 不同，本包**完全自包含**：不需要安装 claude-mem，也不需要外部 worker 服务或任何 API Key。零运行时依赖（仅使用 Pi 宿主提供的 `typebox` 和 Node 内置的 `node:sqlite`）。

---

## 特性

- **自动捕获**：`before_agent_start` 记录用户 prompt；`turn_end` 汇总 assistant 回复、工具调用与工具错误；`agent_settled` 更新会话摘要；`session_shutdown` 收尾。
- **双层压缩 + AI 合并摘要**：默认使用零依赖的确定性启发式摘要（类型识别、标题、叙述、事实、概念、读写文件）；可选 `summarizer: "model"` 调用当前 Pi 模型做第二遍精炼，失败自动回退到启发式结果；`consolidate: true` 还会把项目全部 observation 去重合并成一份 AI 长期记忆摘要（`digests` 表），注入提示词并显示在 Viewer 顶部。
- **本地 SQLite + FTS5**：`node:sqlite` 直接存储，WAL 模式；英文/前缀走 FTS5，中文走 LIKE 回退；无外部服务。
- **渐进式召回工具**：`mem_search`、`mem_timeline`、`mem_get_observations`、`mem_save`、`mem_context`，与 Pi 默认系统提示中的工具说明配合。
- **自动上下文注入**：按项目把最近的索引（ID、类型、标题、时间、文件）注入系统提示的 `pi-mem-context` section，遵守字符预算，内容稳定以利 prompt 缓存命中。
- **隐私保护**：存储前剥离 `<private>...</private>`（支持嵌套与未闭合标签），脱敏常见密钥、Bearer token、JWT、URL 凭据、密码赋值与私钥块；支持项目/工具排除。
- **斜杠命令 `/mem`**：`status`、`search`、`recent`、`timeline`、`show`、`remember`、`forget`、`export`、`import`、`compress`、`doctor`、`rebuild`、`projects`、`viewer`、`enable`、`disable`。
- **命令行 `pi-mem`**：不启动 Pi 也能检索、导出、导入、写记忆、启动 viewer。
- **只读本地 Viewer**：`/mem viewer` 或 `pi-mem viewer` 启动仅监听 `127.0.0.1` 的高密度工具界面（白底 + 红色点缀，HTML 全量转义）。左侧固定栏含總覽／記憶／項目／API 与各项目记忆数（同名项目以短路径区分）；`/` 总览显示真实统计、项目分布与 AI 合并状态；`/observations` 单行筛选（关键词、项目、日期、类型、来源）、时间倒序、相近记录折叠分组，点任一行在右侧抽屉看总结记忆、事实、文件与默认折叠的原始指令（本地时区）；`/projects` 紧凑项目列表（完整路径在 tooltip）；`/api` JSON 接口说明。旧的 `/?q=` 与 `/?project=` 会 303 跳转到 `/observations`。插件首次启动会自动在后台启动 Viewer 并提示 `pi-mem: Viewer 可以通过 http://127.0.0.1:37788/ 访问（只读，仅本机）`；端口被占用时复用已有 pi-mem Viewer 或提示用 `/mem viewer <port>` 换端口。
- **Pi 包规范**：`package.json` 声明 `pi-package` 关键字与 `pi.extensions` manifest，宿主包放在 `peerDependencies`。

### 与 claude-mem 的对应关系

| claude-mem 概念 | 本包实现 |
| --- | --- |
| 自动捕获 hooks / transcript 观察 | Pi 扩展事件 `before_agent_start` / `turn_end` / `agent_settled` / `session_shutdown` |
| 第二代理压缩成 observation | `heuristicSummarize`（默认）或 `modelRefine`（`summarizer: "model"`，宿主模型） |
| SQLite + FTS5 搜索 | `node:sqlite` + `observations_fts`（`unicode61`，CJK LIKE 回退） |
| MCP `mem_search` → `mem_timeline` → `mem_get_observations` | 同名 Pi 工具，另加 `mem_save`、`mem_context` |
| 会话开始上下文注入 | `before_agent_start` 注入 `systemPromptOptions.sections["pi-mem-context"]` |
| Web viewer | `src/viewer.ts` 本地只读 HTTP 页面 |
| `~/.claude-mem` | `~/.pi/agent/pi-mem/`（可用 `PI_CODING_AGENT_DIR` / `PI_MEM_DIR` 覆盖） |

---

## 安装

### 作为 Pi 包安装（推荐）

```bash
# 本地路径（开发时）
pi install ./path/to/pi-mem

# Git 源
pi install git:github.com/<you>/pi-mem

# npm（若发布）
pi install npm:pi-mem
```

安装后重启 Pi 或执行 `/reload`。也可以临时加载而不写入设置：

```bash
pi -e ./pi-mem
# 或直接加载单文件入口
pi -e ./pi-mem/src/index.ts
```

> 要求 Pi 版本支持 `systemPromptOptions.sections` 与 `node:sqlite`（Node ≥ 22.19）。本仓库在 Pi 1.11.0 / Node 24.24 上通过真实 RPC 启动验证。

### 从源码开发

```bash
npm install
npm run check        # tsc --noEmit + node --test
npm test
```

---

## 使用方式

### 自动工作流

1. **会话开始**（`session_start`）：打开/创建 `~/.pi/agent/pi-mem/memory.db`，登记会话，按当前项目生成索引，TUI 提示 `pi-mem: loaded N memories from M sessions for <project>`。
2. **每轮开始**（`before_agent_start`）：记录用户 prompt；把项目记忆索引写入系统提示 section `pi-mem-context`（仅当有内容且 `inject=true`）。
3. **每轮结束**（`turn_end`）：从 assistant 文本、工具调用与工具结果中提取活动 → 压缩成 observation → 写入 SQLite 与 FTS。
4. **运行稳定后**（`agent_settled`）：更新会话摘要；若 `summarizer: "model"`，顺序精炼本轮新 observation（失败保留启发式结果）。
5. **会话结束**（`session_shutdown`）：写入最终摘要与结束时间，关闭 viewer 与数据库。

### 给 Agent 的召回工具

| 工具 | 作用 | 主要参数 |
| --- | --- | --- |
| `mem_search` | 第一步：返回带 ID 的结果表 | `query?`, `limit?`, `type?`, `scope?: "project"\|"all"`, `project?`, `since?`（如 `7d`）, `session_id?` |
| `mem_timeline` | 第二步：以某个锚点查看前后上下文 | `anchor?`（ID / `S<session-id>` / ISO 时间 / 查询文本）, `query?`, `depth_before?`, `depth_after?`, `scope?` |
| `mem_get_observations` | 第三步：按 ID 取完整 JSON 记录 | `ids: number[]` |
| `mem_save` | 显式保存长期记忆 | `content`, `title?`, `type?`, `facts?`, `concepts?`, `files_read?`, `files_modified?` |
| `mem_context` | 查看当前注入的项目索引 | 无 |

observation 类型：`decision`、`bugfix`、`feature`、`refactor`、`discovery`、`change`、`security_alert`、`note`。

### `/mem` 斜杠命令

| 命令 | 说明 |
| --- | --- |
| `/mem` / `/mem status` | 显示配置、数据库大小与统计 |
| `/mem search <query>` | 搜索当前项目记忆 |
| `/mem recent [n]` | 列出最近 n 条 |
| `/mem timeline <id\|S<session>\|ISO 日期\|query>` | 时间线上下文 |
| `/mem show <id>` | 查看完整记录 |
| `/mem remember <content>` | 保存手工记忆 |
| `/mem forget <id>` | 删除一条记录 |
| `/mem export [path]` | 导出全部 observation 为 JSON |
| `/mem import <path>` | 导入 JSON（按 fingerprint 去重） |
| `/mem compress` | 立即处理模型摘要队列（`summarizer=model` 时） |
| `/mem digest [refresh]` | 查看 AI 合并摘要；加 `refresh` 强制重新合并全部项目记忆 |
| `/mem model` | 查看 Pi 当前模型、AI 合并模型与可用模型列表；`/mem model <provider/model>` 指定合并模型，`/mem model default` 跟随 Pi 当前默认模型，`/mem model current <provider/model>` 切换 Pi 当前模型 |
| `/mem doctor` | 数据库完整性、FTS 一致性、配置检查 |
| `/mem rebuild` | 重建全文索引 |
| `/mem projects` | 列出有记忆的项目 |
| `/mem viewer [port\|stop]` | 启动/停止只读 viewer |
| `/mem enable` / `/mem disable` | 开关 pi-mem（写入配置文件） |

### CLI

包内提供 `pi-mem` 可执行文件（`src/cli.ts`，Node ≥22.19 可直接运行 TypeScript）：

```bash
pi-mem status
pi-mem search "sqlite locking" --limit 5
pi-mem timeline 12 --before 3 --after 3
pi-mem get 12 13
pi-mem remember "Use WAL mode for SQLite" --title "Storage decision" --type decision
pi-mem recent 10
pi-mem export ./backup.json
pi-mem import ./backup.json
pi-mem forget 12
pi-mem doctor
pi-mem viewer --port 37788
```

全局参数：`--db <path>`、`--project <path>`、`--all`、`--json`、`--limit N`、`--type T`、`--since 7d`。

---

## 配置

配置文件：`~/.pi/agent/pi-mem/config.json`（数据目录可用 `PI_MEM_DIR` 或 `PI_CODING_AGENT_DIR` 覆盖）。所有字段可选，缺省值如下：

```json
{
  "enabled": true,
  "capture": true,
  "inject": true,
  "summarizer": "heuristic",
  "consolidate": true,
  "digestModel": "",
  "maxContextObservations": 8,
  "maxContextChars": 3000,
  "searchLimit": 10,
  "timelineDepth": 5,
  "excludeProjects": [],
  "excludeTools": ["mem_search", "mem_timeline", "mem_get_observations", "mem_save", "mem_context"],
  "redact": true,
  "viewerPort": 37788,
  "logLevel": "warn"
}
```

优先级：默认值 < `config.json` < 环境变量；`--db` 对 CLI 生效。

### 环境变量

| 变量 | 说明 |
| --- | --- |
| `PI_MEM_ENABLED` | 总开关（`true/false/1/0/yes/no`） |
| `PI_MEM_CAPTURE` | 是否自动捕获（关闭后仍可召回/注入） |
| `PI_MEM_INJECT` | 是否注入系统提示 |
| `PI_MEM_SUMMARIZER` | `heuristic` / `model` / `off` |
| `PI_MEM_DIR` | 数据目录（默认 `~/.pi/agent/pi-mem`） |
| `PI_MEM_DB` | SQLite 文件路径（优先级最高） |
| `PI_MEM_SEARCH_LIMIT` | 默认搜索条数（1–50） |
| `PI_MEM_MAX_CONTEXT_OBSERVATIONS` | 注入索引最多条数 |
| `PI_MEM_MAX_CONTEXT_CHARS` | 注入索引字符预算 |
| `PI_MEM_EXCLUDE_TOOLS` | 逗号分隔的排除工具名 |
| `PI_MEM_VIEWER_PORT` | Viewer 端口（默认 37788） |
| `PI_MEM_LOG_LEVEL` | `silent` / `error` / `warn` / `info` / `debug` |
| `PI_MEM_REDACT` | 是否脱敏（默认 `true`） |

### 可选：模型二次压缩

```json
{
  "summarizer": "model"
}
```

当 `summarizer` 为 `"model"` 时，`turn_end` 先生成启发式 observation 并加入队列，`agent_settled` 使用当前 Pi 模型（`ctx.modelRegistry.complete`）精炼类型、标题、叙述、事实与概念，成功后 `summary_source` 变为 `model`。任何超时（20s）、解析失败或 provider 错误都会静默回退到启发式记录，不影响会话。也可用 `/mem compress` 手动触发队列。

当 `summarizer: "model"` 且 `consolidate: true` 时，`agent_settled` 会在 observation 有变化时把该项目全部 observation 交给当前 Pi 模型分批总结、去重合并（超过 20k 字符先分片局部总结再最终合并），结果写入 `digests` 表；下次注入上下文时优先显示合并摘要，Viewer 首页顶部也会展示。可用 `/mem digest` 查看、`/mem digest refresh` 手动重建。AI 合并默认使用 Pi 当前默认模型（`ctx.model`）；设置 `digestModel` 可覆盖，Viewer 页面（`http://127.0.0.1:37788/`）的 AI 合并模型下拉框和 `/mem model` 指令都支持更换并持久化该设置（写入 `config.json`）；`/mem model current <provider/model>` 可直接切换 Pi 当前会话模型。

---

## 数据与隐私

数据库默认位于 `~/.pi/agent/pi-mem/memory.db`，主要表：

- `sessions(id, project, project_name, cwd, started_at, last_seen_at, ended_at, summary, prompt_count)`
- `prompts(id, session_id, project, prompt_number, text, created_at)`（`session_id + prompt_number` 唯一）
- `observations(id, session_id, project, project_name, prompt_number, type, title, subtitle, narrative, facts, concepts, files_read, files_modified, source, summary_source, created_at, updated_at, fingerprint)`
- `observations_fts`：FTS5 虚表，`rowid = observations.id`，索引 title/narrative/facts/concepts/files/project_name
- `meta(key, value)`：schema 版本

隐私处理在写入前完成：

1. 剥离 `<private>...</private>` 内容（支持嵌套与未闭合）→ `[private]`。
2. 脱敏私钥块、`sk-...` / `ghp_...` / `xox?-...` / `AKIA...` / Google/AIza key、JWT、`Bearer`、URL 中的 `user:pass@`、`password/secret/token/api_key=...` 赋值。
3. 截断超长文本（prompt 800 字、assistant 4000 字、工具错误 500 字）。
4. `excludeProjects` 支持 `*`/`**`/`?` 通配或路径子串；命中项目既不捕获也不注入。
5. `excludeTools` 默认排除 pi-mem 自己的工具，避免自引用噪音。
6. Viewer 只监听 `127.0.0.1`，只读 GET，所有 HTML 字段转义。

---

## 项目结构

```text
pi-mem/
├── package.json          # pi-package 关键字、pi manifest、bin、peerDependencies
├── src/
│   ├── index.ts          # Pi 扩展入口：事件钩子、5 个工具、/mem 命令
│   ├── config.ts         # 配置加载/合并、glob 匹配、排除规则
│   ├── types.ts          # observation / session / activity 类型
│   ├── db.ts             # SQLite + FTS5 存储、查询、时间线、导入导出、校验
│   ├── redact.ts         # <private> 剥离与密钥脱敏
│   ├── capture.ts        # 事件消息 → TurnActivity；会话摘要
│   ├── summarize.ts      # 启发式压缩 + 可选宿主模型精炼
│   ├── recall.ts         # 上下文索引、搜索结果、时间线、手动保存格式化
│   ├── viewer.ts         # 本地只读 HTTP viewer
│   └── cli.ts            # `pi-mem` 命令行
├── test/                 # node:test 测试（42 项）
├── README.md
├── CHANGELOG.md
└── LICENSE
```

### 验证

```bash
npm run check
# 或分别执行
npx tsc --noEmit
node --test test/*.test.ts
```

测试覆盖：脱敏、配置优先级、SQLite/FTS5/CJK/时间线/导入导出、启发式分类与模型精炼回退、上下文预算截断、viewer 转义与 API、以及用 mock Pi API 模拟完整扩展生命周期（捕获 → 下一会话注入 → 工具召回 → 命令管理）。

---

## 已知局限

- 索引注入在会话开始时生成并缓存，本会话内新产生的 observation 在下次新会话（或手动调用 `/mem recent`、`mem_context`）才会进入注入块；这与 prompt 缓存优化一致。
- 上下文注入依赖 Pi 的 `systemPromptOptions.sections`；不支持该字段的旧宿主会回退为追加完整 systemPrompt。
- 启发式压缩不调用 LLM，摘要质量不如模型压缩；重要结论可用 `mem_save` 或开启 `summarizer: "model"`。
- 只做词法/前缀检索（FTS5 + LIKE），不做向量语义检索。
- 无云同步、无多机合并（可通过 `export`/`import` 手工迁移）。
