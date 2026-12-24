# UPGRADING — 升级、已移除的接口与记录格式

**本文职责**：本仓**唯一**记录「曾经公开、现在不再存在或语义变了」的东西的地方 —— 哪个版本
移除了什么、旧调用会怎样、怎么迁移、旧记录怎么读。
**不负责**：现在有什么能力（→ [README_zh.md](../README_zh.md)）与设计依据
（→ [ARCHITECTURE.md](ARCHITECTURE.md)、[.agents/notes/](../.agents/notes/README.md)）。

**为什么单独一篇**：当前文档只讲现状；旧名字和迁移说明集中在这里，新读者不必先绕过一堆历史包袱。
别处只在「兼容性」处给一条指针。

---

## 0.5.0 / 0.5.1 — 移除了结构化输出，只支持 DSH 0.4 线

**宿主线**：`engines.dsh` 只声明 `^0.4.0-alpha.1`；在 0.3 及更早的宿主上不再保证安装或运行。
升级插件前先把宿主升到 0.4.0-alpha.1 或更高。

**移除了什么**：宿主 0.4.0-alpha.1 删掉了子代理结构化输出协议
（`SubagentStartRequest.outputSchema` / `SubagentResult.structured`）。本插件随之移除了整条链：

- `harness_run` 不再接受 `output_schema` 参数。从 0.5.1 起旧调用会在开跑前报错并指向本文 ——
  不会悄悄忽略参数后照常跑，也不会返回一份看起来正常、却没有所请求结构的记录。
  （0.5.0 还没有这道守卫：传了旧参数不会报错，参数被静默忽略。）
- 请求与记录层不再有这些字段：`run.json` 的 `task` 里没有 `outputSchema` 与
  `outputSchemaRequested`；`trials.jsonl` 没有 `structured`。
- 记录格式 `RECORD_SCHEMA` 从 7 升到 8。

**旧记录还能读吗**：能。磁盘上的 v7 记录原样保留；但 v7 与 v8 的字段形状不同，**不能直接混在
一起比较**。读记录前先看 `run.json` 的 `recordSchema`：

| 值 | 含义 |
|---|---|
| `7` | 旧记录（0.4.0 及更早发布）：`task.outputSchema` 存过 schema 原文，`task.outputSchemaRequested` 记过是否请求；成功时 `trials.jsonl` 的 `structured` 带结构化答案 |
| `8` | 新记录（0.5.0 起）：没有 `outputSchema` / `outputSchemaRequested` / `structured`，答案只有正文 `output` |

插件只写不读，不做自动迁移。

**迁移**：

1. 调用 `harness_run` 时删掉 `output_schema`。0.5.1 起传它会直接报错，错误信息里有本文路径。
2. 原来靠 `structured` 做确定性判分的：改成在任务 prompt 里说明想要的答案形状，自己从 `output`
   正文解析（格式靠约定，不再有 schema 保证）；或者对正文做语义 / 关键词判分。**没有内置替代参数。**
3. 对比旧实验：v7 记录的 `structured` 仍然可用；新实验不再产出该字段，跨版本比较请按上面的表处理。

**说明**：0.4.0 及更早的已发布版本（最早 0.1.0）都带 `output_schema`；0.1.0 已是现在的工具名，
未对外发布阶段的旧工具名不需要迁移。历史细节查 `git log` 与 [.agents/notes/](../.agents/notes/README.md)。
