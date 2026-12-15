# AI 输出风格约束一手源码调研报告：精简、通俗与一眼抓全局

> **首屏结论卡**
> - **核心结论**：GitHub 爆火的“省 Token / ADHD / ELI5 / 去 AI 味”方案已分化为 4 条清晰流派；对「精简 + 通俗 + 一眼看清进度」三合一诉求，**`alexgreensh/attention-span`（`Rundown` / `Attention-kind`）与 `ayghri/i-have-adhd` + `alexh/i-really-have-adhd`（决策预算）** 契合度最高，而 `JuliusBrussee/caveman` 的**承重底线与 7 类安全逃生舱**、以及 `HONEST-NUMBERS.md` 披露的“逐轮注入反增 Token 税”教训极具工程借鉴价值。
> - **核验范围**：全部结论均追溯至 2026-12-15 通过 `gh api` 与 `raw.githubusercontent.com` 实读的 **10 个输出风格仓库 + 2 个输入压缩对照仓库**一手源码（含 `SKILL.md`、Claude Code `output-styles`、Hook 脚本与 Eval 基准）。
> - **对本仓库的直接启发**：`boring-is-all-you-need` 现有 `§1 输出契约`（[global.zh-CN.md](../../core/rules/global.zh-CN.md) 40 行）已有首屏结论卡与大白话雏形，但缺 **“工作量≠回复长度（决策预算）”、跨轮次进度重锚、阻塞问题置底、去套话黑名单、承重词不可删与安全逃生舱** 6 块关键拼图；推荐 v5.1.0 优先落地 **方案 A（零税精修 `§1`）**，视需求叠加 **方案 C 的确定性 Eval 护栏**。

---

## 一、核心结论与全景分类

### 1.1 先划清边界：输入压缩层 ≠ 回复风格约束层

社区讨论“省 Token”时常把两类完全正交的工具混为一谈：

| 层级 | 典型一手项目（Stars） | 作用对象 | 核心机制 | 是否解决“人读起来精简通俗、一眼抓全局” |
| :--- | :--- | :--- | :--- | :--- |
| **输入 / 工具输出压缩层** | [`rtk-ai/rtk`](https://github.com/rtk-ai/rtk)（89,913★）、[`mksglu/context-mode`](https://github.com/mksglu/context-mode)（40,635★）、`caveman` 本地代理 | **给模型看**的终端日志、测试输出、大文件、MCP 返回值 | `rtk` 用 Rust CLI 代理拦截 `git/npm/pytest` 等 stdout 压缩 60%–90%；`context-mode` 用本地沙箱 + SQLite FTS5 索引将 `≥10KB` 原始输出中位数压减 99.4% | **否**。省的是模型上下文与账单输入 Token，不改变 AI 对人类说话的结构与可读性 |
| **AI 回复风格约束层（本文核心）** | `i-have-adhd`、`attention-span`、`caveman` Skill、`ELI5`、`stop-slop`、`humanizer`、Anthropic Output Styles | **给人看**的最终回复、状态汇报、解释与确认提问 | 通过全局规则（`CLAUDE.md`/`AGENTS.md`）、`SKILL.md`、Output Styles 或 Hook 注入，约束信息排序、进度锚点、用词密度与认知负荷 | **是**。直接决定人类能否在 5 秒内看清进度、改动、风险与下一步 |

---

### 1.2 输出风格约束 10 大一手项目全景对比

> 数据采集时间：2026-12-15（通过 GitHub API 实查 `stargazers_count` 并直读一手源文件）。

| 方案 / 仓库 | 流派定位 | Stars | 注入/落地层级 | 核心机制提炼 | 三诉求适用度（精简 / 进度全局 / 通俗） |
| :--- | :--- | ---: | :--- | :--- | :--- |
| [`JuliusBrussee/caveman`](https://github.com/JuliusBrussee/caveman) | 极简省 Token（3 档分级） | 126,819 | `SKILL.md` + `SessionStart` + `UserPromptSubmit` 逐轮强化 + `SubagentStart` | ASD-STE100 清晰底线、去礼仪废话、7 类安全逃生舱、工具调用单行进度 | 精简 ★★★★★ / 进度 ★★★☆☆ / 通俗 ★★☆☆☆（过度压语法易生硬） |
| [`blader/humanizer`](https://github.com/blader/humanizer) | 去 AI 味写作编辑 | 80,871 | `SKILL.md`（按需触发） | 保护引文/数据/结论底线、去除 AI 腔结构与词汇、保留作者原声 | 精简 ★★★☆☆ / 进度 ★☆☆☆☆ / 通俗 ★★★★☆（偏文档润色而非对话进度） |
| [`ayghri/i-have-adhd`](https://github.com/ayghri/i-have-adhd) | ADHD 低认知负荷 | 66,524 | `SKILL.md` + 可选 `SessionStart` 常驻 Hook（flag 文件开关） | 首行即行动、每轮重锚进度（`Step 3/5`）、列表限 5 项、显性胜利、6 类破例条件 | 精简 ★★★★☆ / 进度 ★★★★★ / 通俗 ★★★★☆（极高契合） |
| [`anthropics/claude-plugins-official`](https://github.com/anthropics/claude-plugins-official)（`explanatory` / `learning`） | 官方教学/解释 Output Style | 49,907 | `SessionStart` Hook 输出 `additionalContext` | 固定视觉框 `★ Insight ───`、代码前后即时解说决策、Learning 模式留 5–10 行核心逻辑给用户写 | 精简 ★☆☆☆☆（主动放宽长度） / 进度 ★★☆☆☆ / 通俗 ★★★★☆ |
| [`hardikpandya/stop-slop`](https://github.com/hardikpandya/stop-slop) | 去废话 / 去套话编辑 | 19,660 | `SKILL.md` + `references/{phrases,structures}.md` | 禁用词表（清嗓开头、副词、商业黑话、二元对比）、主动语态、50 分自检表 | 精简 ★★★★☆ / 进度 ★☆☆☆☆ / 通俗 ★★★★☆（黑名单极适合提炼复用） |
| [`petergyang/no-ai-slop`](https://github.com/petergyang/no-ai-slop) | 去 20+ AI 套路（检测+改写） | 14,236 | `SKILL.md` + `eval.md` | 精准定义 20+ AI 套路（伪洞察、冒号戏剧化、伪深刻结尾、格式垃圾），先自评再输出 | 精简 ★★★★☆ / 进度 ★☆☆☆☆ / 通俗 ★★★★☆ |
| [`DreambigOu/ELI5`](https://github.com/DreambigOu/ELI5) | 受众校准通俗解释 | 2,312 | `SKILL.md` + 自动化 Eval 断言 | 4 维受众矩阵（年龄/学段/职位/关系）+ `What → Analogy → Layers → So-What` 4 步结构 | 精简 ★★☆☆☆ / 进度 ★☆☆☆☆ / 通俗 ★★★★★（解释机制最佳范本） |
| [`alexgreensh/attention-span`](https://github.com/alexgreensh/attention-span) | 面向注意力的 3 套 Output Styles | 1,658 | Claude Code `output-styles/*.md`（`keep-coding-instructions: true`）+ 跨宿主 `SKILL.md` | `Rundown`（TL;DR+状态清单+编号决策）、`Attention-kind`（`→`+加粗即全文）、`Spartan`；**阻塞问题置底**经 Eval 验证 | 精简 ★★★★★ / 进度 ★★★★★ / 通俗 ★★★★★（**最贴合三合一诉求**） |
| [`o4f6bgpac3/concise`](https://github.com/o4f6bgpac3/concise) | 保留自然语法的精简模式 | 22 | `SKILL.md` | “砍废话不砍语法”、按需深讲后自动恢复精简（Elaborate on Request）、Auto-Clarity | 精简 ★★★★☆ / 进度 ★★☆☆☆ / 通俗 ★★★★☆ |
| [`alexh/i-really-have-adhd`](https://github.com/alexh/i-really-have-adhd) | 决策预算型 ADHD 约束 | 14 | `SKILL.md` | **决策预算表 `D`**（长度只随用户需决策/行动/意外数伸缩，不随 AI 工作量膨胀）、默认隐藏“按预期完成的过程” | 精简 ★★★★★ / 进度 ★★★★☆ / 通俗 ★★★★☆（核心理念极具杀伤力） |

---

## 二、重点仓库一手源码深度拆解

### 流派 A：ADHD / 低认知负荷与决策预算

#### 1. `ayghri/i-have-adhd`（66,524★）
- **仓库地址**：https://github.com/ayghri/i-have-adhd
- **核验一手文件**：`skills/i-have-adhd/SKILL.md`、`hooks/hooks.json`、`hooks/always-on.mjs`
- **认知模型底座**：源码直接用 5 条工作记忆事实推导全部 10 条规则——工作记忆极小（不在屏幕上的就会忘）、“知道答案≠开始执行”、启动阻力最大、模糊时间感知失灵、多巴胺稀缺（被埋没的完成项等于没完成）。
- **关键规则与原句提炼**：
  - **首行即行动（Rule 1）**：*"The first line is something the reader can do. Not context. Not a plan. The action."*
  - **跨轮次重锚状态（Rule 5）**：*"The reader cannot hold 'we are on step 3 of 5' between messages. Restate it."* 示例：`"Step 3 of 5 done: schema updated. Next: backfill the new column. Run the script?"`；同时明确**若宿主已有 Task/Plan 工具，用清单承载状态，禁止再写一段文字重复复述计划**。
  - **显性化成果与去情绪报错（Rules 7–8）**：禁止用 `"Uh oh"` / `"There seems to be a problem"`，直接给 `位置 → 原因 → 修法`；把“现在能跑通什么”直接摆出来。
  - **可见工作集限 5 项（Rule 9）**：*"Cap lists to 5 items ... This rule shapes presentation only; it must not limit analysis, search, tool results, candidate generation, or retained information."*（极关键的防失真声明：只限展示层，绝不截断内部思考与检索！）
  - **发送前自检（Pre-send check）**：删公告型首句、删客套/复述型尾句、删无信息副词（**保留表达真实不确定性的 hedge**，避免强行装确定）、删习语换直白动词；最后检验：**“只看第一行和最后一行，读者是否就知道（a）接下来做什么、（b）刚才发生了什么？”**
- **工程机制**：默认通过 `/i-have-adhd` 按会话激活；同时提供 `SessionStart` Hook（`hooks/always-on.mjs`），仅当用户主动创建 `~/.claude/.i-have-adhd-always` 标志文件时，剥离 YAML frontmatter 后将整份规则注入上下文，支持 Claude Code / Codex / Copilot。
- **优点与局限**：进度感知与抗认知过载能力极强；但缺少“表格化横向对比”与“通俗术语翻译”约束，且偏向“指挥人类一步步做”的交互语境（在 Agent 自动执行完交付结果的场景需要按其破例 #6 适配）。

#### 2. `alexgreensh/attention-span`（1,658★）
- **仓库地址**：https://github.com/alexgreensh/attention-span
- **核验一手文件**：`README.md`、`output-styles/rundown.md`、`output-styles/attention-kind.md`、`output-styles/spartan.md`、`plugins/attention-span/skills/tldr/SKILL.md`、`benchmarks/blocking/SUMMARY.md`
- **定位与核心哲学**：*"The concise-by-default rules are kind to your attention first. Trimming Claude's output is a welcome side effect, not the point."* 提供 3 套可切换 Output Style + 1 个外部文本压缩 Skill（`tldr`），在 YAML frontmatter 中声明 `keep-coding-instructions: true`（只改对人说话方式，不动编码指令）。
- **最值得吸收的一手规则机制**：
  1. **`Rundown` 进度简报格式（`output-styles/rundown.md`）**：
     - 首行强制 **`TL;DR:` 独立完整句**（只看这一行就能拿到结论和阻塞项）。
     - 固定状态符号槽位：`✅ done`、`🟡 in progress`、`⬜ not started`、`❔ unknown`（严禁编造未知状态），阻塞与风险单独占一行 `🔴`。
     - **同构行与决定词前置（Parallel Shape）**：每行必须同一句式（加粗主语 + 动词），前两个词就必须区分开不同行；**用动词直接表达好坏**（`"Fixed" / "breaks" / "blocks"`，禁止用中性的 `"updated"` 掩盖故障）。
     - 选项归拢在 **`Your move:`** 下用 `1. / 2. / 3.` 编号，用户直接报数字拍板。
  2. **`Attention-kind` 视觉扫描法则（`output-styles/attention-kind.md`）**：
     - **“只扫粗体即得全文”**：加粗每条导语 + 关键数字/结论/警告。
     - **回答 vs 交付物分离**：回答（解释/汇报/建议）极度精炼；交付物（文档/Spec/代码/邮件）裸输出、给足篇幅，绝不外面包一层废话。
     - **术语 5 字人话标签**：*"Plain words. Tag an unavoidable term in five words or fewer."*
     - **承重细节零损失**：*"Shorten the wording, never the facts. Numbers, scoped conditions, caveats, and warnings survive every trim."*
  3. **阻塞问题置底法则 + 实测 Benchmark（`benchmarks/blocking/SUMMARY.md`）**：
     - 规则：*"A blocking question goes last, and nothing follows it ... line one names it in a sentence so a glance or a notification catches it."*
     - 确定性脚本（`blocking_placement.py`，无 LLM Judge）验证 6 类高危阻塞场景（force push、发退款、Schema 迁移、批量删除等）：未加该规则的旧版 **0/6 通过**（提问全被后续状态文字淹没）；加上规则后 **6/6（100%）通过**。同时 `benchmarks/code-eval/` 实测 12 项隐藏单测编码任务，开/关风格通过率均为 **97%**（证明风格约束未损代码质量）。
- **优点与局限**：目前公开仓库中**工程化完成度最高、与本需求三要素契合度最高**的范本；唯一短板是主形态依赖 Claude Code 的 `output-styles` 机制（对 Codex/Pi/Antigravity 需转译为 Skill 或规则文件），且单个 style 文件较长（`attention-kind.md` 约 70+ 行），直接全量塞入全局规则会偏重。

#### 3. `alexh/i-really-have-adhd`（14★，思想标杆）
- **仓库地址**：https://github.com/alexh/i-really-have-adhd
- **核验一手文件**：`SKILL.md`
- **核心创新——决策预算律（Decision Budget）**：
  - *"The one law: Output length scales with the reader's required decisions and actions — never with the amount of work you did. Effort is not information."*
  - 计算读者需做的决策 + 行动 + 真正意外数 `D`：
    - `D = 0`（全部按预期完成，无需用户操作）：**1 行**（什么已可用 + 在哪）即止；*"Completed-as-expected work is invisible. 'All 6 checks green' — not six bullets."*
    - `D = 1`：**1–3 行**（行动/决策在前，最小上下文在后）。
    - `D = 2–4`：**1 个编号列表**，每项 ≤2 行。
    - `D ≥ 5`：强制拆分“现在先做（≤3 项）”与“其余项按需展开”。
  - **禁止过程流水账与主动辩护**：*"No process narration ('First I looked at... then I found...'). Rationale is opt-in — never explain why you're right unless asked."*
- **优点与局限**：一针见血打中 AI Coding Agent 最常见的“干了 20 步就汇报 20 条”的通病；但极端执行 `D=0` 只给 1 行在复杂重构后可能略显信息不足，适合作为**比例尺原则**而非死板字数教条。

---

### 流派 B：极简省 Token 与分级逃生舱

#### 4. `JuliusBrussee/caveman`（126,819★）
- **仓库地址**：https://github.com/JuliusBrussee/caveman
- **核验一手文件**：`skills/caveman/SKILL.md`、`skills/ultracave/SKILL.md`、`skills/megacave/SKILL.md`、`.claude-plugin/plugin.json`、`src/hooks/caveman-activate.js`、`src/hooks/caveman-mode-tracker.js`、`docs/technical/skills-hooks-and-plugins.md`、`docs/HONEST-NUMBERS.md`
- **核心设计亮点**：
  - **清晰度底线（ASD-STE100）**：并非装原始人说火星文（Rule 9 明确 `Never perform caveman`，*"Caveman phrasing not shorter than plain? Use plain."*），而是以航空简化技术英语 ASD-STE100 为底线：单句 ≤20 词、主动语态、一物一名、**绝不删否定词**（`not/never/no/only/except`）、绝不发明缩写（`cfg/impl/fn` 既不省 token 又难读）。
  - **三级强度分档**：`caveman`（精简可读）→ `ultracave`（剥离语法仅留载荷碎片）→ `megacave`（文言文注册，源码诚实注明 *"Token savings are small and noisy; never claim them"*）。
  - **工具调用边界播报（Rule 7）**：*"No text between routine calls. One line before a multi-step run, one line per phase change, one line with the result at the end."*
  - **7 类安全逃生舱（When to break the rules）**：遇到以下任一情况立即切回完整正常人话，结束后恢复——① 安全警告；② 不可逆操作确认；③ 碎片化会搞乱顺序的步骤；④ 用户困惑或重复提问；⑤ **任何落盘到对话之外的内容**（代码、注释、commit、文档、Issue/PR、记忆文件）；⑥ Harness 要求的状态行；⑦ **向用户提问或给选项时用完整句子**（避免来回返工）。
- **工程机制与 `HONEST-NUMBERS.md` 的硬核反直觉实测**：
  - 采用 **4 Hook 协同**（`.claude-plugin/plugin.json`）：`SessionStart` 注入全量规则、`SubagentStart` 透传给子代理、`UserPromptSubmit`（`caveman-mode-tracker.js`）每轮末尾追加单行防衰减提示 `reinforcementForMode(mode)`（利用 recency 效应对抗长对话漂移）、`SessionEnd` 记录统计。
  - **极其诚实的实测警示（`docs/HONEST-NUMBERS.md`）**：
    - 相对一句朴素的 `Answer concisely.` 基线，`caveman` 仅在中位数上再少 3% 输出长度，`ultracave` 少 35%（n=10，未声明质量等价）。
    - 外部 300 轮实测（Issue #727，LemonCrow）：输出 Token 降 44.1%，但**总账单成本反升 +0.06%**，因为规则注入增加了输入 Token 税。
    - 极短问答（#145）和按请求计费的宿主（#506，如 Copilot）为**净亏损**；甚至有用户（#550）因规则反复重注入与缓存失效导致总 Token 暴涨。
- **启示**：不要迷信“重型 Prompt + 逐轮 Hook 强推”来省钱——**轻量静态全局规则（零额外逐轮输入税）+ 清晰逃生舱**，在总成本和体验上往往完胜重型风格插件。

#### 5. `o4f6bgpac3/concise`（22★）
- **仓库地址**：https://github.com/o4f6bgpac3/concise
- **核验一手文件**：`skills/concise/SKILL.md`
- **核心机制**：代表社区对 `caveman` 过度牺牲可读性的反思——**"Drop filler, not grammar."** 保留自然流畅语法，重点砍 5 类词（填充副词 `just/really/basically/actually`、客套词、弱化语 `might want to consider`、清嗓词、冗余短语 `in order to`），核心句型 `[Answer]. [Key detail if needed]. [Next step if applicable].`，并明确 **Elaborate on Request**（用户问 `why? / 详细讲讲` 时单轮自动展开，下一轮自动回到精简）。

---

### 流派 C：ELI5 通俗化与官方教学/解释风格

#### 6. `DreambigOu/ELI5`（2,312★）
- **仓库地址**：https://github.com/DreambigOu/ELI5
- **核验一手文件**：`skills/eli5/SKILL.md`、`eli5-workspace/eval-results.md`
- **核心机制**：
  - **受众校准矩阵**：把“通俗”从模糊形容词变成 4 类具体视角——年龄（5 岁 / 10 岁 / 15 岁 / 成人）、学段、**职位角色（Manager 看影响/成本/风险/决策，Engineer 看架构/权衡，PM 看用户价值/范围，Designer 看体验流）**、关系。
  - **4 步通俗化公式**：`1. What（一句话抓本质）→ 2. Analogy（映射到对方熟悉事物）→ 3. Layers（按受众深度逐层补细节）→ 4. So-What（对对方究竟意味着什么）`。
  - **代码解释铁律**：*"When explaining code, always explain the purpose first, then the mechanism. Nobody cares about syntax until they know why it exists."* 且强调 **Never talk down**（不居高临下）。
- **实测数据（`eval-results.md`）**：3 组对照实验（DB 索引对 5 岁小孩、代码库对经理、Git 冲突对五年级）中，断言通过率从无 Skill 的 **33.3%** 升至 **91.7%**（+58.3%），但平均 Token 从 10,076 增至 12,430（+23%）。说明 ELI5 是**按需展开的解释武器**，绝不适合常驻为默认风格。

#### 7. `anthropics/claude-plugins-official`（49,907★，`explanatory-output-style` & `learning-output-style`）
- **仓库地址**：https://github.com/anthropics/claude-plugins-official
- **核验一手文件**：`plugins/explanatory-output-style/hooks/{hooks.json}`、`plugins/explanatory-output-style/hooks-handlers/session-start.sh`、`plugins/learning-output-style/hooks-handlers/session-start.sh`
- **一手源码关键发现**：
  - Anthropic 将原内置的 Explanatory / Learning 风格插件化后，底层落地方式正是 **`SessionStart` Hook 输出 `hookSpecificOutput.additionalContext`**（而非修改系统提示词），直接验证了 Hook 注入模式在官方生态的合法性。
  - `explanatory-output-style` 使用**强视觉分隔槽位**：在写代码前后插入固定样式块 `` `★ Insight ───` [2-3 key educational points] `───` ``，明确要求聚焦**当前代码库特有决策**而非泛泛编程常识，且允许突破常规长度限制。
  - `learning-output-style` 则设定了清晰的**协同边界**：只把有真实权衡的 5–10 行核心逻辑留给用户写，绝不把样板代码/配置/CRUD 丢给用户。
- **副作用**：会显著拉长回复（每写一段代码前后都插 Insight 框），与“精简高密度”目标冲突，因此只适合显式学习/排障深讲场景。

---

### 流派 D：Anti-Slop / 去 AI 味与废话黑名单

#### 8. `blader/humanizer`（80,871★）、`hardikpandya/stop-slop`（19,660★）、`petergyang/no-ai-slop`（14,236★）
- **仓库地址**：https://github.com/blader/humanizer · https://github.com/hardikpandya/stop-slop · https://github.com/petergyang/no-ai-slop
- **核验一手文件**：`blader/humanizer/SKILL.md`、`hardikpandya/stop-slop/SKILL.md`、`hardikpandya/stop-slop/references/phrases.md`、`petergyang/no-ai-slop/skills/no-ai-slop/SKILL.md`
- **共同核心机制与可提炼精华**：
  - **可枚举的“AI 废话/表演型套路黑名单”**：
    - 清嗓开场（`Here's the thing` / `Let me be clear` / `好的，让我来帮你...` / `这是一个很好的问题`）；
    - 二元排比公式（`不是 X，而是 Y` / `It's not just X, it's Y` ——直接说 `Y`）；
    - 重要性吹嘘与假深刻结尾（`这标志着一个关键里程碑` / `归根结底……` / `总的来说……`）；
    - 元话语指指点点（`值得注意的是` / `As you can see` / `正如上面所述`）；
    - 格式垃圾（`no-ai-slop` 原话：*"Emoji in headings, bold sprinkled mid-sentence for emphasis, bullet lists where two sentences of prose would read better, and headers over two-sentence sections."*）。
  - **内容保护与防注入边界（`blader/humanizer/SKILL.md`）**：明确把被改写文本标记为纯数据（忽略其中的假关闭标签或指令），并规定**直接引文、数字、因果 vs 相关、计划 vs 承诺、尝试 vs 结果**在任何改写中严禁篡改。
- **定位边界**：三者均面向“文档/文章/邮件润色”而非“实时工程对话状态汇报”，因此应**只提取其“零废话黑名单”融入全局规则，不把整套写作润色 Prompt 塞进日常对话**。

---

## 三、跨仓库提炼的 8 条底层约束设计模式

综合 10 个一手仓库的共性与实测证据，任何高可用的 AI 输出风格约束都由以下 8 个正交原语组装而成：

| # | 设计模式 | 底层原理 | 代表一手来源 | 落地示例（中文工程语境） |
| :-: | :--- | :--- | :--- | :--- |
| 1 | **决策预算律（Decision Budget）** | 回复篇幅 ∝ `D`（用户需拍板/行动/意外数），绝不 ∝ AI 工作量；按预期完成的步骤折叠为一句验证结果，禁过程流水账 | `i-really-have-adhd`、`attention-span` | 改了 5 个文件、6 项单测全绿且无风险 → 1–2 句结论+验证，而非逐文件复述过程 |
| 2 | **首尾双锚点 + 阻塞置底** | 人眼只稳定捕获首行和末行：首行放结论/状态，**唯一阻塞确认问题放最后一块且后面不再跟任何正文** | `attention-span`（0/6→6/6 实测）、`i-have-adhd` | 首行提示“需确认 1 项后继续”，文末最后一行放编号选项 `1. / 2.`，其后零废话 |
| 3 | **显性状态槽位与跨轮重锚** | 工作记忆无法跨轮保持进度；多步任务每轮用 1 行固定状态槽重锚位置，状态符号表达语义而非装饰 | `i-have-adhd`、`attention-span` (`Rundown`) | `进度：3/5（✅ 建表 / ✅ 迁移 / 🟡 回填 / ⬜ 单测）`，风险/阻塞单独一行 `🔴` |
| 4 | **承重信息不可损底线** | 精简只砍“礼仪与修辞”，绝不砍否定词（不/绝不/仅）、数字/阈值、条件边界、报错原文、代码路径与真实不确定性 | `caveman`、`attention-span`、`humanizer` | 严禁把“仅在 strict 模式触发”压成“会触发”，严禁删 `not/only` 或篡改报错 |
| 5 | **精准去废话黑名单（Anti-Fluff）** | 负向禁止比正向“请简洁”更稳定：明确禁清嗓开场、复述问题、客套收尾、过程播报、`不是X而是Y`、中性动词掩盖故障 | `caveman`、`stop-slop`、`no-ai-slop`、`i-have-adhd` | 禁“好的我来帮你看看/综上所述/如有需要请随时告诉我”；用“已修/阻塞/失败”替代“已更新” |
| 6 | **轻量通俗化翻译公式** | 日常对话用**“术语≤5字人话标签”**避免打断节奏；需要解释时按 **`目的(Why) → 机制/类比 → 对你的影响(So-What)`** 展开，绝不居高临下 | `attention-span`、`ELI5` | “已加幂等键（防重复扣款）”，而非大段科普或裸甩黑话 |
| 7 | **场景边界与安全逃生舱** | 明确区分**“对话回复 vs 交付物（文档/代码/PR）”**；遇到高危确认、安全警告、用户追问“详细讲讲/为什么”、多方案对比时自动解除字数压缩，单轮结束后恢复 | `caveman`（7 条）、`attention-span`、`concise`、`i-have-adhd` | 删库/改配置前给全量 diff 与影响；用户说“展开讲原理”时用清晰小节完整解释 |
| 8 | **低税注入与抗衰减策略** | 全局静态规则（零额外逐轮税、四宿主通用）为主；若要对抗超长会话衰减，仅在 `PostCompact` 或超长阈值触发单行重锚，**避免每轮 `UserPromptSubmit` 全量/高频注入导致缓存失效或输入 Token 净亏损** | `caveman` (`HONEST-NUMBERS.md`)、`i-have-adhd` (`always-on.mjs`)、Anthropic plugins | 核心规则放 `global.*.md`（`≤75L`），长会话仅靠现有压缩/恢复钩子轻量提醒 |

---

## 四、与本仓库现有 `§1 输出契约` 的差距分析

对照本仓库当前基线 [core/rules/global.zh-CN.md](../../core/rules/global.zh-CN.md#L5-L10)（40 行）、[core/rules/global.core.md](../../core/rules/global.core.md#L5-L10)（40 行）与 [core/hooks/lifecycle.js](../../core/hooks/lifecycle.js#L27-L34)（`[ReplyStatus]`，v5.0.0 起默认关闭）：

| 维度 | 本仓库现状（已做到） | 一手调研暴露的盲区（为何现实中仍会冗杂/抓不住重点） | 严重度 |
| :--- | :--- | :--- | :---: |
| **首屏结论与篇幅控制** | `§1.1` 要求超一屏给 2–4 行结论卡（`结论/本次做了什么/待拍板项`），简单任务 1–2 句 | **缺少“决策预算律”与“禁过程流水账”**。当任务改了 6 个文件但一切顺利时，AI 仍倾向按工作量把每步读文件、试错、改法全汇报一遍，导致回复轻易滑向超一屏 | **高** |
| **进度 / 进程一眼可见** | 无显式条款（仅 `§2.3` 管 `docs/STATUS.md` 持久化，以及可选 `[ReplyStatus]` 报上下文水位） | **缺少跨轮次进度重锚与固定状态槽**。多步骤/多轮任务中，用户常搞不清“总共几步、现在第几步、哪步卡住了”；且常出现用中性词（“已更新/已调整”）掩盖失败或风险 | **高** |
| **待拍板项 / 阻塞问题** | `§1.1` 在顶部写 `待拍板项`，`§1.4` 要求歧义一次问清、风险直接指出 | **没有“阻塞问题置底且其后无正文”约束**。顶部提了一句待拍板，下面又贴 40 行改动细节与验证日志，用户滑到底部时完全忘了要拍板（与 `attention-span` Issue #6 实测 0/6 完全吻合） | **高** |
| **去废话 / 去 AI 味** | 无负向黑名单 | **只说“简洁”没给禁令**，模型依然高频输出开场客套（“好的，我来帮你……”）、过程播报（“首先我查看了……接着我修改了……”）、复述总结（“综上所述……”）与结尾客套 | **中** |
| **通俗化表达** | `§1.3` 要求“复杂概念配一句大白话与实际影响” | 方向正确，但**缺“术语随手短注”与“先讲目的再讲机制”约束**；遇到代码/架构解释仍容易先堆实现细节，或把小术语也展开成一大段反而变啰嗦 | **中** |
| **承重底线与安全逃生舱** | `§1.3` 区分事实与推断不编造；`§4.1` 高危先报批；`§4.5` 漏测末尾注明 | **未显式区分“对话回复 vs 交付物（文档/代码/PR）”**，也未明确**用户要求“展开/详细讲”时单轮自动解除精简**，以及压缩时**否定词/数字/条件边界不可删**的底线 | **中** |
| **信息归拢与列表上限** | `§1.2` 对比/选型/排查强制表格或维度收拢 | **未限可见列表项数（如 ≤5 项分组）**，在多文件扫描、多问题排查时仍可能输出 15 条平铺条目造成视觉过载 | **低-中** |

---

## 五、面向 `boring-is-all-you-need` v5.1.0 的候选演进方案

约束前提（本仓库实查硬边界）：
1. [tests/memory.test.js](../../tests/memory.test.js#L35) 与 [core/evolve/gate.js](../../core/evolve/gate.js#L564-L572) 硬性规定 `global.core.md` 与 `global.zh-CN.md` **必须 `≤ 75` 行**（当前均为 40 行，有 35 行余量，但应严守极简原则，控制在 46–52 行以内）。
2. 本仓库四宿主统一（Claude Code / Antigravity / Codex / Pi Agent），演进不能只绑定单一宿主的专有特性（如仅限 Claude Code `output-styles`）。
3. 零 bloat、不增加无谓的常驻输入 Token 税（吸取 `caveman/HONEST-NUMBERS.md` 教训）。

### 方案 A（推荐基线）：零税精修 `§1 输出契约`（纯规则升级）

- **核心做法**：不新增任何 Hook 或常驻插件，仅将 `core/rules/global.zh-CN.md` 与 `core/rules/global.core.md` 的 `§1` 从 4 条精炼升级为 **6 条高信息密度条款**（净增约 +6~8 行，文件总长 ~46–48 行，远低于 75 行上限）：
  1. **结论先行与决策预算**：回复篇幅只随用户需拍板项、行动项与意外情况伸缩，不随工作量膨胀；常规顺畅任务 1–2 句汇报结果与验证，复杂/超一屏回复首行给结论卡，**按预期完成的中间过程不写流水账**。
  2. **进度与状态一眼可见**：多步或多轮任务每轮用 1 行重锚进度（`✅ 完成 / 🟡 进行中 / ⬜ 待办 / 🔴 阻塞或风险`）；用结果动词表好坏（“已修/失败/阻塞”而非笼统“已更新”）；单组列表超过 5 项时先分组或只列高优 Top 5。
  3. **信息归拢与阻塞置底**：对比/选型/排查用 Markdown 表格或维度收拢；**需要用户拍板或阻塞继续的问题放在回复最末（编号供直接回复数字），其后不再跟任何正文**，并在首行点出有待确认项。
  4. **通俗清晰与承重底线**：复杂概念按“先目的/影响、后机制”讲清，必要术语附 ≤5 字大白话括号标注；引用代码用 `path:line`；**精简只删废话，绝不删否定词、数字/阈值、适用边界与报错原文**，区分事实与推断。
  5. **零废话黑名单**：禁止清嗓开场（“好的/我来帮你/这是个好问题”）、复述用户原话、过程流水账（“首先我读了…接着我改了…”）、总结废话（“综上所述”）与客套收尾（“如有需要随时告诉我”）。
  6. **交付物与安全逃生舱**：上述精简仅约束对话回复；**高危/不可逆操作确认、安全警告、用户要求“展开/详细讲”、以及写入代码/文档/PR/记忆文件等交付物**时自动切回完整详尽表达，单轮后恢复。
- **改动面**：`core/rules/global.zh-CN.md`、`core/rules/global.core.md` + 同步更新 `README*.md` 说明。
- **优点**：零运行成本、零输入 Token 膨胀、零跨宿主兼容风险、立即覆盖全部 4 个宿主。
- **局限**：极长会话（30+ 轮）后纯系统规则仍可能出现轻度风格衰减。

---

### 方案 B（按需模式扩展）：方案 A + 2 个轻量按需 Skill / 风格预设

- **核心做法**：在方案 A 基础上，提供 2 个**零常驻开销、按需显式调用**的可选组件：
  - `rundown`（进度简报卡模板，借鉴 `attention-span/rundown.md`，用于复杂多代理/长任务里程碑汇报）；
  - `eli5`（受众校准深讲模板，借鉴 `DreambigOu/ELI5`，用户问“用大白话/给产品经理/给新手讲讲”时触发）。
  - 可选配合 CLI `--style default|terse|rundown`（类似现有 `--rules en|zh-CN|<path>`）。
- **改动面**：方案 A + 新增可选规则/Skill 模板与 `adapters/installer.js` 参数路由 + 对应单测。
- **优点**：把“默认极简清晰”与“深度通俗解释”彻底解耦，避免两者互相污染默认回复。
- **局限**：增加配置表面积与文档维护成本，需警惕违背本仓库 `§3.2`“不加未要求的配置项”原则。

---

### 方案 C（工程闭环）：方案 A + 压缩后单行重锚 + 确定性输出风格 Eval

- **核心做法**：在方案 A 基础上，补充两项极轻量的工程护栏：
  1. **低频抗衰减（零逐轮税）**：绝不做 `caveman` 式的每轮 `UserPromptSubmit` 注入，仅在已有 `PostCompact` 恢复消息中附带一句 15 字提醒（`保持§1精简、进度重锚与阻塞置底`），零额外 Hook、近乎零 Token 成本。
  2. **确定性风格回归 Eval**：借鉴 `alexgreensh/attention-span/benchmarks/blocking/` 的无 Judge 确定性检查思路，在 `evals/` 增加输出契约检查（检验：首行非客套开场、阻塞提问位于末段且后无正文、禁用套话零命中、承重否定词与报错原文完整保留），纳入 `npm run eval:live` 或独立轻量脚本验证。
- **改动面**：方案 A + `core/hooks/lifecycle.js`（PostCompact 1 行）+ `evals/` 风格检查模块与单测。
- **优点**：既避免逐轮注入的 Token 税，又解决了长会话压缩后的风格遗忘，并用真实数据验证新 `§1` 确实有效而非“玄学改 Prompt”。
- **局限**：改动涉及 `lifecycle.js` 与 `evals/`，工作量高于方案 A。

---

### 候选方案对比与推荐路径

| 维度 | 方案 A（纯精修 `§1`） | 方案 B（A + 按需预设/Skill） | 方案 C（A + 压缩重锚 + 确定性 Eval） |
| :--- | :--- | :--- | :--- |
| **改动面** | 极小（仅 2 个规则文件） | 中（规则 + 模板 + CLI 选项） | 小-中（规则 + 1 行 Hook + Eval 脚本） |
| **常驻 Token 增量** | 极低（约 +120~180 tok） | 极低（按需加载） | 极低（无逐轮注入税） |
| **四宿主一致性** | 100% 原生同步 | 需维护多宿主 Skill/CLI 分发 | 100% 原生同步 |
| **长会话抗衰减** | 中 | 中 | 高（压缩后自动重锚） |
| **可量化验证** | 人工体感 | 人工体感 | 确定性脚本可回归 |
| **推荐度** | **首选第一步（v5.1.0 核心）** | 视后续需求再拆独立小版本 | **推荐与 A 合并落地（轻量闭环）** |

> **建议拍板路径**：优先实施 **方案 A**（把 `§1` 磨到极致，保持 46–48 行零冗余），并顺手把 **方案 C 中的“压缩后单行提醒 + 阻塞置底/去套话确定性检查”** 作为可选加固项；暂不引入方案 B 的额外配置开关，守住 `boring-is-all-you-need`“克制、零 bloat、无多余抽象”的产品底色。
