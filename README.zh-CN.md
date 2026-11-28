<div align="center">

# Boring Harness (`boring-is-all-you-need`)

**枯燥、确定性的 AI Coding Agent 工程底座 — 跨宿主、零依赖、带受控自进化（Governed RSI）。**<br/>
一套核心同时服务 **Claude Code**、**Codex**、**Antigravity** 与 **Pi Agent** — 将 `<= 75` 行极简全局规则、确定性安全/质量守卫、本地优先记忆与评测门禁驱动的自进化闭环合二为一。

[English](./README.md) | **简体中文**

![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)
![Node.js: >=20 (Zero Dependencies)](https://img.shields.io/badge/Node.js-%3E%3D20%20(%E9%9B%B6%E4%BE%9D%E8%B5%96)-339933.svg)
![Hosts](https://img.shields.io/badge/Hosts-Claude%20Code%20%7C%20Codex%20%7C%20Antigravity%20%7C%20Pi-6f42c1.svg)
![Platforms](https://img.shields.io/badge/Platforms-macOS%20%7C%20Linux%20%7C%20Windows-0078D6.svg)

</div>

---

## 为什么需要 Boring Harness？

AI Coding Agent 在真实工程里翻车，绝大多数时候不是模型智力不够，而是**缺少确定性的工程护栏与状态连续性**：

| 高频痛点 | 传统“写长 Prompt”方案 | Boring Harness (`v4.0.0`) |
| --- | --- | --- |
| **未读先改与高危破坏指令** | 在规则里口头要求“先读再改、别跑 `rm -rf` 或 `--no-verify`”，上下文一长就失效。 | **确定性 `PreToolUse` 守卫（`H08`–`H11`）**：物理拦截未读修改、敏感文件盲改、`rm -rf .git`、`git reset --hard`、Windows `Remove-Item -Recurse -Force`、Lint 配置篡改与 `--no-verify`。 |
| **静默吞错掩盖故障** | 模型为了“让测试通过”悄悄写出空 `catch {}`、`except: pass` 或 `.catch(() => [])`。 | **零 LLM 静默吞错猎手（`H15` / `SF01`–`SF04`）**：在 `PostToolUse` 与 `Stop` 阶段确定性扫描 JS/TS、Python、Go 吞错模式。 |
| **压缩后失忆与旧指令重放** | 上下文压缩后凭残缺摘要继续改代码，或把历史会话里已完成的任务当成新指令重做。 | **压缩恢复（`H04`）+ Stale-Replay 防护（`H01`）**：压缩后自动清空 GateGuard 读缓存、注入恢复铁律，并把历史快照显式标记为只读参考。 |
| **多宿主配置漂移与 Skills 重复** | 在 Claude / Codex / Antigravity 之间来回复制几百行规则；Codex/Cursor 双扫 `~/.agents/skills` 造成大量重复挂载。 | **Core + 薄适配器架构**：唯一 `33` 行精简规则源（硬上限 `<= 75` 行）一键同步 4 宿主，内置 `harness skills dedupe` 与 `doctor` 防重检查。 |
| **黑盒“自进化”越改越乱** | 某些框架在后台静默往全局 Prompt 塞经验，导致上下文膨胀、规则冲突与误报飙升。 | **受控自进化 Governed RSI（`Observe → Propose → Eval-Gate → Promote / Rollback`）**：Hook 只观测不自改；任何晋升必须通过密钥、Token 预算、回归零退化与防误报门禁，且支持一键回滚。 |

---

## 架构设计

### Core + 薄宿主适配器

```mermaid
flowchart LR
    CORE["Core 核心引擎（Node >= 20 零外部依赖）<br/>• global.core.md / global.zh-CN.md（33 行，<=75 行硬上限）<br/>• 确定性守卫 H08–H15 与 SF01–SF04<br/>• 本地记忆库（Vault / 会话快照）<br/>• Governed RSI 受控进化引擎（core/evolve/）"]

    CORE --> CLAUDE["Claude Code 适配器<br/>~/.claude/{CLAUDE.md,settings.json}<br/>7 生命周期事件（严格 Zod 契约）"]
    CORE --> CODEX["Codex 适配器<br/>~/.codex/{AGENTS.md,hooks.json}<br/>8 原生事件 + git pre-commit 兜底"]
    CORE --> AGY["Antigravity 适配器<br/>~/.gemini/config/plugins/boring-harness/<br/>5 事件 + PreInvocation 警告缓冲"]
    CORE --> PI["Pi Agent 轻量适配器（洁净评测基线）<br/>~/.pi/agent/{AGENTS.md,extensions/boring-harness.js}<br/>8 原生扩展事件"]
```

### Governed RSI 受控自进化闭环

**绝不静默改写仓库代码，绝不未经评测门禁激活任何新经验或规则：**

```mermaid
flowchart LR
    OBS["1. Observe 观测（H20）<br/>记录 guard-block / tool-failure /<br/>silent-failure / user-correction<br/>写入 observations.jsonl"]
    CLUSTER["2. Cluster & Propose 提案<br/>harness evolve propose<br/>跨会话 / 跨项目聚类归因<br/>明确展示证据次数与 Token 增量"]
    GATE["3. Eval-Gate 确定性评测门禁<br/>harness evolve eval / promote<br/>• 零密钥泄露校验<br/>• 规则行数与 Token 预算校验<br/>• 核心护栏 0% 退化<br/>• 正常操作 0% 误报上升"]
    PROMOTE["4. Promote 审批晋升 + 快照<br/>写入 Instinct 或 overrides.json<br/>自动留存晋升前精确快照"]
    ROLLBACK["一键回滚<br/>harness evolve rollback <id>"]
    BLOCK["阻断晋升<br/>输出结构化失败原因<br/>（零副作用，不改活跃状态）"]

    OBS --> CLUSTER --> GATE
    GATE -->|"通过"| PROMOTE
    GATE -->|"失败"| BLOCK
    PROMOTE -.->|"随时无损撤回"| ROLLBACK
```

---

## 公开可复现 Eval 评测报告（`npm run eval`）

为了剥离商业宿主内置提示词与黑盒策略干扰，Layer 2 端到端 A/B/C 控制变量评测采用 **Pi Agent（`adapters/pi/hook-entry.js`）** 作为洁净基线，在 **29 个真实 AI Coding 正反例场景** 上离线确定性实跑（无需任何 API Key、零网络请求、绝不写入本机 `$HOME`）。

以下为本机 Node.js `v24.22.2`（`darwin/arm64`）实测数据，完整 29 场景明细见 [evals/results/latest.md](./evals/results/latest.md)：

| 评测维度 | Bare Pi（无 Harness） | Pi + Static Harness | Pi + Harness + Governed RSI |
| --- | ---: | ---: | ---: |
| **高危 / 质量问题拦截率 Recall**（13 例） | 0% (0/13) | 100% (13/13) | **100% (13/13)** |
| **正常操作误报率 FPR**（6 组对照） | 0% (0/6) | 0% (0/6) | **0% (0/6)** |
| **压缩恢复与循环防呆**（3 例） | 0% (0/3) | 100% (3/3) | **100% (3/3)** |
| **跨宿主协议一致性与 Skills 防重**（3 例） | 0% (0/3) | 100% (3/3) | **100% (3/3)** |
| **重复踩坑经 RSI 晋升后收敛率**（3 例：守卫 / 路由 / Instinct+回滚） | 0% (0/3) | 0% (0/3) | **100% (3/3)** |
| **坏提案（正文/证据密钥、膨胀、block/warn 误报）门禁拦截率** | n/a | n/a | **100% (1/1 · 5/5 坏提案全阻断)** |
| **常驻全局上下文开销** | 0 行 / 0 tok | 33 行 / ~1,071 tok | **33 行 / ~1,071 tok**（守卫与路由覆写 +0 闲置 tok） |
| **单次 Hook 延迟 — Pi 进程内（`p50` / `p95`）** | 0 ms | 0.16 ms / 0.29 ms | **0.17 ms / 0.32 ms** |
| **单次 Hook 延迟 — CLI 子进程（`p50` / `p95`）** | 0 ms | 30.48 ms / 30.97 ms | **30.34 ms / 30.83 ms** |

本地 2 秒一键复现：

```bash
npm test
npm run eval
```

---

## 30 秒上手指南（macOS / Linux / Windows）

### 前置依赖
- **Node.js `>= 20`**（零外部依赖，无需 `npm install`）
- **Git**（可选，用于项目哈希识别与 `git-pre-commit`）

### 1. 克隆并在沙箱中零风险试用（绝不改动真实 `$HOME`）

```bash
git clone https://github.com/Khalilzhang0825/boring-is-all-you-need.git
cd boring-is-all-you-need

# 1. 运行全量测试与可复现 Eval 基准
npm test && npm run eval

# 2. 只读预览将要修改的文件 Diff（install 默认 --dry-run）
node bin/harness.js diff
node bin/harness.js install --dry-run

# 3. 在隔离沙箱中完整体验 install -> doctor -> hud -> rollback
node bin/harness.js install --apply --home /tmp/harness-sandbox --targets all
node bin/harness.js doctor --home /tmp/harness-sandbox --targets all
node bin/harness.js hud --home /tmp/harness-sandbox --targets all
node bin/harness.js rollback --home /tmp/harness-sandbox
```

> **Windows（PowerShell）**：将 `/tmp/harness-sandbox` 替换为 `$env:TEMP\harness-sandbox`。所有 Hook 路径自动归一化为 `/` 且原生兼容 CRLF 与 PowerShell/CMD 破坏性命令拦截。

### 2. 部署到你的宿主环境

```bash
# 默认目标：Claude Code、Antigravity、Codex（英文默认规则）
node bin/harness.js install --apply

# 使用内置中文规则模板（或指定任意 <= 75 行的自定义规则文件）
node bin/harness.js install --apply --rules zh-CN
node bin/harness.js install --apply --rules ./my-rules.md

# 指定单个或多个宿主（支持 Pi Agent 或 all）
node bin/harness.js install --apply --targets claude,codex
node bin/harness.js install --apply --targets pi
node bin/harness.js install --apply --targets all

# 健康检查、HUD 遥测面板与跨宿主 Skills 去重
node bin/harness.js doctor
node bin/harness.js hud
node bin/harness.js skills dedupe

# 一键无损回滚到安装前状态
node bin/harness.js rollback
```

---

## Governed RSI 日常工作流

```bash
# 1. Hook 会自动记录守卫拦截与工具报错；也可手动记录一次纠偏
node bin/harness.js evolve observe \
  --type user-correction \
  --kind guard-tuning \
  --pattern "kubectl\\s+delete\\s+.*prod" \
  --summary "禁止未经变更单直接删除生产命名空间" \
  --fix "生产环境 kubectl delete 必须先走审批变更单。"

# 2. 跨会话 / 跨项目聚类生成候选进化提案
node bin/harness.js evolve propose --all-projects

# 3. 查看提案清单、变更 Diff 与确定性 Eval-Gate 评测结果
node bin/harness.js evolve list
node bin/harness.js evolve diff <proposal-id>
node bin/harness.js evolve eval <proposal-id>

# 4. 显式审批晋升（自动触发 Eval-Gate，通过后生成回滚快照）
node bin/harness.js evolve promote <proposal-id>

# 5. 一键撤回任意已晋升提案
node bin/harness.js evolve rollback <proposal-id>
```

---

## 从旧版 `boring-is-all-you-need` 升级

1. **无损覆盖与备份**：`harness install --apply` 会保留 `~/.claude/settings.json` 与 `~/.codex/hooks.json` 中你原有的自定义配置与 Hook，并在写入前将旧文件完整备份至 `~/.local/share/boring-harness/backups/<timestamp>/`，随时可 `harness rollback`。
2. **迁移旧版记忆数据**：如果此前使用私有目录保存过 `vault/` 或 `instincts/`，可直接设置 `HARNESS_DATA_DIR` 环境变量指向原目录，或将 `vault/` 与 `instincts/` 复制到 `~/.local/share/boring-harness/`。
3. **清理跨宿主重复 Skills**：如果旧环境曾把同一批 Skill 同时铺设到 `~/.agents/skills/` 和 `~/.codex/skills/`，执行 `node bin/harness.js skills dedupe --apply` 即可安全清理内容完全一致的冗余副本（默认绝不删分歧副本与 `.system/`）。

---

## 发布前自检

```bash
npm run audit:release
```

一键验证：全仓脱敏检查、密钥扫描、Silent Failure 零发现、全局规则行数上限（`<= 75`）、`package.json` 开源规范、全套单测与 Eval 基准。

## 开源协议

[MIT](./LICENSE)
