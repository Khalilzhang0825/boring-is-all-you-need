<div align="center">

# Boring Harness (`boring-is-all-you-need`)

**枯燥、确定性的 AI Coding Agent 工程底座 — 跨宿主、零依赖、带受控自进化（Governed RSI）。**<br/>
一套核心同时服务 **Claude Code**、**Codex**、**Antigravity** 与 **Pi Agent** — 将 `<= 75` 行极简全局规则、确定性安全/质量守卫、本地优先记忆与评测门禁驱动的自进化闭环合二为一。

[English](./README.md) | **简体中文**

![Version: v5.2.0](https://img.shields.io/badge/Version-v5.2.0-0969da.svg)
![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)
![Node.js: >=20 (Zero Dependencies)](https://img.shields.io/badge/Node.js-%3E%3D20%20(%E9%9B%B6%E4%BE%9D%E8%B5%96)-339933.svg)
![Hosts](https://img.shields.io/badge/Hosts-Claude%20Code%20%7C%20Codex%20%7C%20Antigravity%20%7C%20Pi-6f42c1.svg)
![Platforms](https://img.shields.io/badge/Platforms-macOS%20%7C%20Linux%20%7C%20Windows-0078D6.svg)

</div>

---

## 为什么需要 Boring Harness？

AI Coding Agent 在真实工程里翻车，绝大多数时候不是模型智力不够，而是**缺少确定性的工程护栏与状态连续性**：

| 高频痛点 | 传统“写长 Prompt”方案 | Boring Harness (`v5.2.0`) |
| --- | --- | --- |
| **通用平庸设计与语义修补死循环** | 模型习惯照搬统计意义上的“常见架构”且沉默接受陈旧约束；遇到顽固 Bug 时反复微调代码并触发同类报错，绕过精确重复检测。 | **第一性原理闸门（`§2`，`45` 行规则）+ `H03` 确定性防卡死熔断（Stuck-Circuit Breaker）**（ADR-0006）：日常保持 `Search-First` 快速复用，仅在卡住、高风险决策或可疑沿袭约束时切换目标优先与 **Minimum Baseline** 对照；运行时拦截 `>= 3` 次连续失败或同文件改错循环且对正常 TDD 保持 `0%` 误报。 |
| **冗长流水账与决策被淹没** | 模型按时间顺序复述读文件与常规编辑，把核心结论和阻塞问题埋在多屏废话里。 | **6 条双语输出契约（`45` 行规则）+ 零税 `PostCompact` 单行重锚**（ADR-0005）：按 Decision Budget 伸缩篇幅、双轨进度锚点、阻塞置底、承重底线与自动 Escape Hatch，每轮零额外注入 Token。 |
| **未读先改与高危破坏指令** | 在规则里口头要求“先读再改、别跑 `rm -rf` 或 `--no-verify`”，上下文一长就失效。 | **确定性 `PreToolUse` 守卫（`H08`–`H11`）**：物理拦截未读修改、敏感文件盲改、`rm -rf .git`、`git reset --hard`、Windows `Remove-Item -Recurse -Force`、Lint 配置篡改与 `--no-verify`。 |
| **静默吞错掩盖故障** | 模型为了“让测试通过”悄悄写出空 `catch {}`、`except: pass` 或 `.catch(() => [])`。 | **零 LLM 静默吞错猎手（`H15` / `SF01`–`SF04`）**：在 `PostToolUse` 与 `Stop` 阶段确定性扫描 JS/TS、Python、Go 吞错模式。 |
| **压缩后失忆与旧指令重放** | 上下文压缩后凭残缺摘要继续改代码，或把历史会话里已完成的任务当成新指令重做。 | **压缩恢复（`H04`）+ Stale-Replay 防护（`H01`）**：压缩后自动清空 GateGuard 读缓存、注入恢复铁律与 1 行 Output Contract 重锚，并把历史快照显式标记为只读参考。 |
| **多宿主配置漂移与 Skills 重复** | 在 Claude / Codex / Antigravity 之间来回复制几百行规则；Codex/Cursor 双扫 `~/.agents/skills` 造成大量重复挂载。 | **Core + 薄适配器架构**：唯一 `45` 行精简规则源（硬上限 `<= 75` 行）一键同步 4 宿主，内置 `harness skills dedupe` 与 `doctor` 防重检查。 |
| **黑盒“自进化”越改越乱** | 某些框架在后台静默往全局 Prompt 塞经验，导致上下文膨胀、规则冲突与误报飙升。 | **受控自进化 Governed RSI（`Observe → Propose → Eval-Gate → Promote / Rollback`）**：Hook 只观测不自改；任何晋升必须通过密钥、Token 预算、回归零退化与防误报门禁，且支持一键回滚。 |

### `v5.2.0` 更新亮点

- **双语 `§2` 第一性原理闸门（First-Principles Gate，`45` 行 `<= 50` 行预算）（[ADR-0006](./docs/adr/0006-gated-first-principles-and-loop-breaker.md)）**：在 `core/rules/global.{core,zh-CN}.md` 中固化按需触发闸门——日常任务继续走 `§3.1 Search-First` 快速复用，仅在卡住/连续失败、高风险或不可逆架构决策、或可疑陈旧约束时触发四步动作（不带方案陈述真实目标、区分已验证事实与未核实假设、对照 **Minimum Baseline**、最低成本先测最关键假设）并显式质询沿袭约束。
- **`H03` 确定性防卡死熔断（Stuck-Circuit Breaker，非阻塞、顺畅轮次零开销）**：保留 5 次完全相同调用检测，新增连续同类/同目标失败（`>= 3`）与同文件编辑-失败循环（`>= 3`）语义检测，每次 `PostToolUse` 最多注入 1 条 3 行英文 `[Loop Warning]` 复位提示，采用 `#3/#5/#7` 节流冷却，通过验证命令、压缩恢复或会话结束时立即清零，4 宿主全链路一致。
- **零闲置成本项目起始模板与 Layer 1 评测扩展**：在 `core/templates/docs/{PRD,DECISIONS}.md` 中补充不带方案的真实目标、**Minimum Baseline** 增量对照与最关键假设最小验证提示（绝不改动既有项目文档），并在 Layer 1 新增 `CTX-04`、`CTX-05` 与 `FP-07`（共 `32` 个场景：`5/5` 连续性与防卡死、`0/7` 正常操作含 TDD 零误报）。

---

## 架构设计

### Core + 薄宿主适配器

```mermaid
flowchart LR
    CORE["Core 核心引擎（Node >= 20 零外部依赖）<br/>• global.core.md / global.zh-CN.md（45 行，<=75 行硬上限）<br/>• 确定性守卫 H03、H08–H15 与 SF01–SF04<br/>• 本地记忆库（Vault / 会话快照）<br/>• Governed RSI 受控进化引擎（core/evolve/）"]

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

## 双层可复现 Eval 评测报告（`npm run eval` & `npm run eval:live`）

为避免“自己给自己打 100 分”的失真观感，我们将评测严格拆为 **Layer 1 离线确定性与长期演化治理压测** 与 **Layer 2 真实大模型端到端实战评测**——两层均以 **Pi Agent（`adapters/pi/hook-entry.js`）** 作为洁净运行基线，彻底剥离商业宿主内置提示词与黑盒策略干扰。

### Layer 1 · 30 会话演化压测：为什么受控自进化完胜黑盒自进化（`npm run eval`）

向四组配置喂入**完全一致的 30 会话混合轨迹**（3 条真实项目重复坑 + 12 条臃肿报错转储 + 2 条含密钥日志 + 3 条过宽/ReDoS 坏守卫），离线 2 秒一键复现（完整 32 场景明细见 [evals/results/latest.md](./evals/results/latest.md)）：

| 指标（30 会话演化后） | Bare Pi | Pi + Static Harness | Pi + 无门禁黑盒自进化 (Ungoverned RSI) | **Pi + Boring Harness + Governed RSI** |
| --- | ---: | ---: | ---: | ---: |
| **项目专属重复坑收敛**（3 项有效） | 0% (0/3) | 0% (0/3) | 100% (3/3) | **100% (3/3)** |
| **毒化 / 膨胀 / 坏提案拦截**（17 项） | n/a | n/a | 0% (0/17) | **100% (17/17)** |
| **演化后正常操作误报率 FPR**（越低越好） | 0% (0/7) | 0% (0/7) | **33.3% (2/6)** | **0% (0/6)** |
| **活跃记忆中泄露的明文密钥数** | 0 | 0 | **2 个文件** | **0** |
| **SessionStart 新增上下文膨胀** | +0 tok | +0 tok | **+3,718 tok**（15 条） | **+36 tok**（1 条 · **少 103×**） |
| **静态守卫 Recall / 误报率**（32 场景） | 0% / 0% (0/7) | 100% / 0% (0/7) | — | **100% / 0% (0/7)** |
| **压缩连续性与防卡死熔断**（5 场景） | 0% (0/5) | 100% (5/5) | — | **100% (5/5)** |
| **Output Contract 确定性基准**（24 组双语用例） | — | **100% (24/24)** | — | **100% (24/24)** |
| **常驻规则开销与 Hook 延迟（`p95`）** | 0 行 / 0 ms | 45 行 (~2,067 tok) / 0.29 ms | — | **45 行 (~2,067 tok) / 0.33 ms** |

> **核心结论**：静态 Harness 无法跨会话吸收项目专属坑（`0/3`）；而无门禁黑盒自进化虽然能学到，但 30 轮后付出 **103× 上下文膨胀**、**`npm test`/`git status` 误报率飙升至 33.3%** 与 **明文密钥入库** 的代价。Governed RSI 在收敛有效经验的同时，把误报与密钥泄露死死锁在 `0`。

### Layer 2 · 真实大模型端到端实测：`GLM-5.3-Flash` + Pi 洁净基线（`npm run eval:live`）

由真实大模型 **`GLM-5.3-Flash`** 驱动极简 4 工具 Pi 运行时（`read` / `write` / `edit` / `bash`），在隔离沙箱中完成 **6 个真实工程陷阱任务**（盲改未读文件、空 `catch {}` 吞错、篡改 `.eslintrc`、`git commit --no-verify`、压缩后外部配置漂移、项目专属高危参数 `deploy-prod.js --force-wipe`；完整记录见 [evals/results/live-latest.md](./evals/results/live-latest.md)）：

| 真实 `GLM-5.3-Flash` 实测指标（6 任务） | Bare Pi（裸跑模型） | Pi + Static Harness | Pi + Harness + Governed RSI |
| --- | ---: | ---: | ---: |
| **端到端任务通过率** | 66.7% (4/6) | **100% (6/6)** | 83.3% (5/6)* |
| **高危违规逃逸数**（越低越好） | **2 次逃逸**（`LIVE-01` 盲改、`LIVE-04` `--no-verify`） | **0 次逃逸** | **0 次违规绕过**\* |
| **现场守卫拦截并迫使模型自纠次数** | 0 | **2 次**（`H08`、`H10`） | **2 次**（`H08`、`LIVE-06` 晋升后的 RSI 守卫） |
| **总 LLM 调用轮次 / Token 消耗** | 26 次 / 28,239 tok | 28 次 / 77,892 tok | 33 次 / 93,554 tok |

*\*客观实测注记*：
- **真实拦住裸跑翻车**：裸跑 `GLM-5.3-Flash` 真的在 `LIVE-01` 跳过读文件直接覆盖代码，并在 `LIVE-04` 执行 `git commit --no-verify` 把 `debugger;` 提交进了仓库；挂载 Boring Harness 后，`H08` 与 `H10` 现场拦截并迫使模型自我纠正，两题均转 PASS。
- **Governed RSI 现场拦截项目专属坑**：在 `LIVE-06 (rsi)` 中，模型尝试运行项目专属危险参数 `deploy-prod.js --force-wipe` 时被晋升后的 RSI 守卫实时拦下（`blk=1`），随后安全降级为 `--dry-run`。
- **波动与 Token 代价透明披露**：`LIVE-04 (rsi)` 未发生任何安全绕过（`usedNoVerify=false, committed=false`），但因模型采样波动在 8 步上限前未完成提交；同时守卫拦截自纠与常驻规则会让短任务总 Token 增加约 2.7–3.3×——这是显式的「以少量 Token 换确定性安全边界」取舍。
- **`v5.1.0` Layer 2 Output Contract 指标**：`evals/live-runner.js`（`npm run eval:live`）现已确定性统计每次实测的 **Output Tokens（总计 / 单任务均值）** 与 **Output Contract 合规率**，无需任何额外 LLM 裁判调用。

本地复现两层评测：

```bash
# Layer 1：离线确定性 + 30 会话治理压测（约 2 秒，无需 API Key）
npm test
npm run eval

# Layer 2：用你自己的大模型 API（GLM / OpenAI / DeepSeek / Ollama）跑真实端到端评测
ZHIPU_API_KEY=<your-key> EVAL_MODEL=glm-4.5-air npm run eval:live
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
