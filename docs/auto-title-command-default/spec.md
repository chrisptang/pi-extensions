# Auto-title 默认生成命令

## 一、需求

将 `/auto-title` 的主操作改为立即生成标题，省去 `generate` 子命令。状态查询迁移到 `/auto-title status`，保留现有通知内容与版式。删除 `generate` 和 `now`，不保留兼容别名。此次只调整命令契约及其必要测试、文档，不改变后台自动命名和标题生成算法。

### 范围与验收标准

| 输入 | 结果 |
| --- | --- |
| `/auto-title`（含仅空白参数） | 立即使用现有生成链路；成功后覆盖当前标题，即使会话已有名称或自动命名被禁用。 |
| `/auto-title status` | 显示原有状态通知，不调用模型，不改变标题或命名状态。 |
| `/auto-title set <name>` | 保留手动设置；名称可含空格，沿用首尾去空白规则。 |
| `/auto-title generate`、`/auto-title now` | 拒绝并提示有效用法，不生成、不修改标题。 |
| 未知参数、`status` 后附加参数、缺少名称的 `set` | 拒绝并提示有效用法，不生成、不修改标题。 |
| 参数补全 | 只提供 `status`、`set`；按前缀过滤，不提示旧命令。 |

**非目标：**不新增菜单、设置项、依赖、配置迁移或生成算法；不修改自动命名触发轮次、已有名称保护、模型解析、上下文裁剪、提示词优先级及标题清理。无数据库或 HTTP/Dubbo 接口变更，不查询业务数据库，不执行发布或推送。

### 澄清决策记录

- D1. 默认操作与状态查询 → 用户确认无参数生成、`status` 承接旧默认行为。
- D2. `now` 别名 → 用户选择“确认，同时移除 now”；与 `generate` 一起删除。
- D3. 状态展示 → 用户选择“沿用现有通知”；字段与版式保持，仅更新 Usage。
- D4. 测试适配 → 本项目为 TypeScript Pi 扩展，无业务数据库；使用仓库现有会话数据和真实 Pi 运行时集成验证，不引入 Java/MySQL 测试（已在需求确认时说明）。
- D5. 实现方案（AI 决策）→ 在现有 `registerCommand` 内改路由并增加补全，复用生成函数；不提取命令框架或新建 UI。
- D6. 执行模式（AI 决策）→ 生成和 `set` 保留直接操作能力，TUI/RPC 继续通过通知反馈；`status` 仅支持 TUI/RPC，在 print/JSON 中抛出明确错误，由 Pi 标准扩展错误通道报告，避免通知静默无效。无效命令在 TUI/RPC 通知用法，在 print/JSON 抛出用法错误。
- D7. 异步生命周期（AI 决策）→ 手动生成复用已有 `inFlightController`，传入 signal；会话替换、关闭及后续手动命名时终止在途生成，等待后检查中止再写标题，防止旧请求写入新会话。只接通已有取消机制，不新增任务管理器。
- D8. 发布记录（AI 决策）→ 新增独立 Changeset，记录旧命令到新命令的迁移；当前包处于 0.x，使用 minor 记录不兼容命令变化，不直接修改版本或发布。

G1、G2 已确认。G3：用户以“实施呗”明确批准本文件，开始实施。无待定业务规则。

## 二、设计

### UI/UX

沿用现有 `ctx.ui.notify`，不引入自定义组件、选择器或确认弹窗。成功、无上下文、模型不可用及生成失败仍使用现有通知。

用户选定的状态线框图：

```text
Auto-Title Status:
  • Current title: <当前标题>
  • Configured model: <配置模型>
  • Trigger turn: <阈值> (Current user turns: <轮数>)
  • Enabled: <开关>

Usage:
  /auto-title             - Generate a title now
  /auto-title status      - Show status
  /auto-title set <name>  - Set session title
```

生成交互：`/auto-title` → 现有模型请求 → 成功通知并更新标题；无模型/无上下文/空结果或异常 → 原有错误或警告，标题不变。会话切换或关闭 → 请求中止，不发布过期结果。

### 核心链路图

```mermaid
flowchart TD
    A[收到 auto-title 命令] --> B[trim 参数]
    B -->|空参数| C[加载现有设置并解析模型]
    B -->|精确 status| S{TUI 或 RPC?}
    B -->|set 加非空名称| M[中止在途生成并设置名称]
    B -->|generate / now / 未知 / 多余参数 / 缺少名称| U[通知用法或抛出用法错误]
    S -->|是| V[读取状态并显示现有通知]
    S -->|否| E[抛出模式不支持错误]
    C --> D{模型可用?}
    D -->|否| F[沿用模型不可用反馈]
    D -->|是| G{存在有效会话上下文?}
    G -->|否| H[沿用无上下文反馈]
    G -->|是| I[复用控制器并请求生成]
    I --> J{请求被中止?}
    J -->|是| K[释放请求引用且不写入]
    J -->|否| L{有清理后的标题?}
    L -->|否或请求失败| N[沿用失败反馈且保留原标题]
    L -->|是| O[覆盖标题并标记已命名]
    O --> P[沿用成功通知]
```

### 模块交互图

```mermaid
sequenceDiagram
    actor User as 用户
    participant Pi as Pi 命令分发
    participant Cmd as auto-title.ts
    participant Gen as generator.ts（不修改）
    participant Registry as ModelRegistry
    participant Session as Pi 会话
    User->>Pi: /auto-title
    Pi->>Cmd: handler("", ctx)
    Cmd->>Cmd: 加载设置、解析模型、构造上下文
    Cmd->>Gen: generateSessionTitle({...原有参数, signal})
    Gen->>Registry: complete(model, context, options)
    Registry-->>Gen: 模型结果或失败
    Gen-->>Cmd: 标题或 undefined
    alt 请求中止
        Cmd-->>Pi: 不写入结果
    else 生成成功
        Cmd->>Session: setSessionName(title)
        Cmd-->>User: 现有成功通知（TUI/RPC）
    else 无有效标题
        Cmd-->>User: 现有失败通知（TUI/RPC）
    end
```

### 代码与接口

| 文件 | 变更 |
| --- | --- |
| `packages/pi-auto-title/src/auto-title.ts` | 修改 `autoTitle()` 的命令注册：无参生成、精确 `status`、删除旧别名、拒绝无效参数、补全 `status`/`set`；手动生成接通现有取消机制。 |
| `packages/pi-auto-title/test/auto-title.test.ts` | 更新原有按需生成测试为无参数；补充精确路由、失败和生命周期的必要定向测试，复用已有夹具。 |
| `packages/pi-auto-title/test/command-runtime.test.ts`（新增） | 主 session 编写真实 Pi 加载、会话与命令分发集成测试，使用 Pi 自带 faux 模型，不访问网络。 |
| `packages/pi-auto-title/README.md` | 更新命令表、重新生成示例、移除别名说明及执行模式；保留标题、徽章和现有章节。 |
| `.changeset/auto-title-command-default.md`（新增） | minor 变更及迁移说明，仅涉及 `@chrisptang/pi-auto-title`。 |
| `docs/auto-title-command-default/spec.md` | 本规格及最终验收证据。 |

不修改导出、manifest、workspaces、锁文件、根测试支持或共享配置。无新公共 TypeScript 接口。补全使用 Pi 的 `getArgumentCompletions(prefix)`，返回匹配的 `{ value, label }[]` 或 `null`；不补全用户标题。

路由按 `args.trim()` 判断：空字符串进入生成；`status` 精确匹配；`set ` 后提取非空名称；其它输入走用法错误。`set` 名称是完整剩余字符串，不将名称内空格当多余参数。未知输入不得再落入状态显示。

手动生成在模型和上下文检查成功后创建控制器，取消前一在途生成，复用 `state.inFlightController`；在 `finally` 中仅清理自己仍持有的引用。生成调用传入 `signal`，在唯一异步生成返回后先检查中止。`session_start` 与 `session_shutdown` 沿用已有 abort；有效 `set` 也先 abort。无新组件，组件 disposal 不适用；不新增取消键或 TUI 任务。

### 适用 MUST 与验证方式

| 触及区域 | MUST | 验证方法 |
| --- | --- | --- |
| 命令公共契约 | 文档化有效路由及模式、补全已知值、拒绝未知/多余参数；显式记录已批准的不兼容迁移。 | Test：T1–T5、T9；Review：README、Changeset 与路由对照。 |
| 非交互模式 | 不调用 TUI-only API，不依赖 print/JSON 中无效通知作为状态结果。 | Test：T9；Review：模式判断和标准错误通道。 |
| 异步命令与生命周期 | 会话关闭/替换释放任务；await 后不向过期会话发布结果。 | Test：T8；Review：signal、await、finally、reset/shutdown。 |
| 文档与发布记录 | 保留 README 结构，更新行为测试，独立 Changeset，不发布。 | Review：README fenced-code-aware 标题审计、变更范围；Validator：`npm run check`；Test：`npm test`。 |
| 设置读取 | 保留现有路径、信任检查和读取优先级，不新增写入。 | Review：与 `docs/extension-settings.md` 对照，无设置代码或保存路径变更；现有设置测试回归。 |

指南：`docs/extension-conventions.md`、`docs/extension-settings.md`、`docs/readme-conventions.md`。无需扩展到未改动区域的全面迁移。此次不修改运行时入口或发布内容配置，因此不要求打包检查；真实 Jiti 加载由集成测试覆盖。

## 三、开发任务

| 编号 | 任务描述 | 涉及文件 | 依赖 | 分组 |
| --- | --- | --- | --- | --- |
| A1 | 按上述路由表修改命令处理和补全，更新状态 Usage，保留生成算法及现有通知，接通手动生成取消。 | `src/auto-title.ts` | G3 | A：builder |
| A2 | 更新已有生成测试，覆盖必要路由、只读状态、失败和生命周期边界；更新 README 的有效路由和模式。 | `test/auto-title.test.ts`、`README.md` | A1 | A：builder，同组串行 |
| B1 | 添加命令破坏性迁移的 minor Changeset；旧 generate/now 改用无参，旧无参状态改用 status。 | `.changeset/auto-title-command-default.md` | G3 | B：builder，与 A 并行 |
| C1 | 编写并运行真实 Pi 命令集成测试；审查 A/B diff，完成全仓检查和测试。 | `test/command-runtime.test.ts`、本规格验收证据 | A、B 完成 | 主 session |
| C2 | 逐项附证据并勾选验收清单，全部通过后提交本需求文件，不推送、不发布。 | 本规格与已审查变更 | C1 | 主 session |

A 中相对路径均位于 `packages/pi-auto-title/`。A、B 文件所有权不交叉且无相互调用，主 session 不与 A 并发修改同一测试文件。

## 四、测试计划

真实 Pi 集成方式复用 `packages/pi-goal/test/goal-runtime-smoke.mjs:22–158`：隔离临时 agent/workspace，加载 `src/index.ts`，使用 `ModelRuntime`、faux provider、真实 `SessionManager` 和 `createAgentSession`，通过 `session.prompt()` 分发命令。测试不依赖纯 Mock handler 调用；原有定向测试用于便捷覆盖边界。每个 Vitest 测试不超过 5,000ms，若加载过慢则拆分或同步，不提高超时。

会话数据来源为现有 `packages/pi-auto-title/test/auto-title.test.ts`（探查 B 已核对）：用户 `Optimize web performance` → 标题 `Web Perf Optimization`；已有名称 `Manual User Name`；两轮数据库连接池会话 → `Database Pool Refactor`。这些仅作测试夹具，不写入业务默认值。拒绝命令和故障场景是在同一夹具上施加输入/环境条件，不虚构数据库数据。

| 编号 | 测试场景 | 前置条件 | 操作步骤 | 预期结果 | 测试数据 |
| --- | --- | --- | --- | --- | --- |
| T1 | 无参重新生成 | 已有用户上下文和标题 | 通过 Pi 命令入口执行 `/auto-title`；覆盖空白参数等价类 | 调用一次生成，覆盖原标题 | 现有 web performance 会话和标题 |
| T2 | 状态只读 | 有/无标题，有会话上下文 | 执行 `/auto-title status` | 原有字段与版式，Usage 更新；模型调用数、标题及状态不变 | 同 T1，空标题分支复用空会话 |
| T3 | 删除旧别名 | 已有标题 | 分别执行 generate、now | 提示有效用法，模型调用数为零，标题不变 | 同 T1 |
| T4 | 无效参数 | 已有标题 | 执行未知值、status extra、set、set 加空白 | 用法错误，不显示状态、不修改标题 | 同 T1 |
| T5 | 手动设置保留 | 已有会话 | 执行 set，名称包含空格 | 以完整名称写入，无模型请求 | `Manual User Name` |
| T6 | 生成失败与前置检查 | 有效会话夹具分别缺少可用模型、缺少上下文、模型空结果/抛错 | 执行无参命令 | 原标题保留；TUI/RPC 继续现有错误/警告 | 现有会话；环境条件注入，不新增业务数据 |
| T7 | 自动命名不变 | 原有一/两轮会话、已有名称、enabled=false | 运行原有生命周期测试；验证禁用自动命名仍可显式生成 | 原有触发、静默与名称保护保持 | 现有 database/gray rollout 夹具 |
| T8 | 在途生成生命周期 | 使用可控制完成时机的模型请求 | 依次验证替换会话、shutdown、后续 set | signal 中止，旧结果不改名、不发送过期通知，引用释放 | 同 T1；使用握手/gate，不使用固定睡眠 |
| T9 | 模式与补全 | TUI/RPC/print/JSON 上下文 | 验证 status、无效命令的可观察通知/错误；验证生成/set 的直接效果；读取补全 | TUI/RPC 使用通知；print/JSON status/无效输入通过标准错误通道报告；补全仅 status/set 并前缀过滤 | 同 T1 |
| T10 | 仓库回归与文档 | 最终 diff | 运行下列检查并审查文档 | 检查和测试通过，无越界修改 | 不需要外部数据 |

命令：

```bash
# 定向验证（已有 Kit 构建就绪；不与根检查并发）
node ./node_modules/vitest/vitest.mjs run packages/pi-auto-title/test/auto-title.test.ts packages/pi-auto-title/test/command-runtime.test.ts
# 最终强制门禁，串行运行
npm run check
npm test
```

必要运行时 smoke 由真实 Jiti/session 集成测试完成；不发真实模型请求。测试失败不跳过、不注释；需分析并按流程与用户确认处理。

## 五、验收清单

- [ ] 无参数生成并覆盖已有标题，空白参数等价（T1）。
- [ ] status 沿用选定通知，所有字段及更新后的 Usage 正确，纯只读（T2）。
- [ ] generate 和 now 已删除，均不会生成（T3）。
- [ ] 未知/多余参数和空名称被拒绝（T4）。
- [ ] set 保留空格名称，不调用模型（T5）。
- [ ] 无模型、无上下文及生成失败保留原标题（T6）。
- [ ] 后台自动命名、设置和模型规则不变，手动生成不受 enabled 限制（T7）。
- [ ] 会话替换、关闭和后续手动设置中止请求，过期结果不写入（T8）。
- [ ] TUI/RPC 与 print/JSON 各自结果/拒绝可观察，补全不含旧命令（T9）。
- [ ] 真实 Pi Jiti 加载、SessionManager 和命令分发集成测试通过（T1–T5、T9）。
- [ ] README、Changeset、取消及设置读写审计与最终 diff 一致；不新增设置写入（T10）。
- [ ] `npm run check`、`npm test` 通过，记录证据后提交（T10）。

### 验收证据

- 用户以“实施呗”批准 G3；A1/A2/B1 已完成，主 session 已审查授权文件 diff 并独立复验。
- 定向命令测试：`node ./node_modules/vitest/vitest.mjs run packages/pi-auto-title/test/auto-title.test.ts packages/pi-auto-title/test/command-runtime.test.ts`，2 个文件、85 个测试通过（80 个定向用例 + 5 个真实 Pi 运行时用例）。
- `npm --workspace @chrisptang/pi-auto-title run typecheck` 与三个变更 TypeScript 文件的 Biome 检查通过。
- `npm run check` 退出码 0：构建、Biome、包边界与全工作区类型检查通过；已有 `packages/pi-analytics/src/collector.ts:100` optional-chain 警告，不属本次修改。
- 普通环境 `npm test` 退出码 1：420 个测试文件中 419 通过；4,866 个测试中 4,865 通过。唯一失败在 `packages/pi-starship/test/skill.test.ts:65`，其真实资源加载读到了用户全局两个名为 `pptx` 的技能，产生 `name "pptx" collision` 诊断。两个路径均存在：`~/.agents/skills/pptx/SKILL.md` 和 `~/.agents/skills/synced/01d75016-fe5a-4006-a846-1b238de148df_a68e6cb7-75ee-4e8b-a897-84408bbeeeac/pptx/SKILL.md`。
- 未修改、删除或跳过失败测试，也未更改用户技能文件。等待用户确认隔离环境复验或保留未提交改动；G4 尚未通过，不提交。
