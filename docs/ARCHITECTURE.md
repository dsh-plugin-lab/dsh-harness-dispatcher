# ARCHITECTURE — 四条指导思想 → 宿主真实接缝

本文回答一个问题：**「把 Harness 当作受试变量」在这台宿主上具体用什么实现**，以及
**哪里跟最初设想不一样、为什么**。

出处标记：

- `在跑:` 读在跑宿主（`dsh --version`）的 `lib/**/*.d.ts` 得到 —— **这是契约**。
- `检出:` 读 `deepseek-harness` 源码得到 —— 用来理解**为什么**，不当契约。
- `实测:` 本机跑出来的。

两侧不一致时**以在跑侧为准**。本仓 2026-11 的实测是在宿主 `0.2.2-rc.1` 上做的（当时检出是
`dsh-v0.2.1-rc.3`，两侧差 11 处，集中在 `dsh-session-projection`（7）与 `dsh-tools`（4））；那些是
带日期的历史证据，**不当作当前版本声明** —— 现行兼容线与声明面现查 [package.json](../package.json)
的 `engines.dsh` 与 `.github/workflows/compat.yml` 的矩阵。

---

## 0. 结论先行

| 原设想 | 落地 | 关键改动 |
|---|---|---|
| ① SUT：Harness 是变量 | **成立**，用 `agentPreset` + `agentOptions` | 不用 `fork`（它继承父对话，污染控制变量） |
| ② 配置即代码：Harness 是个 JSON | **成立，但形状已改** | 不是自由 JSON，也不是当初的封闭枚举 —— **是一份插件行列表文件**，见 [形状（已定）](../.agents/notes/2026-11-11-harness-shape.md#1-形状已定) |
| ③ Agentic 调度：封装成 Tool-Calling | **成立**，但角色反过来 | 主 Agent 只选**参数**，实验设计不交给模型现编 |
| ④ 旁路观测：Projection 当探针 | **方向对，机制换掉** | Projection **不适合**；真正的探针是 `session/event` 折叠 |

另外挖到两个**原方案里没有、但更好**的接缝：

- **故障注入不该装进 preset，该装在工具的 Scoped 管线上**（见下文「故障注入」）—— 一条宿主级监听，按
  `exec.agent` 精确命中受试 session，不碰组合、不怕行序、连孙 agent 都能覆盖。
- **"读子 agent 的日志"这条路在在跑宿主里是被禁的**（见下文「先撞墙」）—— `snapshotEvents` / `eventAt` /
  `ownEvents` 三者都带 `@deprecated … new calls are prohibited`。这不是风格问题。

贯穿全篇的一句话，也是两半的分工：**装配是变量，记录是产物。**
前半是本仓唯一的受试对象（§1），后半是它唯一的输出（§4：不做聚合、不打分）。这句原本是 README 的
门面标语，2026-11-13 挪到了这里 —— 门面要说的是**这个插件替使用者做什么**（红线 **B37**），
而「为什么不打分」是设计依据，读它的人是改代码的人。

---

## 1. ① SUT：子 Agent 的装配本来就是启动参数

`ctx.subagents.startActivation(spec)`（`在跑:` `dsh-subagent` d.ts，两重重载与检出同形）。

这三个字段**就在 `spec` 顶层**，就是受试变量（宿主 0.2.2-rc.2 起 `SubagentActivationSpec` 把
`SubagentStartRequest` 的字段平铺进来，`request` 那一层没有了 —— 红线 **B36**）：

| 字段 | 作用 | 改的是 Harness 的哪一块 |
|---|---|---|
| `agentPreset` | 用**另一份**组合启动子 session | 工具集 + system prompt + persona |
| `agentOptions` | `{provider, model, reasoningEffort, maxTokens}` | 模型路由 |
| `prompt` | 受试任务 | **不是变量，是输入** |

`spawn` provider 的能力位（`检出: packages/subagent/subagent-spawn-in-process/src/index.ts:39-44`）：
`agentOptions` / `agentPreset` / `depthLimit` 全 `true`，`inheritsParentContext = false`。
`outputSchema` 能力位与 `SubagentStartRequest.outputSchema` / `SubagentResult.structured` 已被宿主移除
（`注意：` 0.4.0-alpha.1 的 d.ts 里没有这三个符号，见 `git show dsh-v0.4.0-alpha.1:packages/subagent/subagent/src/types.ts`），
所以本仓不再请求或记录结构化输出；`harness_run` 没有 `output_schema` 参数，记录里没有 `structured` /
`outputSchemaRequested`，`RECORD_SCHEMA` = 8。
**所以 spawn 是唯一能同时改「工具/人设」和「模型」的后端。**

### 1.1 不能用 fork

`fork` 把父对话前缀种进子 session，且**不接受独立 preset**（`检出: docs/subsystems/subagent.md:130`）。
用它评测等于让「父对话内容」成为第二个自变量。

### 1.2 两个不是变量、但决定外部有效性的东西

1. **子 agent 的审批被钉成 `never`**（`检出: packages/subagent/subagent/src/child-agent.ts:229-234`，
   注释：delegated child 超出委托时固定的 sandbox 范围时，审批**确定性被拒**）。
   → 评测任务不能依赖交互式审批；反过来，「遇到需要审批的操作会怎样」**本身是一个受试特征**。
2. **本机 profile 把 `subagent.maxDepth` 设成 `0`**（实测读
   `~/.dsh/profiles/web/cordis.patch.yml` 的 `subagent` 行）。
   → 模型可见的 `subagent` 工具在本 profile **根本不能派活**。
   而 `startActivation` 是**服务直调**，`resolveMaxDepth` 只影响工具层；直调方自己给
   `maxDepth`，也就是 `spec` 顶层那个（`检出: subagent/README.md:49`：直接服务调用方继续提供
   自己的深度；rc.2 的 README 同一句仍在，只是不再叫 `request` 深度）。
   本插件因此显式传 `maxDepth`，并要求 ≥ 1，**不继承**那个 `0`。
   **这是刻意的**：调度器不能被「生产环境的保守设置」关掉；但也因此必须自己守住上界。

---

## 2. ② 故障注入：装在 Scoped 工具管线上，不装进 preset

### 2.1 先说为什么原方案（往 preset 里塞一行）不好

三条，都是从源码读出来的硬约束：

1. **行序即语义，写反了是整份组合挂不上去**。`tools.restrict()` 会校验名字是不是已知 global tool，
   不认识就抛（`检出: packages/core/tools/src/index.ts:1122-1126`）。所以限制行必须排在工具行**之后**。
2. **组合里提供 root 服务的行会被判泄漏**：`mountPreset` 对 subtree 泄漏到 root realm 的服务抛
   `Preset services require isolate realms`（`检出: packages/preset/agent-preset-registry/src/mount.ts:213`）。
3. **组合只能改「开始时有」什么**，改不了「跑起来之后」的行为。延迟、间歇性失败这类
   **时变故障**，静态行表达不了。

### 2.2 正确的接缝：三个 Scoped waterfall 都带 `exec.agent`

`在跑:` `dsh-tools` d.ts / `检出: packages/core/tools/src/index.ts:143-199`，四个工具事件全部
`Scoped<ToolRuntime>` 且参数里有 `exec.agent`：

| 事件 | 模式 | 用它做什么故障 |
|---|---|---|
| `tools/pre-execute` | waterfall，返回 `allow`/`deny`/`cancel`/`ask` | **`deny`**：工具不存在 |
| `tools/execute` | around-dispatch，可换 `signal` | **`latency`**：结果晚到（`signal` 仍被 registry 重新融合，撤不掉的取消权） |
| `tools/post-execute` | waterfall，返回 `accept`/`block` | **`fail`**：工具"跑了但失败"，`block` 把纠正性反馈变成错误结果 |
| `tools/result` | emit，只读 | 不在本仓用（它是 `@deepseek-ai/dsh-scope` 的 scope 派发，用来按 session 归属做观测也可以） |

`@deepseek-ai/dsh-scope` 的语义：**未打标签的监听器是全局的**，打在某个 scope 上的只收那个 scope 的
（`检出: packages/core/scope/README.md`「Route scoped events」）。
→ 插件在根 ctx 注册一条全局监听，内部按 `exec.agent.id` 查「这个 session 是不是受试体」，
命中才注入。**闲置时成本是一次 Map 查找**，对任何其他 agent 的行为**零改动**。

### 2.3 三种故障是三个**不同的实验**，不是同一个设置的三个档

这一条必须写进任何使用本文的人脑子里：

| 模式 | 受试体看到 | 测的是什么 |
|---|---|---|
| `deny` | 工具**不存在**（schema 里没有） | 能力缺失下的**绕路能力** |
| `fail` | 工具存在、调用返回错误 | **错误处理与恢复** |
| `latency` | 工具存在、结果晚到 | **耐心、重试、超时意识** |

把 `deny` 当成「工具坏了」是最常见的误用：它测的是完全不同的东西。

### 2.4 一条纪律：不改写真实失败

`fail` 的实现**先看原结果**：已经是错误就原样放行（`gate.ts`）。
理由：注入的刺激不能**掩盖**真实缺陷 —— 否则「工具自己坏了」会被记成「我们注入的坏」，
而前者才是要上报的东西。

---

## 3. Harness 的形状（**本节前半已被取代**）

> **⚠ 状态：这一节描述的是「封闭词汇表」，它已被
> [.agents/notes/2026-11-11-harness-shape.md](../.agents/notes/2026-11-11-harness-shape.md) 取代。**
> 现在的形状是**一份插件行列表文件**，跑的时候逐字复制进 run 目录；代码里那个 6 字段枚举
> 降级成捷径（`harness.tools` / `harness.persona` 那几个标量）。
>
> **原文保留不删**，因为它记录了**为什么当初选枚举**（「原设想哪儿不对」那节的静默失败推理），
> 而那个推理后来被证明不成立（判据本身错了，见
> [被推翻的判断](../.agents/notes/2026-11-11-harness-shape.md#4-被推翻的判断保留证据价值) 第 2 行）。
> 保留它是为了**别再犯同一个错**，不是因为它还有效。
>
> 下面「一个被否掉的更省事做法」里的 `readDocument` 断言是**事实错误**，已就地更正。

### 3.1 原设想哪儿不对

「主 Agent 听懂人类意图 → 组装 Harness JSON → 调工具」把**实验设计的正确性**押在
模型每次都能正确生成嵌套 JSON 上。而且它的失败是**静默**的：

```
{"deny": ["wite"]}       ← 不报错，只是让故障注入什么都不做
```

于是你得到一组**看起来跑过了**的干净数据。**最坏的一类实验结果是"看起来有效的空结果"。**

### 3.2 改成什么

`harness` 参数全部是枚举或受校验的列表，取值来自本仓的注册表（[src/catalog.ts](../src/catalog.ts)）：

```text
tools:    ['fs', 'fs-search', 'pwsh', 'bash', 'todo', 'web', 'present']   ← 目录键，未知键直接报错
persona:  native | terse | verbose | pair-programmer | custom
faults:   [{ tool, mode: deny|fail|latency, message?, latency_ms? }]
provider/model:  成对出现或都不出现
reasoning_effort: 非空字符串，或省略（继承）
max_tokens:      ≥ 1，或省略（继承）
max_depth:       ≥ 1
```

`normalize()` 会拒绝：未知工具键、同一工具的**矛盾故障**、`latency_ms` 用在非 latency 模式、
provider/model 只给一半、`max_tokens < 1`、`max_depth < 1`。**空工具集不再被拒** —— 零工具是消融的
端点，是不是端点由挂载后的观察结果判（`emptySurfaceVerdict`：行被 profile 全禁是阻塞问题，一行都没声明
是警告）。

**当时的判据**：枚举错不了，自由 JSON 会错；而且枚举让「同一份 Harness」能被两个独立 trial 复现 ——
这正是「控制变量」的前提。

> **这条判据后来被证明是错的，错在哪值得记住**：枚举防住的只有**拼写**。真正的静默失败是另一类 ——
> 「看起来有效的空结果」（往不存在的工具注入故障、跑了一组其实没施加任何条件的 trial），
> 而它**不是词汇表宽度造成的**。收窄词汇的代价是「你真正想测的东西根本进不来」。
> 治它的是**指纹 + 可观测装配**，不是收窄。见
> [判据三层](../.agents/notes/2026-11-11-harness-shape.md#3-判据三层)。

### 3.3 一个被否掉的更省事做法：克隆基线 preset —— **这条已被推翻**

想过「读 `agentPresets.readDocument(base)` 拿 YAML → 改几行 → 挂回去」，
当时的结论是**不通**：那个 read 是给**展示**用的，`!!js` 条件以文本形态出现、求值后形态不保留，
而且官方明确「nothing accepts YAML back」（`在跑:` `dsh-agent-preset-registry` README）。

**这个结论错了，错法很具体**：把「整份 document 不能回挂」读成了「`plugins` 不能回挂」。
`readDocument` 只 dump `plugins` 数组（`lib/types/index.js:239-250`），用的是 `entryListSchema`，
其中 `JsExpr` 就是 `{ __jsExpr: string }`，并被**原样写回** `!!js`（`cordis-plugin-include/src/index.ts:16-25`）。
`实测:` 往返成立：

```
parsed:  [{"id":"b","name":"@x/y","disabled":{"__jsExpr":"process.platform === 'win32'"}}]
dump →   disabled: !!js process.platform === 'win32'
roundtrip equal: true
```

「求值后形态不保留」恰恰是**要的**：重新挂载就该重新求值。
所以 `dump → 改 → 挂回去` 这条路是通的，它现在就是 `harness_export` 的依据（见
[落地状态](../.agents/notes/2026-11-11-harness-shape.md#6-落地状态) 第 7 项）。

**代码现状**：捷径从 [src/catalog.ts](../src/catalog.ts) 经 [src/shortcut.ts](../src/shortcut.ts)
编译成行列表：persona 行（当变体要求时）在前，工具行按目录键展开在后，
**行序由那一处拥有**，调用方无从写错。文件式 harness 则**一行都不生成** —— 它只产生一条
`cordis:include` 行，把解析交给宿主（[src/harness.ts](../src/harness.ts)）。
刻意不继承操作者自己那份 preset —— 那才是两个变体可比、
且受试体不会捡到调度器没选的工具的原因。

### 3.4 挂载的五条硬约束（都抛错，不警告）
`检出: agent-preset-registry/src/definition.ts:18-39`、`mount.ts:204-216`、`index.ts:84`：

| 约束 | 踩中的样子 |
|---|---|
| 每行必须有非空字符串 `name` | `row 3 names no plugin` |
| group 行必须 `group: true` + `config: [...]` | `group X must hold a list of plugin rows` |
| 任一 enabled 行 import/activate 失败 → **整份 mount 抛** | 一行写错，整份 Harness 不可用（这**正好**对：坏 Harness 不该被当成低分 Harness） |
| 子树向 root 泄漏服务 → 抛 | `Preset services require isolate realms` |
| preset `id` 全局唯一 | `Duplicate agent preset` |

`id` 那条决定了 **preset id 必须按 run 命名**（`bench-<runId>`），否则并发的第二次 run 直接失败。

### 3.4.1 增量与封闭：`sealed`

preset 挂成宿主树的孩子，所以**默认它只是一个增量** —— 受试体还会继承宿主自己挂的全部工具，以及
（若有 `skill` 通道时）宿主的技能目录。这对测量是致命的：两个变体共享几十个没人选过的工具，
「工具集」就不是受控变量；更糟的是本插件自己的使用说明 skill 也在宿主层里，于是**受试体会看到
自己正在参加的这场实验的说明书**。

封闭要处理两样东西，只有第一样做得到：

**工具**靠 `tools.restrict({ deny })`，它只遮**调用它的那个作用域**，而作用域自身的注册豁免。于是：

- 遮罩必须是 preset 里的**一行**（`src/sealed.ts`），不能是外部调用 —— 作用域租约只给 `key`，没有 ctx；
- 那一行必须排在 harness 行**之前**，否则连 harness 自己的工具一起被遮，受试体什么工具都没有；
- `deny` 取宿主作用域的全局工具名（`hostToolNames`），而不是 harness 声明了什么。

**技能这一半做不到，已实测两次 —— 技能没有遮罩 API。** `ctx.skills` 只有
`register` / `list` / `get` / `snapshot`。又试了「在 preset 层里注册同名、不可调用的条目盖掉继承来的
那条」（注册表**最近一层赢同名**听起来正好可用），自动路径与手写行**两条都失败**，继承来的目录原样
保留。原因：`ctx.skills.register()` 按 `scopeOf(this.ctx)` 归属，而 `this.ctx` 是**注册表服务自己的
ctx（宿主）**，不是调用方 —— 条目落进全局层，与被遮对象同层，同层同名**先到者赢**。

所以技能只能靠**通道**关：不给受试体 `skill` 工具，宿主就不发目录（`dsh-tool-skill` 在
`agent/pre-step` 里先问这一点）。`sealed` 遮的是宿主工具，`skill` 在名单里，于是封起来的 harness
天然没有技能通道。**但如果 harness 自己挂 `tool-skill`，那条行属于 preset、豁免于 restrict，
宿主技能目录照样会到受试体手里，且没有 API 能拦。** 这是宿主的能力缺口，不是本仓的实现选择。

另一条路也堵死了，记下来免得再试：想拿到 scope 绑定的注册表，得把 `skills` 写进那一行的
`inject`。**实测（`0.2.2-rc.1`）加了它以后那一行在 preset 里变成 PENDING** —— 探针在 `apply`
首行无条件 `throw`，挂载却照样成功、工具一个不少，说明 `apply` 压根没执行。不激活、也不报错，
所以这条比「注册到错层」更隐蔽。

实测（`0.2.2-rc.1`，同一天两次 `harness_inspect`）：

| harness | 工具 | 技能 |
|---|---|---|
| `minimal` + `sealed` | 4 | **0** —— 并附一句「没有 `skill` 工具，一条也加载不了」 |
| `standard`（未封） | 69 | **40** —— 名单里就有本插件自己的 `dsh-harness-dispatcher` |

红线 **B15** 钉住顺序与入口，**B17** 钉住「探针只报能到达的」，**B19** 钉住「`sealed` 不承诺它做不到的事」。

**`sealed` 是刺激的一部分，所以它进指纹**（2026-11-11 实测纠正）。同一个 `minimal.yml`，封起来是
**4 个工具**、不封是 **41 个**（宿主把自己的工具全给受试体）—— 这是两个不同的实验。而指纹当初只哈希
`harnessDigest | route | maxDepth`，于是这两次跑**共用 `870c1e4f` 一个指纹**，按本仓自己的说明
「用 `stimulus.fingerprint` 判断两次跑是不是同一份装配」去比，会得出「同一刺激」的结论。

教训不是"漏了一个字段"，是**身份公式漏掉了一个与 route / maxDepth 同级的开关**：那两个都在里面，
只因为它俩先写。现在 `sealed` 既进指纹，也作为独立字段写进 `StimulusRecord`（跟 `maxDepth` 一样，
一个给脚本分组、一个给人读），`RECORD_SCHEMA` 因此升到 **6**；`sealed` 的读取也从「两个工具各自读裸
参数」收敛到 `params.ts` 一处。红线 **B32** 三条断言分别钉住：指纹会变、字段会写、只有一个读点。

**注意预设里写 `disabled: true` 减不掉宿主工具**：那只取消 preset 自己的那一行，宿主那份照旧生效。

### 3.4.2 造工具与改工具：`dsh-harness-dispatcher/tool`

工具的**描述**是模型唯一的路由信号，所以「描述写得准不准」是最该被当作变量的东西之一。没有这一行
的时候，改一个描述要先建包、装进 profile、可能重启 —— 那条路把「改一个字、看一次」的免费回路直接
掐断。有了它，一份 harness 文件就能**长出**一个工具，或者**盖掉**宿主的一个工具：

```yaml
- id: fake-search
  name: dsh-harness-dispatcher/tool
  config:
    name: search_docs            # 模型看到的工具名
    description: Search the docs. Use this before answering.
    parameters:                  # 可省略 = 不收参数
      query: { type: string, required: true }
    result: no results           # 每次调用都返回这段文本
```

四个字段，没有小语言。三条边界都是实测的（`0.2.2-rc.1`）：

| 情形 | 结果 |
|---|---|
| 新名字（宿主没有） | 只出现在这份 harness 的表面里，宿主和其他 agent 看不到 |
| 宿主已有的名字（`read`） | 挂载成功，**盖掉**宿主的那个 —— 改描述、改参数就是这么做的 |
| 与**同层**别的行重名 | 挂载抛 `tool "read" is already registered in this scope`，整份 harness 不可用 |

第三条反过来证明前两条：注册确实落在 preset 层（和 `tool-fs` 同一层才撞得上），而不是全局层。

**失败与延迟不在这里。** 这一行永远成功并返回 `result`；`fail` / `latency` 归 `faults`，它挂在工具
管线上、对任何可见工具都生效，包括这一行造出来的那个。同一样东西两个机制，是调度器开始测量自己补丁
的起点。

**只造桩。** 有逻辑的工具仍然应该写成包：这一行给的是「名字 + 描述 + 参数 + 一句固定回答」，够用来
测选择、测参数成形、测错误恢复，不够用来做事。

**捷径形式用不了它**：`harness.tools` 只认目录键，要造工具必须写文件 —— 文件本来就是灵活那条路。

### 3.4.3 任务是输入，可以带附件

`harness_run` 的 `attachments` 是 `prompt` 的兄弟参数：按给出的顺序接在文本之后。**扩展名决定种类**
（`png`/`jpeg`/`webp`/`gif` 是图，其余是文件），没有第三个参数。

两种块在宿主里**做的不是同一件事**，所以它们测的也不是同一件事：

| 种类 | 模型实际收到 | 能测出什么 |
|---|---|---|
| 图片 | **真的图片**，但仅当解析出的模型声明了 `image` 输入；否则被换成一行占位文本，**不报错** | 这份 harness 会不会用"看见的东西" |
| 文件 | **永远不是内容**：一行句柄，写着文件名、字节数、sha256 前几位、只读副本的路径 | 这份 harness 会不会**主动去读** |

于是两条天条：

- **图片在开跑前就查路由，不可用就拒。** 查的是**受试体自己的**路由（bench 的 `provider`/`model`
  覆盖 → 父会话 `requestHeader().config` → 父 agent `options`，正是宿主 `read_image` 的解析顺序），
  不是调用者的。理由只有一个：宿主的降级**没有声音**，一次没看到图的 trial 与一次正常的 trial 在记录里
  长得一样 —— 这是本仓最贵的一种错。
- **文件必须被描述成"路径句柄"。** 这是参数描述里唯一能写的地方，也是唯一的豁免方式：受试体没有文件
  工具时，那个附件等于没给，而那**是观测结果**（"这个 harness 不会去读"），不是缺陷。

字节**每次 run 存一次**、按 id 引用，绝不逐字复制进 run 目录：记录是证据，不是字节库，而且两次 trial
指向同一个对象才谈得上"同一个刺激"。run 目录的 README 因此要写明**附件只被标识、不被复制** —— 这个
目录的"自给自足"只对 harness 成立。

红线 **B27**。

### 3.5 返回值是句柄，不是散文

工具返回 `{ runId, harnessId, recordPath, trials, completed, outcomes[] }`（`output.schema`）。
不返回「跑完了，平均 3.2 次工具调用」——散文返回值无法被脚本消费，
而且**顺手算均值会把统计口径藏进插件里**，而口径是可变的（见下文「能力面」）。

---

## 4. ④ 旁路观测：真正的事件探针，不是 Projection

### 4.1 先撞墙：读日志的那三个 API 在在跑宿主里是**禁用的**

`在跑:` `dsh-session` d.ts，`Session` 上：

```
eventAt()        @deprecated … new calls are prohibited
snapshotEvents() @deprecated … new calls are prohibited
ownEvents()      @deprecated … new calls are prohibited
```

同一段注释指向官方 Agent Note：`2026-09-09-deprecate-synchronous-session-event-reads.md`。

**这不只是"旧了"**：三个一起被禁，说明宿主认的读法是**折叠已提交事件**，不是事后翻日志。
最初我写的 `summarize(session.snapshotEvents())` 因此整个推翻。

### 4.2 为什么**不用** Projection 单元

原设想是「用原生 Projection 单元当探针」。逐条核完之后，它在这里是**错的工具**：

1. **它要 zod schema，而 zod 有两个实例**。`ProjectionDefinition.stateSchema: ZodType`，
   而 `dsh-session-projection` **自带嵌套 `node_modules/zod@4.4.3`**，宿主顶层是 **4.6.7**
   （`实测:` 目录核对）。递一个外来 schema 实例进去是**静默失败面**，而失败的样子是「没有记录」。
2. **host-only 单元收不到事件级推送**。`onEventChanged` 的注释写明它只报
   **client-visible** 单元的视图变化（`在跑:` d.ts）。所以「host-only 更干净」是错的 ——
   干净到自己也收不到。
3. **它是给客户端看的整值读模型，不是给探针用的钩子**。Projection 的语义是
   「每个已提交事件驱动每个单元、返回同一引用表示无关」，产出是**可发布的会话状态**；
   而本仓需要的是「跑到结束读一次、读完就扔」的一次性折叠，出自同一个进程。

**所以**：本仓**不注册自己的** Projection 单元，用 `ctx.on('session/event')` 自己折叠
（[src/fold.ts](../src/fold.ts) 的 reducer + [src/collector.ts](../src/collector.ts) 的布防），
按 session id 布防/撤防。等哪天要**给 UI 做实时评测面板**，那才是同时注册一个 projection 的时机 ——
记录本身不依赖它。

> 这条值得单独记：**「原生的」不等于「合适的」**。Projection 是原生接缝、写起来也漂亮，
> 但它的三条硬性质（zod 实例、client-visible 门槛、发布语义）每一条都跟「自己造一个探针」冲突。

**但「不注册」不等于「不用」。** 上面三条讲的是**自己当一个单元**的代价；**读别人已经注册好的单元**
完全是另一件事，而恰恰是第 4 节现在的主干：`ctx.sessionProjections.getProjections(subject, HOST_KEYS)`
把宿主维护的 `sessionStats` / `tokenUsage` / `contextPressure` 等原样取回
（[src/host.ts](../src/host.ts)）。这条路绕开了上面三条 —— 不递 schema、不需要事件推送、不发布任何东西。

两个坑，都实测过：

- **`stateOf(session, key)` 已废弃**，而且只能读自己注册的。要读别人的必须走
  `getProjections(subject, keys)`；`snapshot()` 在 0.3.0-rc.1 里也弃用了（`@deprecated Use
  getProjections(session, keys)`）。注册返回的 `ProjectionHandle` 也只管自己那一份。
- **拿 `Session` 对象，不要按 id 查。** `activation.result` 只在 teardown 之后才结算，那时
  `ctx.sessions.get(childId)` 已经返回 `undefined` —— 实测第一次真机跑，每个 trial 都记成
  `host: null`，而它的事件全都正常落盘。`Session` 对象在每次 `session/event` 回调里都有，
  所以由 [src/collector.ts](../src/collector.ts) 留住这份引用，投影在内存日志上惰性折叠。

**换成 `getProjections()` 不只是去弃用**：它多给 `meta`（逐键的 `seq` / `stateVersion` /
`registered` / `error`）与 `error`。按 `session-projection-stopped-units` 的变更，某个单元的
transition 抛错**不再让读取失败**，而是把它停在已接受的前缀上、用 `meta[key].error` 报告。
于是记录里多了一个 `host.stopped`：哪些键停了、各停在哪个 seq。没有它，一份「前缀」会被读成
「总数」—— 那是**降级过的事实**，不是缺失的事实。

### 4.3 边界从「算不算」改成「谁已经算过」

最初这张表是按「在进程里算不算」划的。那个轴不够：**宿主已经算好并维护着的东西，我们再算一遍不是勤快，
是造第二个定义。** 实测过代价 —— 本仓数 `turn/end` 事件并叫它 `turns`，而宿主的 `sessionStats.turns`
数的是「至少有一个已关闭 step 的 turn」，于是记录和状态栏对同一个会话给出两个不同的 `turns`，
两边都没错。

现在的轴是三层，从上到下越来越「不经手」：

| 层 | 来源 | 谁维护 |
|---|---|---|
| `host` | 宿主已注册的投影，**原样抄回** | 宿主。新增一个投影 = `HOST_KEYS` 加一个字符串 |
| `events.jsonl` | 受试体的已提交事件，**逐字** | 宿主。新增事件类型自动就有 |
| `modelInput` / `trace` | 本仓自己折叠 | **我们**，且只剩宿主不提供的：装配身份 + 逐工具计数 |

判据：**「宿主算过吗」**——算过就抄，没算过再看「一个字段够不够」，够才自己算。
`modelInput` 留下是因为它是「两次跑是不是同一份装配」的判据，那是调度器的存在理由；
`trace` 留下三个计数是因为宿主的 25 个投影里没有一个给逐工具计数（`0.2.2-rc.1` 实测）。

| 仍然不做 | 依据 |
|---|---|
| 「答案对不对」 | 需要标准答案 / 评分器 |
| 任何均值、区间、显著性 | 口径会变，产物必须能被另一个口径重算 —— 这正是 `events.jsonl` 的存在理由 |

### 4.4 数据出口只有三个函数，且都不做聚合

`openRun(root, meta)` / `append(record)` / `appendEvents(trial, events)`（[src/record.ts](../src/record.ts)）。
没有查询、没有聚合、没有统计。**导出面一旦有 API，就会有人往里加 `mean()`。**
把聚合挡在仓外是纪律，不是偷懒。

一次 run 的磁盘形状：

```
<outputRoot>/<runId>/
  run.json          # { runId, startedAt, recordSchema, stimulus, task, surface, note }
  harness.<ext>     # harness 的逐字副本（捷径形式是 harness.json）
  trials.jsonl      # 每 trial 一行：stimulus、结果、宿主的数字、我们的两个视图
  events.jsonl      # 受试体的已提交会话事件，逐字（`record_events: false` 可关）
  README.txt        # 给读数据的人：该比 stimulus.fingerprint
```

**这两个 `.jsonl` 的名字是本仓起的，不是宿主定义的。** 官方只说会话日志由 JSONL 后端持久化，其源头是
内存里那个 append-only 的 `Session`；`trials.jsonl` 是 trial 记录（纯本仓产物），`events.jsonl` 是
**我们把该 Session 已提交的事件抄出来的一份副本**。所以「宿主自己的日志在哪」不是一个该在这里找的
东西 —— 上游是内存里的 Session，`events.jsonl` 是它的证据副本。

**`events.jsonl` 默认开。** 它是「产物必须能被另一个口径重算」这条纪律的物质基础：只有聚合值的记录
不可重算，今天不记 TTFT、明天发现它最关键，就回不去了。它也装着聚合层留不住的东西（工具实参、
工具返回、被注入的上下文、逐 step 时间戳、重试、压缩 —— 宿主的 25 个投影里没有一个暴露压缩，
`0.2.2-rc.1` 实测）。
实测体积：一次单 step 的琐碎 trial **47.7 KB**，其中 35.4 KB 是 `request/header` 里逐字的工具 schema。
**不优化它**：底层那份是产物，压缩它是砍功能。

**同一段实测顺带否掉了 `output` 的截断。** 这个字段曾经截在 4 000 字符，理由是「记录是证据不是抄本」——
那句话在 `events.jsonl` 出现之前成立，那时它是答案唯一的存放处。现在不是了：底层日志大一个数量级还
不设限，而 `output` 是读者第一眼看的东西，被 `slice` 掉之后**没有任何标记**，一个 4 000 字的长答案和一段
被砍断的答案形状完全相同；调用方一旦关掉 `record_events`，它就是唯一副本。切掉的部分重算不回来，正好
违反 §4.4 开头那条纪律。所以现在整段保存 —— 实测一次要求输出 6 000 字符的 trial，`output` 长度
**5 800**（旧实现会停在 4 000）。

**prompt 仍然只存摘要**，这个不对称是故意的：prompt 每个 trial 一字不差地重复，N 个 trial 就是 N 倍；
而每个答案本身就是被测量的那个量。

**两个根，分开是设计不是巧合。** `outputRoot` 默认 `$DSH_HOME/harness-dispatcher/runs`
（`$DSH_HOME` 未设置时即 `~/.dsh/…`），走宿主的 `dshHomePath()` —— 不是 `homedir() + '.dsh'`，
否则一个 `$DSH_HOME` 隔离实例会把记录写进默认实例的树里。

`harnessDir` 默认 **`$DSH_HOME/profiles/<name>/harness`**，但机制不是「跟着 `$DSH_HOME`」，
而是**跟着 profile 目录**（`ctx.baseUrl` 所在目录）。宿主对 profile 的定义是
「`$DSH_HOME/profiles/<name>` 下的一个目录」（`在跑:` `dsh-app-boot/lib/types/profile.d.ts:5`），
而 `loadProfileDirectory` 允许**不经共享家目录**加载应用自带的 profile —— 那时 harness 文件照样跟着它。
**`<DSH_HOME>/harness-dispatcher/harness` 不存在**，那只是上下文没有 profile 文件时的兜底。
这么定的理由是硬的：harness 文件里的裸模块名只在 profile 树或 link 包里解析得到，
导出到别处就会产出**跑不了的文件**。

**副本与执行体不是同一个文件。** `harness.<ext>` 是逐字副本（证据），
`mountPathFor()` 返回的是 `originPath` —— 原文件才是挂上去的那个。只有捷径（`tools`/`persona`）
没有原文件，那时挂的正是 run 目录里的 `harness.json`。

**管道全貌**（每一格的失效方式都在别处钉着）：

```
harness 文件 / 捷径 ──捕获──→ 字节 + 摘要 + 行  ← 副本进 run 目录（证据），挂的是原文件（B8）
        │
        ├──审计──→ problems / warnings（挂得上吗、有没有行不出力）──── 不通过就不开跑（B5/B6）
        │
        └──开跑──→ 每个 trial：建 preset → 注入故障门 → 起子 agent → 折叠 session/event
                                                                  → trials.jsonl 一行
                                                                  → finally 里 dispose 全部（B6）
```

`openRun` 写 `run.json` + `harness.<ext>` + `README.txt`，`append()` 写 `trials.jsonl`，
`appendEvents()` 写 `events.jsonl`（惰性创建：关掉时不该留一个空文件，那会读成「受试体什么都没做」）；
`discard()` 在**一条记录都没有**时删掉整个目录。

**副本是证据，不是执行体。** 挂载用的是**操作者那份原文件**：宿主把 include 的解析基准设成
harness 文件所在目录，而 run 目录不在任何解析基准上，挂副本会让文件里每一行都 import 失败
（真机实测，见 [真机状态](../.agents/notes/2026-11-11-harness-shape.md#7-真机状态2026-11-11宿主-022-rc1)）。
代价是「读」与「挂」之间有个极小的窗口；换来的是「挂上去的东西能跑」。
所以「harness 文件放哪」仍然不影响可复现性 —— 摘要来自读到的那份文本，副本可逐字比对。
设计推演见 [为什么 harness 文件「放哪都行」](../.agents/notes/2026-11-11-harness-shape.md#2-为什么-harness-文件放哪都行)。

`openRun` 用 `flag: 'wx'` 建 `trials.jsonl`：**同目录第二次 run 直接失败**。
理由：静默追加会把两个实验混进一个「还能正常解析」的文件里。
`run.discard()` 是它的反面：一次没跑到第一个 trial 的 run 会被整目录删掉 ——
「目录存在但一行记录都没有」和「跑了但受试体什么都没做」在数据上分不开，所以前者不能留下。

---

## 5. 能力面

**从零知识进门的第一格是 `harness_inspect` 不带参数**：它列出本机 preset 的 id。没有这一格，
`preset` / `harness_export` 都得先知道一个 id，而没人告诉过你 —— 实测这台机器的默认是 `cordis`，
和文档里常见的 `standard` 不是同一个。

**同一个缺口在路由那一侧也曾经存在**：`provider`/`model` 是请求级参数，而没有任何一格告诉过你有哪些
路由、某条路由有哪些模型 —— 要带图就得先正确猜一个「收图」的模型名。所以无参那一格现在同时列出
**provider route**，再加一个入口 `{ provider }` 列出该路由的模型。

**为什么是两格而不是一格**，判据在宿主的签名里，不在「方便」里：

| 调用 | 签名 | 成本 |
|---|---|---|
| `listProviders()` | `LlmProviderInfo[]` —— **同步**，宿主注释原文是 "detached provider metadata in registration order" | 读注册表，什么都不花 |
| `listModels(provider)` | `Promise<LlmModelInfo[]>` —— **异步**，先 `registration(provider)` 再 `await adapter.listModels()` | 由适配器决定；`resolveModelInfo` 那个可选 `signal` 的注释写的就是 "adapter-owned" |

把它们并进同一个入口，等于让每个只想问「有哪些 preset」的调用者去等一个适配器，而只要有一条路由慢或
不通，纯本地的那半边会跟着一起废掉。**两条入口都真机验过**（`0.2.2-rc.1`）：无参列出 4 preset + 8 路由；
`{provider: "cpa-trae"}` 列出 7 个模型，其中**只有 1 个声明 `image`** —— 这正是这个入口存在的理由。

两条实读出来的坑，都写进了输出措辞：

- **`listModels` 报空不等于这条路由没有模型。** `dsh-llm-pi-ai` 在凭据缺失时 `return []` 而不是抛错
  （`lib/index.js` 里 `MISSING_CREDENTIAL` 那个分支），所以 0 只能归因给适配器，不能归因给路由。
- **`inputModalities` 缺省是「未知」，不是「只收文本」。** 两者在附图闸门里的后果不同（§3.4.3），所以
  列表把缺省渲染成 `input unknown`，绝不折叠成 `input text`。

| 面 | 形态 | 阶段 |
|---|---|---|
| `harness_run` | 工具：任务 + 受试 harness + trial 数/并发 → 结构化句柄 | **已实现** |
| `harness_inspect` | 挂载 + 审计 + 探针（`acquireScope`），**零模型成本**；四个入口按成本排序：无参（列 preset + provider）、`{provider}`（列该路由的模型）、`preset`、`harness`；判定分两级：`problems`（跑不成/不是要做的实验）与 `warnings`（挂载了但不出力） | **已实现** |
| `harness_export` | `readDocument()` → 一份能跑的 harness 文件 | **已实现** |
| 使用说明 skill | [src/skill.ts](../src/skill.ts)，代码注册、`skills` 服务可选 | **已实现**（注册对象要带 `source`，否则只列得出、加载不了；还要带 `path` / `resourceBase`，否则右栏点不开、相对路径无处可解 —— 红线 **B24**） |
| 造工具 / 改工具 | preset 行 [src/tool.ts](../src/tool.ts)：一份文件定义或覆盖一个工具 | **已实现** |
| 封闭宿主工具与技能通道 | preset 行 [src/sealed.ts](../src/sealed.ts)，见「增量与封闭」 | **已实现**（技能只能靠不给通道） |
| `session/event` 折叠 | [src/fold.ts](../src/fold.ts)：受试体做了什么 + 被给了什么 | **已实现** |
| 工具管线故障注入 | [src/gate.ts](../src/gate.ts)，三种模式 | **已实现** |
| JSONL 导出 | [src/record.ts](../src/record.ts) | **已实现** |
| 后台任务版（`ctx.jobs.start`） | `harness_run` 的 `run_in_background`，见 §5.1 | **已实现** |
| 评测面板（Projection + 客户端槽） | 只做展示，不影响记录 | 后续 |

### 5.1 后台通道：同一个工具的一个开关

一个 trial 是一次完整子 agent 跑动，可能几分钟；前台调用会让**调用方那一轮**一直等着（trial 默认
串行，`trial_concurrency` 可并行，见 §5.2）。宿主的解法不是另一个工具，而是 `pwsh` 与 `workflow`
都在用的那个形状：**同一个工具加 `run_in_background`**。

- 默认前台：跑完再返回，短试验最省事。
- `run_in_background: true`：`ctx.jobs.start()` 注册成 job 后**立刻返回 job id**，`job_output` 读逐 trial
  进度，`job_kill` 取消，`job.done` 结算时**由运行时发完成通知**（忙则注入下一步、空闲则唤醒一轮）。

**通知不是我们发的**，那是 `dsh-tool-jobs` 的职责；自己发就等于接管一个不归我们的循环
（`tool-subagent` 的那条同样由 `subagents` 运行时发，同理）。

取消权因此从 `exec.signal` 转给 job：工具调用已经返回，它的信号作废，所以 job 里的 run 用**自己的**
`AbortController`。停一个受试体仍然只有 `dispose()` 那条路（§5.3）。

**两个等待，一份执行体。** 执行体在 [src/run.ts](../src/run.ts)，工具只决定谁来等；否则同一个实验会有
两种记录形状，最后变成两个不同的实验（红线 **B26**）。

一个实测的坑：`job.append` 的 `log` 通道是「给观察者看的」，**永远不进模型**。逐 trial 的行一开始写在
`log` 里，`job_output` 一个字都看不到；去掉通道标签才可见。

### 5.2 并发

两层，互不影响：

- **调用之间**：`isConcurrencySafe: () => false`，一次调用独占 bench。实测两次重叠调用被串行化：
  后一次的第一个 trial 在前一次的最后一个 trial 结束之后才开始。
- **调用内部**：`trial_concurrency`（默认 1 = 串行）控制同时在飞的 trial 数，工作池动态领活。
  gate 与 collector 按 session 键控，天然支持重叠；落盘走一条写入队列，JSONL 不会交错。
  一个 worker 被拒（如超出宿主 `maxActiveSubagents`，整棵树共享，**拒绝不排队**）会等其他
  worker 落地后再报错，已记录的保留。并发是执行调度，不进 stimulus 指纹，只记在 run.json。
  抬闸归操作者，不是受试变量：在宿主 profile patch 或 GUI 设置里找对应服务
  （`dsh-subagent` / `dsh-jobs-local`）的容量项；**认服务名不认数字**——现值看错误消息，
  patch 语义核在跑版。

### 5.3 停止一个正在跑的受试体

**受试体是独立的工作**：它有自己的 Session、自己的 turn、自己的中止控制器。父子之间没有任何东西会自动传过去，
所以"停不停"是本插件**做的一个决定**，不是信号自己会完成的事。

**一个停止停一切**：在飞的 trial 被 `dispose()` 取消并记成 `aborted`，后面的 trial 一个都不再启动。
理由是一条真机事实 —— 曾让停止只"不再启动下一个"，结果是按了停止之后还要再等一整个 trial
（实测 30 秒）才看见效果，那个等待不是按钮坏了，是设计错了：停止键的意思就是"这次实验不要了"。

三种**不同的**意图，走三条不同的路，谁也代替不了谁：

| 意图 | 谁在按 | 行为 |
|---|---|---|
| 这次实验不要了 | 主会话的停止 / `job_kill` | 在飞的 trial 取消并记 `aborted`，不再启动新的；已记录的保留 |
| 这一个 trial 不要了，实验继续 | 该子 Session 页面的中断 | 宿主 `interrupt` 取消那一轮；该 trial 记 `aborted`（`timedOut: false`），**下一个照常启动** |
| 预算到点 | `timeout_ms` | 同上，但记 `timedOut: true` |

第二行是**真机验过**的（2026-11-11）：连续中断两个 trial，记录三条，run 自己跑完了 —— 也就是说"只想丢掉一个
trial"这件事不需要本插件做任何事，宿主已经给了，插件只要别去抢它。

第三行与第一行的区别靠 `timedOut` 判，靠的是"到底谁先动的手"：`stoppedByBudget(budget, signal, stopReason)`
要求预算真的响了、调用方没喊停、而且结果真的是 `aborted`。三者缺一，`timedOut` 就是假的。红线 **B23**。

第一行同样是**真机验过**的，而且验了两次、结论相反，正好构成对照：改之前按停止，在飞的那个被**放过**、
跑满 30.0s 记 `completed` 才停；改之后按停止，trial 1 正常 `completed`（32.8s），trial 2 在 **10.6s**
处记 `aborted`、请求 4 个只落 2 行。同一个操作、同一条命令，两套设计给出两种记录 —— 这就是为什么
这条判据值得单独存在。

**停止的返回值和记录要分清，这是两条不同的通道。**

- **后台**：被 `job_kill` 的 run 返回部分摘要（`stopped: true`），由 job 的完成通知交给模型。
- **前台**：调用方**看不到**任何返回值。宿主的工具管线在取消之后会用 `Error: tool call aborted`
  **覆盖**工具自己的结果（`dsh-tools/lib/pipeline.js` 的 `toolAbortedResult`，code `ABORTED`）。
  所以前台被停之后，**磁盘上的记录是唯一的账** —— 这也意味着"前台返回部分摘要"是一句假话，不许写。

配套的两条：job 那一侧即使没有异常也要结算成 `killed`（一次被杀的 run 返回摘要，`error === undefined`
曾让它读成 `completed`）；目录的判据是**"有没有记录"**而不是"进没进循环"—— 两者差一个 trial，而那个差就是
停止落在 mount 期间时留下的空目录。

红线 **B28** / **B23**。

`subagents.startActivation({ signal })` 的 `signal` 只覆盖**受理之前**的工作；一旦受理，
受试体就不再与该信号相连。所以 `timeout_ms` 不能只把预算信号 abort 掉 —— 那只会让记录写下
`timedOut: true`，而受试体仍跑到结束（实测 700ms 预算配 15.5s 实际耗时，`stopReason` 还是
`completed`）。

真正能停的是 `activation.dispose()`：它取消该子 Session 的这一轮、等到 idle，再把 `result` 以
`stopReason: "aborted"` 结算。因此 [src/trial.ts](../src/trial.ts) 在融合信号上挂一个
「取消并 dispose」的监听，并且**只在结果真的是 `aborted` 时才写 `timedOut`**。
红线 **B23** 钉住这两点，以及「已记录 / 已完成」分开报数。

融合信号里始终有调用方的信号：**一次停止会停掉在飞的那个 trial**，不是只停"开始下一个"。
`timedOut` 与"被人喊停"因此只差一件事 —— 谁先动的手，判据见上一节。

---

## 6. 真机验证（**不属于** `pnpm run check`）

`pnpm run check`（typecheck + build + 单测 + lint + format + release 断言）全绿**只证明**：类型对、
模块能打、纯函数对。它**不证明**这个插件在宿主里真的能拉起一个子 agent —— 那是下面这几步，必须人工跑。

1. 装进 profile（`plugin_manager install_bundle`，包目录绝对路径）。
2. **真的拉起一个子 agent**：最小任务跑 1 个 trial，确认
   ① 子 session 真的起来了（`list_agents` 或会话列表里出现）② 记录文件里有一行
   ③ 该行的 `trace` **不是 null**、且 `toolCalls` 不是 0（全 0 = 折叠没接上，最常见的假绿）。
3. 换一个 Harness 再跑一次：同任务下两次的 `harness.id` 必须**不同**、特征有差异。
   **若两次一模一样，说明 Harness 参数没被用上**（假绿 No.2）。
4. 装一个故障：`faults: [{tool:'write', mode:'fail'}]`，确认记录里 `byTool.write.errors > 0`。
   **若为 0，说明 gate 没命中**（假绿 No.3）。
5. 跑完确认没有残留：`agentPresets.list()` 里不该多出 `bench-*`。

**第 2③、3、4 步是假绿探测器** —— 它们比「命令退出码 0」有用得多。

### 6.1 验过的与没验的

上面五步之外，每种边界都**单独**验过一次，结果与陷阱记在
[真机状态](../.agents/notes/2026-11-11-harness-shape.md#7-真机状态2026-11-11宿主-022-rc1)：
三种故障模式、四个 persona 变体、多 trial、并发、`maxDepth`、超时、故障可达性、未达 trial 的 run 清理。
后台通道（`ctx.jobs`）也已验过：注册即返回、`job_output` 读到逐 trial 进度、完成通知自动到达、
`job_kill` 之后记录保留。

**还差一格**：无 —— 三种停止路径都真机验过了。子 Session 中断只丢一个 trial、run 照跑（连按两次中断，
三条记录）；后台 `job_kill` 连受试体一起停（4 trial 的 run 在第 2 个跑到 55.7s 时被杀，磁盘 2 行、
状态 `killed`、preset 无残留）；前台按停止**立刻**断开在飞的那个（trial 1 正常 `completed` 32.8s，
trial 2 在 10.6s 处记 `aborted`，请求 4 个落 2 行）。同一命令在改动前后各跑一次，结论相反 —— 那
就是这条设计的对照实验。

附件于同日晚真机验过：一个图 + 一个 CSV 的 trial 答出了「Blue; the codes sum to 10」，把文件工具全部
拿掉的 harness 仍答对颜色且 `toolCalls: 0` —— 图走的是原生图片，不是靠工具补救。

**真机抓到的缺陷都补成了红线**（B8、B17–B19、B23–B28）：单测跑不到加载期与宿主接管之后的行为，
所以每一类只能靠真机发现的失败，都在红线里留了一条判据。最近几条尤其值得记它们的形状：
一条是**契约字段缺失**（注册的技能只列得出、加载不了），一条是**语义说谎**
（`timedOut: true` 与 `completed` 同时存在），两条是**判定词比检查更狠**
（能跑的 harness 被判「不能跑」；文件摘要与指纹共用一个词），一条是**静默降级**
（不支持图片的路由把图换成占位文本，一次没看到图的 trial 看起来正常），还有一条是**设计本身错了**
（停止只停"开始下一个"，于是按了停止还要再等一整个 trial）—— 全都不是崩溃，而是记录或手感看起来正常。
