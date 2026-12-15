# Antigravity ↔ Codex 双端增量同步机制实施计划

> **For agentic workers:** 遵循 `superpowers:subagent-driven-development` 或 `superpowers:executing-plans` 逐 Task 实施（工作区授权：直接在两仓当前工作区推进，不创建 worktree；无论选择哪种执行方式，每个 Task 均须通过 `SPEC_COMPLIANCE` + `CODE_QUALITY` 独立双审查，完成后再做整分支终审）。

**Goal:** 在 `global-claude-settings` 与 `CreatorFramework-ai` 落地基于 Git 水位线的双端增量同步机制（入库账本 `parity-sync.json`、两仓同构零依赖核心引擎与单入口 CLI、两仓体检门禁与 CI 浅克隆适配、协作文档及跨平台单测）。

**Architecture:** 两仓各自采用方案 1「单一自描述账本 + 同构独立引擎」：根目录 `parity-sync.json` 同时保存 3 条高内聚轨道路径规则与双向水位线/`deferred` 队列；`src/parity-sync.mjs` 承载全部纯数据校验、POSIX/glob 路径匹配、Git `--numstat -z` 采集、`Sync-From` 回声抑制、双端同改与单端特化分类以及原子写回逻辑；`scripts/parity-sync.mjs` 作为单入口 CLI 暴露 `parity:diff` / `parity:mark` / `parity:check`；两仓 `audit-rules.mjs` 与 `audit-repo.mjs` 复用 `auditParityLedger` 做静态与 Git 祖先校验，绝不阻断日常单端提交，也不进入 `install.mjs` 下发清单。

**Tech Stack:** Node.js 22 ESM（纯内置 `node:*`，零外部依赖）、`node:test` + `node:assert/strict`、Git CLI（`spawnSync` 无 Shell 拼接）、macOS / Windows 跨平台兼容。

**Spec:** `global-claude-settings/docs/superpowers/specs/2026-12-15-dual-client-incremental-parity-sync-design.md`

---

## Global Constraints

- 两仓保持纯 Node ESM 零外部依赖，零运行时跨仓依赖；`src/parity-sync.mjs` 与 `scripts/parity-sync.mjs` 在两仓必须逐字节完全一致。
- 严格不下发：不修改两仓 `install.mjs`、`src/install*.mjs`、`src/targets/*`、`scripts/verify-restore.mjs`、`scripts/smoke-restore.mjs` 或 `CreatorFramework-ai/src/manifest.mjs`（`MANAGED_ENTRIES` 保持 41 项、`verify-restore.mjs` 保持零 `../src/` 依赖）。
- 绝不写入 `global-claude-settings/antigravity/plugins/codex-migrated/rules/codex-core.md`（仅剩 291 B 余额）或 `codex/AGENTS.md`；协作规范仅写入两仓根 `AGENTS.md` 及 `CreatorFramework-ai/docs/SYNC.md`。
- 体检门禁绝不因存在未同步增量或 `deferred` 非空报错或告警；无 `.git` 夹具和浅克隆下的不可达 SHA 均以 `info` 降级，不打挂 `audit-rules.mjs --strict` 的 `warn === 0` 断言。
- 所有 Git 子进程必须通过 `spawnSync('git', argv, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, windowsHide: true, env: cleanGitEnv() })` 执行，禁止 Shell 拼接；所有文本文件使用 LF 行尾（符合两仓 `.gitattributes`）。
- 零敏感信息泄漏：仓内任何源码、注释、账本与文档禁止出现真实本机用户名路径或未占位盘符路径（同构源码须直接通过 `CreatorFramework-ai/scripts/audit-repo.mjs` `allowWhitelists: false` 路径扫描）。
- 代码注释遵守 `codex-core.md` 说人话规范（首句直白 ≤25/35 字、禁黑话、`void` 方法不写 `@returns`）。
- 工作区约束：直接在两仓当前工作区推进，不创建 worktree；`CreatorFramework-ai` 禁止存在 `.github/workflows/`。

---

## Review Focus

以下 5 类高风险边界已分别绑定到对应 Task 的测试用例中，审查与实施须重点核验：

1. **合并提交与重命名边界**：merge commit 在 `--numstat`、`--patch` 及省略 `(<trackId>)` 反查源提交路径时必须携带 `-m --first-parent`；重命名移入/移出受管目录在 `--no-renames` 下须拆分旧/新路径分别判定（锁定于 Task 2）。
2. **特殊路径与二进制 `--numstat -z` 解析**：文件名含中文、空格或二进制文件（`-\t-\t<path>`）时不得 `trim()` 路径或错切 `\t`，且 `%x1d\0\n` 分隔符与空提交必须准确解析（锁定于 Task 2）。
3. **多 `Sync-From` 异常拒抑与段落边界**：单段无空行提交、末尾含普通正文行的段落、同提交同时含 1 条有效 + 1 条不可解析/歧义/未知 `trackId` 的 `Sync-From`、以及双端同改携带 `Sync-From` 时均不得误吞待同步增量（锁定于 Task 2）。
4. **非对称轨道、坏水位线恢复与浅克隆差异**：全仓 `--dir a2c`/`shared` 自动跳过不适用轨道而单轨显式指定报退出码 `2`；旧水位线非 `HEAD` 祖先时 `parity:diff` 退 `1` 但 `parity:mark --force-rewind` 可恢复；浅克隆下 `parity:check` 0 error / 0 warn、`parity:diff` 对不可达水位线退 `1` 而对不可达旧 `deferred` 标注 `[shallow-unavailable]` 退 `0`（锁定于 Task 1、Task 2、Task 3、Task 5）。
5. **同构源码可移植性与工作区原子保护**：两仓同构引擎不含真实盘符/用户名路径字面量；`parity:mark` 遇冲突态 `parity-sync.json` 硬拒写、遇未追踪子目录源端改动（`git status --porcelain -z -uall`）告警或 `--require-clean` 阻断、多槽位任一预检失败零落盘（锁定于 Task 2、Task 5）。

---

## File Structure

### `global-claude-settings`
- Create: `src/parity-sync.mjs` — 账本校验、POSIX/glob 路径匹配、Git 采集、回声与分类、原子写回、审计核心库
- Create: `scripts/parity-sync.mjs` — 单入口 CLI（`diff` / `mark` / `check`）
- Create: `parity-sync.json` — 3 轨自描述账本（`hooks.antigravityToCodex` 锚定 `91ba6cd8...`，其余锚定 `d8eda4a4...`）
- Create: `test/parity-sync.test.mjs` — 核心引擎、临时 Git 仓夹具、CLI 与真实仓时间不变式单测
- Modify: `scripts/audit-rules.mjs` — `auditRepositoryRules` 与 `runAuditRulesCli` 补可选 `runGit`，接入 `auditParityLedger`
- Modify: `package.json` — 新增 `parity:diff` / `parity:mark` / `parity:check`，更新 `check`（+2 项）与 `test`（+1 项）
- Modify: `.github/workflows/restore-macos.yml:14`、`.github/workflows/restore-windows.yml:17` — `actions/checkout@v4` 补 `fetch-depth: 0`
- Modify: `test/audit-rules.test.mjs:31-37` & 末尾 — `makeRepoFixture()` 补 `parity-sync.json` 及账本损坏用例
- Modify: `test/install.test.mjs:112-216` — 更新 `expectedCheckScripts`（52→54）、`expectedTests`（29→30）与 `parity:*` 断言
- Modify: `AGENTS.md` — 新增「Antigravity ↔ Codex 双端增量同步规范」

### `CreatorFramework-ai`
- Create: `src/parity-sync.mjs` — 与 `global-claude-settings/src/parity-sync.mjs` 逐字节一致
- Create: `scripts/parity-sync.mjs` — 与 `global-claude-settings/scripts/parity-sync.mjs` 逐字节一致
- Create: `parity-sync.json` — 3 轨自描述账本（全方向锚定 `ba9f934c...`，`templates-skills` 仅启 `codexToAntigravity` 与 `sharedWatch`）
- Create: `test/parity-sync.test.mjs` — 引擎/CLI 核心测试 + 非对称轨道与真实仓时间不变式单测
- Modify: `scripts/audit-repo.mjs:293,459-479` — `codeAndDocFiles` 补 `'parity-sync.json'`，`runAudit` 传入原始 `runGit` 调用 `auditParityLedger`
- Modify: `package.json` — 新增 `parity:diff` / `parity:mark` / `parity:check`，`test` 列表追加 `test/parity-sync.test.mjs`（11→12）
- Modify: `test/audit-repo.test.mjs:17` & 末尾 — `copyRepoFixture()` 补 `'parity-sync.json'` 及账本损坏用例
- Modify: `AGENTS.md:90` & 末尾 — 新增双端增量同步规范并更新测试文件计数（11→12）
- Modify: `docs/SYNC.md` — 新增双端增量同步 CLI 速查节

---

### Task 1: 账本 Schema 校验、POSIX/Glob 路径匹配与 `auditParityLedger` 体检底座

**Files:**
- Create: `global-claude-settings/src/parity-sync.mjs`
- Create: `global-claude-settings/test/parity-sync.test.mjs`

**Interfaces:**
- Consumes: 仅 Node 内置 `node:child_process`、`node:fs`、`node:path`
- Produces（导出自 `src/parity-sync.mjs`）:
  - 常量与错误：`PARITY_SCHEMA_VERSION = 1`、`DEFAULT_TRAILER_KEY = 'Sync-From'`、`PARITY_LEDGER_FILENAME = 'parity-sync.json'`、`DIRECTION_KEYS = Object.freeze(['antigravityToCodex', 'codexToAntigravity', 'sharedWatch'])`、`ParityUsageError`（`exitCode = 2`）、`ParityRuntimeError`（`exitCode = 1`）
  - 环境与路径：`cleanGitEnv(baseEnv = process.env) -> Record<string, string>`、`defaultRunGit(args, options = {}) -> { status, stdout, stderr, error }`、`normalizeRelPath(relPath) -> string`、`validatePathPattern(pattern) -> { ok: boolean, isGlob: boolean, isDirPrefix: boolean, staticPrefix: string, reason?: string }`、`matchPathPattern(relPath, pattern) -> boolean`
  - 账本与审计：`validateLedgerSchema(ledger) -> { ok: boolean, errors: Array<{ ruleId, message, file }> }`、`readParityLedger({ repoRoot, fsImpl = fs }) -> { ledger, ledgerPath, rawText }`（复用静态 1–5 项全量校验，跳过第 6 项 Git 校验，缺失/解析失败/任一静态项失败抛出 `ParityRuntimeError`）、`auditParityLedger({ repoRoot, fsImpl = fs, runGit } = {}) -> { ok: boolean, errors: Finding[], warnings: Finding[], infos: Finding[], ledger: object | null, summary: { tracks: number, directions: number, deferredCount: number } }`，其中 `Finding = { ruleId: string, message: string, file: string }`

- [ ] **Step 1: 编写 Task 1 失败测试**

在 `global-claude-settings/test/parity-sync.test.mjs` 编写覆盖以下断言的单元测试：
```js
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  PARITY_SCHEMA_VERSION,
  ParityRuntimeError,
  auditParityLedger,
  cleanGitEnv,
  matchPathPattern,
  normalizeRelPath,
  readParityLedger,
  validateLedgerSchema,
  validatePathPattern,
} from '../src/parity-sync.mjs';
```
至少包含以下独立 `test(...)` 用例：
1. `cleanGitEnv 清理全部 GIT_* 干扰变量且保留非 Git 变量`：断言移除 `GIT_DIR`/`GIT_WORK_TREE`/`GIT_INDEX_FILE`/`GIT_COMMON_DIR`/`GIT_PREFIX` 等，保留 `PATH`。
2. `validatePathPattern 与 matchPathPattern 覆盖精确文件、目录前缀、单双星 glob、Windows 路径归一及非法语法拒绝`：
   - 合法：`codex/AGENTS.md`、`codex/hooks/`、`payload/skills/*/SKILL.md`、`**/agents/openai.yaml`、`**/*.test.mjs`；
   - 匹配：反斜杠路径 `codex\\hooks\\a.mjs` 命中 `codex/hooks/`；`codex/hooks/sub/a.test.mjs` 命中 `**/*.test.mjs`；`payload/skills/foo/SKILL.md` 命中 `payload/skills/*/SKILL.md` 但 `payload/skills/a/b/SKILL.md` 不命中；
   - 非法拒绝：`\\` 字符、绝对路径 `/etc/passwd`、`C:/foo`、`a//b`、`../a`、`./a`、`a**b`、`a?.mjs`、`a[0].mjs`、`{a,b}.mjs`。
3. `validateLedgerSchema 强制严格白名单拒绝未知键、校验方向与槽位一一对应、SHA 与 deferred 约束`：
   - 顶层/轨道/方向/deferred 中任一未知键（如 `waterMarkCommit`）返回 `ok: false`；
   - `antigravityPaths` 为空却声明 `antigravityToCodex` 返回 `ok: false`；`codexPaths` 非空却缺 `codexToAntigravity` 返回 `ok: false`；
   - 非 40 位小写 hex SHA、重复 `deferred[].sha`、空白 `note`、非空 `description` 缺失均返回 `ok: false`；
   - 个人路径防泄漏：含真实用户主目录（POSIX 与任意盘符正/反斜杠、小写 `users` 变体，以及「同字符串先含合法占位符、后含真实用户路径」的混合输入，测试中用字符串拼接构造避免字面量扫描误报）在 `description`/`note`/路径中均报错；全部为 `<name>` 与 `{{HOME}}` 占位符时放行。
4. `readParityLedger 复用静态 1–5 项全量校验且跳过第 6 项 Git 校验`：
   - 文件缺失、非法 JSON、未知键、磁盘文件/目录类型错配、槽位重叠或 `platformOnlyPaths` 越界均抛出 `ParityRuntimeError`（`exitCode === 1`）；
   - 在含无效/非祖先旧 `watermarkCommit` 的临时目录或 Git 仓库中仍正常返回 `{ ledger, ledgerPath, rawText }`（保证后续 `parity:mark --force-rewind` 不被坏水位线卡死）。
5. `auditParityLedger 6 项静态与环境分级校验`：
   - 无 `.git` 临时目录 fixture：正向路径存在且合法时返回 `ok: true, errors: [], warnings: []`，`infos` 含 `parity-git-skipped-no-repo`；
   - 排除规则（`globalIgnorePaths` / `ignorePaths`）在无任何匹配文件时**不报错**；
   - 正向非 glob 文件/目录类型错配：目录漏写 `/`（如 `codex/hooks`）或文件误加 `/`（如 `codex/AGENTS.md/`）均报 `error`；
   - 正向 glob 静态前缀不存在或匹配 0 文件报 `error`；
   - 同轨 `antigravityPaths` 与 `codexPaths` 有交集报 `error`；`platformOnlyPaths` 匹配 0 文件或越界匹配轨道外文件（非同侧严格子集）均报 `error`；
   - 临时 `git init` 真实仓库（含普通 `.git` 目录与 `git worktree add` 产生的 `.git` 普通文件）：合法祖先 SHA 返回 `ok: true, errors: [], warnings: []`；不存在 SHA 或非 `HEAD` 祖先 SHA 返回 `ok: false`；
   - 真实 `git clone --no-local --depth=1`（或 `file://` URL）浅克隆（断言 `isShallow === true`）：旧水位线对象缺失时 `auditParityLedger` 返回 `ok: true, errors: [], warnings: []`，`infos` 含 `parity-git-skipped-shallow`；对象在浅克隆本地存在但非 `HEAD` 祖先时仍返回 `ok: false`。

- [ ] **Step 2: 运行测试确认失败**

Run（在 `global-claude-settings` 根目录）:
```bash
node --test test/parity-sync.test.mjs
```
Expected: FAIL（`ERR_MODULE_NOT_FOUND: Cannot find module '../src/parity-sync.mjs'`）

- [ ] **Step 3: 在 `global-claude-settings/src/parity-sync.mjs` 实现 Task 1 全部导出接口**

关键实现约束（确保无歧义）：
- `cleanGitEnv(baseEnv)`：复制 `baseEnv` 并删除所有以 `GIT_` 开头且非 `GIT_EXEC_PATH`/`GIT_SSH`/`GIT_SSH_COMMAND`/`GIT_TERMINAL_PROMPT` 的键（尤其必删 `GIT_DIR`、`GIT_WORK_TREE`、`GIT_INDEX_FILE`、`GIT_COMMON_DIR`、`GIT_OBJECT_DIRECTORY`、`GIT_ALTERNATE_OBJECT_DIRECTORIES`、`GIT_PREFIX`、`GIT_CONFIG_PARAMETERS`）。
- `defaultRunGit(args, options = {})`：调用 `spawnSync('git', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, windowsHide: true, env: cleanGitEnv(options.env ?? process.env), cwd: options.cwd })` 并返回 `{ status: res.status ?? 1, stdout: res.stdout ?? '', stderr: res.stderr ?? '', error: res.error ?? null }`。
- `matchPathPattern(relPath, pattern)`：
  - 将 `relPath` 归一化为 POSIX 相对路径；
  - 若 `pattern.endsWith('/')`：`relPath.startsWith(pattern)`；
  - 若不含 `*`：`relPath === pattern`；
  - 含 `*` / `**`：按 `/` 拆为段数组，用记忆化 DP（`matchSegments(pathSegs, patSegs)`）处理独立段 `**`（匹配 0 或多层段）与段内单星（按 `*` 分段线性子串扫描，零回溯正则）。
- 个人路径检测函数 `containsPersonalPath(text)`：使用 `/\/(?:Users|home)\/([^/\s"'`]+)/g` 与 `/[A-Za-z]:[\\/]+Users[\\/]+([^\\/\s"'`]+)/gi`（源码中严禁出现真实盘符路径字面量）经 `matchAll` 遍历全部命中项，必须**每一处**命中的用户名段均符合 `^<[^>]+>$` 或 `^\{\{[^}]+\}\}$` 才放行，任一真实用户名段即返回 `true`。
- 仓库文件树枚举 `listRepoFiles(repoRoot, fsImpl)`：递归遍历目录，跳过 `.git`、`node_modules` 及 `.DS_Store` / `Thumbs.db` / `desktop.ini`（忽略符号链接避免环路），返回排序后的 POSIX 相对路径数组。
- 内部共享静态校验 `validateLedgerStaticOnDisk({ repoRoot, fsImpl })`（完成 Spec §7.1 第 1–5 项：存在性、JSON 语法、`validateLedgerSchema`、正向路径磁盘存在与 `isDirectory()`/`isFile()`/glob 静态前缀及 ≥1 文件匹配、同轨零交集与 `platformOnlyPaths` 同侧严格子集、个人路径防泄漏；排除规则不做磁盘存在性校验）：
  - `readParityLedger({ repoRoot, fsImpl = fs })` 调用 `validateLedgerStaticOnDisk`（**不运行第 6 项 Git 校验**），存在任一静态错误时聚合报错并抛出 `ParityRuntimeError`，通过时返回 `{ ledger, ledgerPath, rawText }`；
  - `auditParityLedger` 同样先调用 `validateLedgerStaticOnDisk`，静态失败时直接返回 `ok: false` 与全部 `errors`，静态通过后再执行第 6 项 Git 校验。
- `auditParityLedger` 第 6 项 Git 校验：
  - 通过 `fsImpl.lstatSync(path.join(repoRoot, '.git'))` 判断 `.git` 条目存在性（兼容目录和 worktree `.git` 文件）；
  - 若无 `.git` 且未传入自定义 `runGit`：记录 `{ ruleId: 'parity-git-skipped-no-repo', message: '...', file: PARITY_LEDGER_FILENAME }` 到 `infos` 并结束；
  - 否则先调用 `gitRunner(['-C', repoRoot, 'rev-parse', '--is-shallow-repository'])` 判定 `isShallow = res.status === 0 && res.stdout.trim() === 'true'`；
  - 对全部去重后的 `watermarkCommit` 与 `deferred[].sha` 先执行 `cat-file -e <sha>^{commit}`：若对象缺失且 `isShallow === true`，合并记录一条 `infos`（`parity-git-skipped-shallow`，提示 `git fetch --unshallow`）并跳过该 SHA 的祖先检查；若对象缺失且非浅克隆则记 `errors`；若对象存在则继续执行 `merge-base --is-ancestor <sha> HEAD`，失败一律记 `errors`（即使在浅克隆下本地对象存在但非祖先也照常报错）。
  - 全部通过时记 1 条 `infos`（`parity-ledger-info`，汇总轨道数、方向数与 `deferred` 总数）。

- [ ] **Step 4: 运行测试并语法检查确认通过**

Run（在 `global-claude-settings` 根目录）:
```bash
node --check src/parity-sync.mjs && node --test test/parity-sync.test.mjs
```
Expected: 全部 Task 1 用例 PASS，退出码 `0`。

- [ ] **Step 5: 提交 Task 1**

```bash
git add src/parity-sync.mjs test/parity-sync.test.mjs
git commit -m "feat(parity): 新增双端增量同步账本校验、路径匹配与审计引擎"
```

---

### Task 2: 增量采集、回声抑制、分类引擎与 `parity:mark` 原子标记核心

**Files:**
- Modify: `global-claude-settings/src/parity-sync.mjs`
- Modify: `global-claude-settings/test/parity-sync.test.mjs`

**Interfaces:**
- Consumes: Task 1 全部导出函数与错误类
- Produces（新增导出自 `src/parity-sync.mjs`）:
  - `normalizeDirectionInput(input) -> 'antigravityToCodex' | 'codexToAntigravity' | 'sharedWatch' | 'both' | 'all'`
  - `resolveTrackDirectionTargets(ledger, { tracks = ['all'], dir = 'all', singleOnly = false }) -> Array<{ track, direction }>`
  - `parseGitNumstatLog(stdout) -> Array<{ sha, parents, isMerge, authorDate, subject, body, files: Array<{ path, added, deleted, binary }> }>`
  - `parseSyncFromTrailers(body, trailerKey = DEFAULT_TRAILER_KEY) -> Array<{ raw, valid, sourceSide?, sha?, trackId?, reason? }>`
  - `collectParityDiff({ repoRoot, tracks = ['all'], dir = 'all', patch = false, includeTests = false, fsImpl = fs, runGit } = {}) -> { ok: true, repoId, headSha, isShallow, entries }`
  - `applyParityMark({ repoRoot, action, tracks, dir, to = 'HEAD', forceRewind = false, requireClean = false, defer, note, resolve, dryRun = false, fsImpl = fs, runGit } = {}) -> { ok: true, action, dryRun, changed, ledgerPath, changes, warnings }`

- [ ] **Step 1: 编写 Task 2 失败测试（覆盖 Review Focus 1–5 全部高风险场景）**

在 `global-claude-settings/test/parity-sync.test.mjs` 追加以下 `test(...)` 用例（使用临时 `git init` 真实仓库夹具）：
1. `parseGitNumstatLog 解析常规提交、多提交、空提交、中文与含空格路径、二进制文件 (-\t-\t) 及合并提交标记`：构造真实 `-z --numstat` 格式字符串与真实 `git commit`（含中文文件名、文件名含前导/中间空格、二进制字节内容），断言 `path` 未被 `trim()`、二进制条目 `added === null && deleted === null && binary === true`。
2. `parseSyncFromTrailers 严格校验末尾空行分段、拒绝单段无空行与正文混排段落、支持标准带轨与简写多行格式`：验证有效行、缺失空行单段提交返回 `[]`、末尾段落含普通正文行返回 `[]`、损坏语法行返回 `valid: false`。
3. `collectParityDiff 单端增量切片、globalIgnorePaths 默认过滤与 --include-tests 展开、platformOnlyPaths 折叠与混合提交保留标注`：
   - 仅改 `.test.mjs` 的提交默认不进入 `pending`，传 `includeTests: true` 后进入 `pending`；
   - 仅改 `platformOnlyPaths` 文件归入 `platformOnly`；同时改 `platformOnlyPaths` 与普通文件进入 `pending` 并在对应文件项标 `platformOnly: true`；
   - `patch: true` 时返回仅含源端命中文件的补丁文本。
4. `collectParityDiff 双端同改折叠、跨轨双端互不干扰、sharedWatch 隔离与非对称轨道筛选`：
   - 同轨同时改 Antigravity + Codex 归入 `bothSides`；跨轨分别改双端各自进 `pending`；
   - 仅改 `sharedWatchPaths` 只触发 `sharedWatch` 方向的 `pending`，不污染双向或 `bothSides`；
   - 非对称轨道（模拟 `templates-skills` 无 `a2c`）：`tracks: ['all'], dir: 'a2c'` 自动跳过无 `a2c` 轨道；显式 `tracks: ['templates-skills'], dir: 'a2c'` 抛出 `ParityUsageError`（`exitCode === 2`）；全仓无轨支持所选方向抛 `ParityUsageError`。
5. `collectParityDiff 合并提交 (-m --first-parent) 与重命名 (--no-renames) 切片完整性`：
   - 在临时分支改源端文件后 `--no-ff` 合并回主分支，断言 `collectParityDiff({ patch: true })` 命中合入改动且补丁非空、`isMerge === true`；
   - `git mv` 将文件移入或移出受管目录，断言新旧路径均被拆出并正确命中。
6. `collectParityDiff Sync-From 回声抑制与多 trailer 异常防误吞`：
   - 带 `Sync-From: antigravity@<sha> (hooks)` 的 Codex 提交在 `c2a` 归入 `echoSuppressed`；
   - 省略 `(<trackId>)` 时反查源提交（含源提交为 merge commit 场景，验证 `-m --first-parent`）：源提交改了同轨则抑制，源提交只改了另一轨则不抑制；
   - 同提交带 1 条有效 + 1 条无效/歧义 SHA 或未知 `trackId` 或格式损坏行 → **拒绝抑制**，保留在 `pending` 且 `warnings` 非空；
   - 同轨双端同改提交即使带合法 `Sync-From` 仍归 `bothSides` 不归 `echoSuppressed`。
7. `collectParityDiff deferred 跨水位线相对位置查询与异常仓库退出码边界`：
   - 水位线之前/等于/之后的 `deferred` 分别标为 `before-watermark`、`at-watermark`、`after-watermark` 并带真实提交标题；`pending` 中已登记的提交标 `deferred: true`；
   - 无 `.git` 目录执行 `collectParityDiff` 抛出 `ParityRuntimeError`；
   - 完整仓库下 `HEAD` 早于 `watermarkCommit`（或非祖先分叉）抛出 `ParityRuntimeError`；
   - `git clone --no-local --depth=1`（或 `file://` URL）真实浅克隆（断言 `isShallow === true`）：`watermarkCommit` 不可达抛 `ParityRuntimeError`（含 `git fetch --unshallow` 提示）；`watermarkCommit` 可达但更早 `deferred[].sha` 不可达时不抛错，该 `deferred` 条目 `shallowUnavailable: true`、`relativePosition: 'unknown (shallow)'`。
8. `applyParityMark 推进、--force-rewind 恢复坏水位线、多槽位原子预检、deferred 保留与脏区/冲突护栏`：
   - 正常推进写回 40 位小写 SHA、2 空格 JSON + LF 尾换行，且**保留既有 `deferred`**；幂等推进 `changed: false`；`dryRun: true` 零落盘；
   - 回退或非祖先旧水位线默认抛 `ParityRuntimeError`，传 `forceRewind: true` 成功恢复（验证读账本只做静态校验不被旧坏水位线卡死）；
   - 多槽位批量推进中若第 2 槽位失败，第 1 槽位亦零写入；
   - `--defer` 幂等 upsert、`--resolve` 唯一前缀匹配成功、歧义/缺失抛 `ParityRuntimeError`；
   - 冲突态 `parity-sync.json`（模拟未合并冲突索引）拒写抛 `ParityRuntimeError`；
   - 源端新子目录内未追踪文件（验证 `git status --porcelain -z -uall`）：推进到 `HEAD` 产生 `warnings`，传 `requireClean: true` 抛 `ParityRuntimeError`；仅修改未追踪 `.test.mjs` 时受 `globalIgnorePaths` 过滤不误报。

- [ ] **Step 2: 运行测试确认新用例失败**

Run（在 `global-claude-settings` 根目录）:
```bash
node --test test/parity-sync.test.mjs
```
Expected: FAIL（新增导出符号未定义）

- [ ] **Step 3: 在 `global-claude-settings/src/parity-sync.mjs` 实现 Task 2 全部导出接口**

关键算法边界（按 Spec §5 & §6 精确实现）：
- `collectParityDiff`：
  - 先检查 `.git` 条目存在性（无 `.git` 且无自定义 `runGit` 直接抛 `ParityRuntimeError`），再调用 `readParityLedger` 做静态 1–5 项校验；
  - 解析 `HEAD` 为 40 位 SHA，检测 `isShallow`；校验全部目标槽位 `watermarkCommit` 存在且为 `HEAD` 祖先（失败抛 `ParityRuntimeError`，浅克隆附加 `git fetch --unshallow` 提示）；
  - 按去重后的 `watermarkCommit` 批量执行一次 `git -C <repoRoot> -c core.quotepath=false log --format=%x1e%H%x1f%P%x1f%aI%x1f%s%x1f%B%x1d -m --first-parent --numstat --no-renames -z --reverse <wm>..HEAD`；
  - `parseGitNumstatLog` 按 `\u001e` 拆记录、第一个 `\u001d` 拆元信息与文件块、剥离前导 `\0` 与单 `\n`、按 `\0` 拆文件行、仅按前两个 `\t` 切分；
  - 按 Spec §5.2 实现严格末尾空行段落 trailer 解析与多 trailer 异常拒抑（省略 `(<trackId>)` 时缓存 `git show -m --first-parent --name-only --no-renames --format="" -z <sha>`）；
  - 按 Spec §5.3 实现 4 桶互斥分类、`sharedWatch` 处理、`--patch` 切片（`git show -m --first-parent --patch --stat --no-renames <sha> -- <files...>`）及 `deferred` 跨水位线标题与相对位置补查（浅克隆不可达降级为 `shallowUnavailable: true`）。
- `applyParityMark`：
  - 先校验动作与参数组合（`advance` / `defer` / `resolve` 合法性，非法抛 `ParityUsageError`），调用 `readParityLedger`（仅静态 1–5 项，不因旧水位线失效阻断 `--force-rewind`）；
  - 非 `dryRun` 时先查 `git -C <repoRoot> -c core.quotepath=false status --porcelain -z -- parity-sync.json` 拦截合并冲突态（`UU`/`AA`/`DD`/`AU`/`UA`/`DU`/`UD`）；
  - 推进水位线前全量计算目标槽位的新旧 SHA、祖先关系与 `git -C <repoRoot> -c core.quotepath=false status --porcelain -z -uall` 源端脏文件（按 `globalIgnorePaths` + `ignorePaths` 过滤），全部槽位校验通过后再构造新账本并通过 `validateLedgerSchema` 自检；
  - 原子写回：同目录写 `parity-sync.json.tmp.<pid>.<random>`（2 空格缩进 + LF 尾换行），`fsImpl.renameSync` 原子替换，catch 块清理临时文件。

- [ ] **Step 4: 运行测试并语法检查确认通过**

Run（在 `global-claude-settings` 根目录）:
```bash
node --check src/parity-sync.mjs && node --test test/parity-sync.test.mjs
```
Expected: 全部 Task 1 + Task 2 用例 PASS，退出码 `0`。

- [ ] **Step 5: 提交 Task 2**

```bash
git add src/parity-sync.mjs test/parity-sync.test.mjs
git commit -m "feat(parity): 实现增量切片、Sync-From 回声抑制与原子水位线标记"
```

---

### Task 3: 单入口 CLI 脚本（`global-claude-settings/scripts/parity-sync.mjs`）与端到端 CLI 测试

**Files:**
- Create: `global-claude-settings/scripts/parity-sync.mjs`
- Modify: `global-claude-settings/test/parity-sync.test.mjs`

**Interfaces:**
- Consumes: Task 1 + Task 2 自 `../src/parity-sync.mjs` 导出的全部公开 API 与错误类
- Produces（导出自 `scripts/parity-sync.mjs`）:
  - `parseParityCliArgs(argv) -> { command: 'diff' | 'mark' | 'check' | 'help', ...options }`
  - `formatParityDiffReport(result, displayOptions = {}) -> string`
  - `formatParityMarkReport(result) -> string`
  - `formatParityCheckReport(result) -> string`
  - `printParityUsage(io = console) -> void`
  - `runParityCli({ argv = process.argv.slice(2), repoRoot, fsImpl, runGit, io = console } = {}) -> 0 | 1 | 2`

- [ ] **Step 1: 编写 Task 3 失败测试**

在 `global-claude-settings/test/parity-sync.test.mjs` 追加 CLI 单元测试与子进程冒烟用例：
1. `parseParityCliArgs 覆盖全部子命令、别名、--all 展开边界与非法/互斥参数抛 ParityUsageError`：
   - `diff` 默认 `tracks: ['all']`, `dir: 'all'`, `patch: false`, `includeTests: false`；`--all` 仅设 `showBoth: true, showEcho: true, showPlatformOnly: true`（`patch` 与 `includeTests` 仍为 `false`）；`-p` 等价 `--patch`；
   - `mark` 默认 `action: 'advance'`, `to: 'HEAD'`；互斥或非法组合（`--to` + `--defer`、`--to` + `--resolve`、`--defer` + `--resolve`、`--note` 无 `--defer`、`--defer` 缺/空 `--note`、`--force-rewind` 或 `--require-clean` 配 `--defer`/`--resolve`、`--defer`/`--resolve` 配 `--track all` 或逗号多轨或 `--dir both`/`all`、短于 7 位或非 hex 的 `--resolve`、重复 flag、未知 flag、缺 `--track` 或 `--dir`）均抛 `ParityUsageError`（`exitCode === 2`）。
2. `runParityCli 完整覆盖 diff / mark / check 的文本输出、--json 输出与 0/1/2 退出码`：
   - 使用临时真实 Git 仓库夹具直接调用 `runParityCli` 与 `spawnSync(process.execPath, ['scripts/parity-sync.mjs', ...])`：
   - `diff`：有待同步提交时退出码仍为 `0`，输出包含建议 `Sync-From: <side>@<shortSha> (<trackId>)`、折叠提示（`--show-both` / `--show-echo` / `--show-platform-only` / `--all`），当 `pending === 0` 且存在折叠项时输出顺推水位线提示；`--json` 可无损 `JSON.parse`；
   - `mark`：`--dry-run` 退出 `0` 且不改盘；正常推进/`--defer`/`--resolve` 退出 `0`；非法参数退出 `2`；运行期错误（如坏 SHA、冲突态）退出 `1`；
   - `check`：健康账本退出 `0`，损坏账本退出 `1`，`--help` 退出 `0`。

- [ ] **Step 2: 运行测试确认失败**

Run（在 `global-claude-settings` 根目录）:
```bash
node --test test/parity-sync.test.mjs
```
Expected: FAIL（`ERR_MODULE_NOT_FOUND: Cannot find module '../scripts/parity-sync.mjs'`）

- [ ] **Step 3: 实现 `global-claude-settings/scripts/parity-sync.mjs`**

关键细节：
- 仅使用 `node:fs`、`node:path`、`node:url` 与 `../src/parity-sync.mjs`；
- 直接入口判断 `isDirectEntry(import.meta.url)` 兼容 Windows 大小写不敏感路径比对（参照 `scripts/audit-rules.mjs:864-871`）；
- 捕获 `ParityUsageError` → `io.error(...)` 并返回 `2`；捕获 `ParityRuntimeError` → `io.error(...)` 并返回 `1`；`--help` 返回 `0`；
- 严格避免任何真实盘符/用户名路径字面量（保证两仓同构副本通过 `CreatorFramework-ai/scripts/audit-repo.mjs`）。

- [ ] **Step 4: 运行测试并语法检查确认通过**

Run（在 `global-claude-settings` 根目录）:
```bash
node --check scripts/parity-sync.mjs && node --test test/parity-sync.test.mjs
```
Expected: 全部 Task 1–3 用例 PASS，退出码 `0`。

- [ ] **Step 5: 提交 Task 3**

```bash
git add scripts/parity-sync.mjs test/parity-sync.test.mjs
git commit -m "feat(parity): 新增双端增量同步单入口 CLI 脚本与端到端测试"
```

---

### Task 4: `global-claude-settings` 入库账本、审计门禁、CI 浅克隆修复与协作规范集成

**Files:**
- Create: `global-claude-settings/parity-sync.json`
- Modify: `global-claude-settings/scripts/audit-rules.mjs:311-325,770-792,830-862`
- Modify: `global-claude-settings/package.json:5-18`
- Modify: `global-claude-settings/.github/workflows/restore-macos.yml:14`
- Modify: `global-claude-settings/.github/workflows/restore-windows.yml:17`
- Modify: `global-claude-settings/test/audit-rules.test.mjs:31-37` & 末尾
- Modify: `global-claude-settings/test/install.test.mjs:112-216`
- Modify: `global-claude-settings/test/parity-sync.test.mjs`（追加真实仓库时间不变式用例）
- Modify: `global-claude-settings/AGENTS.md`（追加双端增量同步规范章节）

**Interfaces:**
- Consumes: Task 1–3 导出的 `auditParityLedger`、`collectParityDiff`、`runParityCli`
- Produces:
  - `scripts/audit-rules.mjs` 更新后签名：`auditRepositoryRules({ repoRoot, fsImpl, ruleFiles, sizeWarnings, runGit } = {})` 与 `runAuditRulesCli({ argv, repoRoot, fsImpl, io, ruleFiles, sizeWarnings, runGit } = {})`
  - `global-claude-settings/parity-sync.json`（严格按 Spec §4.1 精确 3 轨路径与基线 SHA）

- [ ] **Step 1: 编写失败测试（真实仓库时间不变式、`audit-rules` 账本拦截与 `install.test.mjs` 新清单断言）**

1. 在 `global-claude-settings/test/audit-rules.test.mjs` 更新 `makeRepoFixture()` 复制 `parity-sync.json`，并新增用例：`auditRepositoryRules 拦截损坏的 parity-sync.json 账本，且非空 deferred 与真实仓未同步增量均不报 warn/error`（在临时夹具写入非空 `deferred` 断言 `ok: true, error: 0, warn: 0`；篡改 `parity-sync.json` 写入未知键或非法路径断言 `report.ok === false` 且 `findings` 含 `parity-*` 错误；同时既有真实仓库 `REPO_ROOT` 用例在存在真实未同步增量时仍满足 `summary.error === 0 && summary.warn === 0`）。
2. 在 `global-claude-settings/test/install.test.mjs` 更新清单断言：`expectedTests` 追加 `'test/parity-sync.test.mjs'`（`29 -> 30`）、`expectedCheckScripts` 追加 `'src/parity-sync.mjs'` 与 `'scripts/parity-sync.mjs'`（`52 -> 54`），并断言 `pkg.scripts['parity:diff']`、`pkg.scripts['parity:mark']`、`pkg.scripts['parity:check']`。
3. 在 `global-claude-settings/test/parity-sync.test.mjs` 追加真实仓库时间不变式用例：`真实 global-claude-settings 仓库通过 auditParityLedger 且 collectParityDiff 覆盖全部 3 轨 6 个方向槽`（断言 `auditParityLedger({ repoRoot: REPO_ROOT })` 返回 `ok: true, errors: [], warnings: []`，`collectParityDiff({ repoRoot: REPO_ROOT })` 返回 `ok: true` 且 `entries` 精确包含 `rules-agents`、`hooks`、`config-mcp` 共 6 个方向槽；**不写死特定提交 SHA 或 `pending.length === 0`**，避免后续单端修改或推进水位线打挂 CI）。

- [ ] **Step 2: 运行测试确认新用例失败**

Run（在 `global-claude-settings` 根目录）:
```bash
node --test test/audit-rules.test.mjs test/install.test.mjs test/parity-sync.test.mjs
```
Expected: FAIL（`parity-sync.json` 尚未创建、`package.json` 与 `audit-rules.mjs` 尚未接入）。

- [ ] **Step 3: 落地 `parity-sync.json`、接入 `audit-rules.mjs`、更新 `package.json`、双平台 CI 与 `AGENTS.md`**

1. 创建 `global-claude-settings/parity-sync.json`（严格按 Spec §4.1，`hooks.antigravityToCodex.watermarkCommit = "91ba6cd863d916156ad636520d339d9e99531647"`，其余 5 个方向均为 `"d8eda4a4c26a0ef25d897bf1dc18d28eb85468ba"`，2 空格 + LF）。
2. 修改 `global-claude-settings/scripts/audit-rules.mjs`：
   - 导入 `auditParityLedger` from `../src/parity-sync.mjs`；
   - `auditRepositoryRules` 与 `runAuditRulesCli` 增加可选 `runGit` 参数并下传；
   - 在 `auditRepositoryRules` 末尾调用 `auditParityLedger({ repoRoot, fsImpl, runGit })`，将 `errors`/`warnings`/`infos` 映射调用 `addFinding('error'|'warn'|'info', item.ruleId, item.message, item.file)`。
3. 修改 `global-claude-settings/package.json`：增加 `parity:diff` / `parity:mark` / `parity:check`，`check` 增加 `node --check src/parity-sync.mjs && node --check scripts/parity-sync.mjs`，`test` 增加 `test/parity-sync.test.mjs`。
4. 修改 `.github/workflows/restore-macos.yml:14` 与 `.github/workflows/restore-windows.yml:17`：为 `actions/checkout@v4` 增加：
   ```yaml
   with:
     fetch-depth: 0
   ```
5. 修改 `global-claude-settings/AGENTS.md`：新增「Antigravity ↔ Codex 双端增量同步规范」一节，写明 Spec §8 全部 4 条纪律（按 `shuorenhua` minimal 保持直白紧凑）；**绝不修改 `codex-core.md` 或 `codex/AGENTS.md`**。

- [ ] **Step 4: 运行全量验证与不下发恢复验收**

Run（在 `global-claude-settings` 根目录）:
```bash
npm run check
node scripts/audit-rules.mjs --strict
npm run parity:check
npm run parity:diff
npm run parity:diff -- --track hooks --dir a2c --include-tests
npm run parity:diff -- --track hooks --dir a2c --patch
```
以及临时目录恢复不下发验证（macOS / POSIX；Windows 端由推送后的 `restore-windows` CI 覆盖）：
```bash
TMP_HOME=$(mktemp -d)
HOME="$TMP_HOME" node install.mjs
VERIFY_TARGET=all VERIFY_HOME="$TMP_HOME" CODEX_HOME="$TMP_HOME/.codex" node scripts/verify-restore.mjs
test -z "$(find "$TMP_HOME" -name '*parity-sync*')"
rm -rf "$TMP_HOME"
```
Expected:
- `npm run check` 全部 30 个测试与 54 项语法检查全绿；
- `audit-rules.mjs --strict` 返回 `0`（`error=0, warn=0`），`codex-core.md` 仍为 `21,709 B`（零增长）；
- `parity:diff` 仅在 `hooks.antigravityToCodex` 检出 `d8eda4a`（仅 `stop-guard.mjs` 并打印 `Sync-From: antigravity@d8eda4a (hooks)`），`--include-tests` 同时列出 2 文件；
- 恢复验收通过且 `parity-sync.json` 未下发。

- [ ] **Step 5: 提交 Task 4**

```bash
git add parity-sync.json scripts/audit-rules.mjs package.json .github/workflows/restore-macos.yml .github/workflows/restore-windows.yml test/audit-rules.test.mjs test/install.test.mjs test/parity-sync.test.mjs AGENTS.md docs/superpowers/specs/2026-12-15-dual-client-incremental-parity-sync-design.md docs/superpowers/plans/2026-12-15-dual-client-incremental-parity-sync.md
git commit -m "feat(parity): 接入全局仓双端增量同步账本、审计门禁与 CI 全历史校验"
```

---

### Task 5: `CreatorFramework-ai` 同构引擎接入、账本与门禁集成及跨仓同构验收

**Files:**
- Create: `CreatorFramework-ai/src/parity-sync.mjs`（与 `global-claude-settings/src/parity-sync.mjs` 逐字节相同）
- Create: `CreatorFramework-ai/scripts/parity-sync.mjs`（与 `global-claude-settings/scripts/parity-sync.mjs` 逐字节相同）
- Create: `CreatorFramework-ai/parity-sync.json`
- Create: `CreatorFramework-ai/test/parity-sync.test.mjs`
- Modify: `CreatorFramework-ai/scripts/audit-repo.mjs:293,459-479`
- Modify: `CreatorFramework-ai/package.json:5-17`
- Modify: `CreatorFramework-ai/test/audit-repo.test.mjs:17` & 末尾
- Modify: `CreatorFramework-ai/AGENTS.md:90` & 末尾
- Modify: `CreatorFramework-ai/docs/SYNC.md`（追加双端增量同步速查节）

**Interfaces:**
- Consumes: Task 1–3 定型的 `src/parity-sync.mjs` 与 `scripts/parity-sync.mjs`（原样同构副本）
- Produces:
  - `CreatorFramework-ai/parity-sync.json`（严格按 Spec §4.2 精确 3 轨路径与基线 SHA `ba9f934c566fa60265d0f7f55d1cdbda3ba91312`）
  - `CreatorFramework-ai/scripts/audit-repo.mjs` 集成 `auditParityLedger({ repoRoot, fsImpl, runGit })`（直接传入原始可选 `runGit`，保持与 `makeHealthyRunGit` 及 `cleanGitEnv()` 双重兼容）

- [ ] **Step 1: 编写失败测试（`CreatorFramework-ai` 账本损坏拦截、非对称轨道与真实基线验收）**

1. 在 `CreatorFramework-ai/test/audit-repo.test.mjs` 更新 `copyRepoFixture()` 的根文件白名单补入 `'parity-sync.json'`，并新增用例：`runAudit 拦截损坏的 parity-sync.json 账本与个人路径泄漏，且保持 41 项清单与 verify-restore 零依赖`。
2. 创建 `CreatorFramework-ai/test/parity-sync.test.mjs`，覆盖：
   - 核心算法回归（路径匹配、回声抑制、双端同改、原子写回、浅克隆降级、临时 Git 仓库夹具）；
   - `CreatorFramework-ai` 非对称轨道专项测试：`parity:diff --dir a2c` 自动覆盖 `rules`+`hooks` 并跳过 `templates-skills`；`parity:diff --track templates-skills --dir a2c` 返回退出码 `2`；`templates-skills` 中仅改 `agents/openai.yaml` 归 `platformOnly`、仅改 `SKILL.md` / `mcp.template.json` 归 `sharedWatch`、改 `payload/skills/*/scripts/**` 或 `CLAUDE.local.md` 静默；
   - 真实 `CreatorFramework-ai` 仓库时间不变式验收：`auditParityLedger({ repoRoot: REPO_ROOT })` 返回 `ok: true, errors: [], warnings: []`，且 `collectParityDiff({ repoRoot: REPO_ROOT })` 返回 `ok: true` 并精确覆盖全部 3 轨 7 个方向槽（`rules` 3 向、`hooks` 2 向、`templates-skills` 2 向）；**不将 `pending.length === 0` 写死进永久单测**（上线时 0 pending 核验在 Step 4 CLI 冒烟执行）。

- [ ] **Step 2: 运行测试确认失败**

Run（在 `CreatorFramework-ai` 根目录）:
```bash
node --test test/audit-repo.test.mjs test/parity-sync.test.mjs
```
Expected: FAIL（同构引擎、`parity-sync.json` 与 `audit-repo.mjs` 尚未接入）。

- [ ] **Step 3: 落地同构引擎、`parity-sync.json`、接入 `audit-repo.mjs`、更新 `package.json` 与文档**

1. 在 `CreatorFramework-ai` 写入与 `global-claude-settings` 逐字节一致的 `src/parity-sync.mjs` 与 `scripts/parity-sync.mjs`。
2. 创建 `CreatorFramework-ai/parity-sync.json`（严格按 Spec §4.2，3 轨 7 个方向槽全部锚定 `"ba9f934c566fa60265d0f7f55d1cdbda3ba91312"`，2 空格 + LF）。
3. 修改 `CreatorFramework-ai/scripts/audit-repo.mjs`：
   - 导入 `auditParityLedger` from `../src/parity-sync.mjs`；
   - `codeAndDocFiles`（L293）追加 `'parity-sync.json'`；
   - 在 `runAudit`（L472 后）调用 `auditParityLedger({ repoRoot, fsImpl, runGit })`（注意传入原始可选 `runGit`，不传 `gitRunner`），将每条 `Finding` 格式化为字符串 `` `${item.file ? `${item.file}: ` : ''}[${item.ruleId}] ${item.message}` `` 后，分别推入 `errors` / `warnings` 字符串数组（`infos` 不报错不告警）。
4. 修改 `CreatorFramework-ai/package.json`：增加 `parity:diff` / `parity:mark` / `parity:check`，`test` 显式列表追加 `test/parity-sync.test.mjs`（11 → 12 项）。
5. 修改 `CreatorFramework-ai/AGENTS.md`：第 90 行测试文件数由 `11` 更新为 `12`，并新增「6. Antigravity ↔ Codex 双端增量同步规范」（Spec §8 全部 4 条纪律，无真实用户名路径）；同步在 `CreatorFramework-ai/docs/SYNC.md` 增加双端增量同步 CLI 速查节。

- [ ] **Step 4: 运行全量验证与两仓同构逐字节比对**

Run（在 `CreatorFramework-ai` 根目录）:
```bash
npm run check
npm run parity:check
npm run parity:diff
npm run parity:diff -- --dir a2c
```
并执行两仓引擎逐字节同构比对（`diff -u` 返回退出码 `0` 且无任何输出）：
```bash
diff -u ../global-claude-settings/src/parity-sync.mjs src/parity-sync.mjs
diff -u ../global-claude-settings/scripts/parity-sync.mjs scripts/parity-sync.mjs
```
Expected:
- `CreatorFramework-ai` 的 `npm run check`（`audit-repo.mjs` + 12 个测试 + `smoke-restore.mjs`）全绿，确认同构源码通过 `allowWhitelists: false` 路径扫描、`MANAGED_ENTRIES === 41` 且 `verify-restore.mjs` 零 `../src/` 依赖；
- `parity:diff` 全部 7 个方向槽均 `0 pending`，`--dir a2c` 自动覆盖 `rules` 与 `hooks`；
- 两仓 `src/parity-sync.mjs` 与 `scripts/parity-sync.mjs` 逐字节完全一致。

- [ ] **Step 5: 提交 Task 5**

```bash
git add parity-sync.json src/parity-sync.mjs scripts/parity-sync.mjs scripts/audit-repo.mjs package.json test/parity-sync.test.mjs test/audit-repo.test.mjs AGENTS.md docs/SYNC.md
git commit -m "feat(parity): 接入双端增量同步同构引擎、账本与静态审计门禁"
```
