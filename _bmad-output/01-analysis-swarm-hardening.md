# ChainSentinel 蜂群与链式推理加固 — 现状分析

- 日期：2026-12-25
- 范围：`packages/web` 蜂群（Swarm）运行时、黑板、工具守卫、评测
- 输入：四条改造意见（蜂群 / 链式推理 / 耦合风险 / 工程）

## 1. 结论摘要

ChainSentinel 的 Swarm 已经具备“协调者 + 执行者 + 独立验证者”的持久会话、黑板通知、成果版本化与独立复核、并发槽位与停滞提醒。但四条改造意见指出的结构性缺口都真实存在：

| 改造意见 | 现状 | 缺口 |
| --- | --- | --- |
| 蜂群：动态角色池、任务 DAG、投票与证据绑定、限流、循环防护、可信度标签 | 固定三角色（`SentinelSwarmMemberRole`）；分工只有 `source_artifact_id/source_review_id` 派生关系，没有前置依赖；复核单票即终态；并发只有成员槽位；循环守卫只覆盖模型输出重复与同一工具重复提醒；黑板/小黑板没有可信度分层 | 角色不可随任务动态调整；无法表达“B 等 A 通过后再做”；多验证者意见没有聚合；工具调用无速率与环路熔断；Agent 猜想与工具原始输出混在一起 |
| 链式推理：攻击链 DAG、阶段校验点、多分支、长上下文快照 | 攻击链只存在于成果/复核的自由文本；`work-process` 是事后只读分析，不回注执行；没有阶段检查点；上下文压缩后只恢复本地小黑板摘要 | 没有可查询、可校验的攻击链结构；假设与已证实事实同权；分支无法并行与合并；长推理后事实漂移 |
| 耦合风险：假设不得跨 Agent 传播、假设必须工具验证、高危人工介入 | prompt 约定“只传已验证事实，不传猜测”，无运行时约束；`Gatekeeper` 是 LLM judge 且失败放行；`unattended` 模式下命中规则直接阻断，没有人工确认路径 | 幻觉可沿黑板扩散；LLM judge 可能被提示注入或故障放行；高危动作没有独立于模型的确定性裁决 |
| 工程：可观测日志、安全 Agent 评测集、运行时独立权限 | `gatekeeper_store` 记录命令审批；无推理链路 trace；`packages/evals` 只评测 Pi 文档行为；没有安全 Agent 回归用例 | 无法回放“为什么这样推理/谁把假设当事实”；改造缺少回归护栏 |

## 2. 现状代码事实

### 2.1 蜂群

- 角色：`packages/web/src/protocol.ts` `SentinelSwarmMemberRole = "coordinator" | "executor" | "verifier"`，成员创建后角色不可变。
- 分工：`SentinelSwarmAssignment`（`protocol.ts`）只有 `sourceArtifactId` / `sourceReviewId` 两个派生来源字段；`EngineStore.assertDerivedLimit` 限制同一来源未结案派生 3 条。没有“依赖某个分工完成”的字段。
- 复核：`EngineStore.submitReview` 每次复核直接覆盖 `swarm_artifacts.status` 与 `swarm_assignments.status`，最后一条复核生效；没有多验证者投票与法定人数。
- 并发：`EngineManager.schedule` 按 `engine.limits.concurrency` 分配成员槽位（`engine.ts`）；`@all` 有冷却；成员停滞有系统提醒。工具调用层面没有速率限制。
- 循环防护：`packages/coding-agent/src/extensions/loop-guard` 只检测模型输出重复与同一工具同一参数的连续重复（提醒不阻断）；Swarm 层没有跨 Agent 的派单环检测。
- 黑板：`SentinelSwarmPost.evidenceRefs` 可选；`swarm-board.ts` 只做格式与 @ 解析，不区分“证据绑定结论”“无证据陈述”“已验证事实”。
- 本地小黑板：`SentinelSwarmLocalBoardItemKind = fact | intent | dead_end | hint`，`source = manual | auto | fork`，没有可信度字段；工具原始输出与 Agent 猜测都写成 `fact`。

### 2.2 链式推理

- 没有攻击链数据结构；阶段、分支、检查点只出现在提示词与报告文本里。
- `work-process` 从会话记录重建目标/步骤图，但明确“分析不会向执行 Agent 注入指令”，不能作为执行期推理状态。
- 上下文压缩后仅通过 `swarm-member-runner.ts` 的本地小黑板 digest 恢复；共享黑板与攻击链状态没有快照恢复机制。

### 2.3 耦合风险

- `Gatekeeper`（`packages/web/src/gatekeeper.ts`）是 LLM 裁判：失败放行（`failed` 视为 allow），只看单条命令，不看攻击链；提示词明确禁止考虑攻击链上下文。
- 规则模式 `rule-block` / `rule-ai` 命中规则后由规则/裁判决定；`unattended` 引擎成员会话无人可问，命中即阻断。
- 跨 Agent 传播只靠协调者提示词“只传已验证的事实，不传猜测”，运行时没有拦截或降级。

### 2.4 工程

- `GatekeeperStore` 记录审批审计；`swarm_posts` / `swarm_artifacts` / `swarm_reviews` 是最终事实来源，但没有统一的推理链路 trace（因果链、证据绑定、风险裁决、DAG 解锁、快照）。
- `packages/evals` 依赖真实模型与 Docker；没有离线可跑的安全 Agent 回归集。

## 3. 非目标（本轮）

- 不改 HTTP/WebSocket 契约（不新增路由与消息），避免前端与契约生成器连带改动。
- 不重写 `Gatekeeper` 的 LLM 判法；确定性策略在其之前生效，LLM 只能进一步收紧，不能放宽。
- 不改变单验证者场景下现有复核语义（保持既有测试与行为）。

## 4. 约束

- 仅使用 Node strip-only 可擦除 TS 语法；禁止 `any`、内联 import。
- 新 SQLite 列必须通过 `ensureLegacyColumns` 向后兼容迁移。
- 提示词与格式化输出只在新增字段存在时改变文本，避免破坏既有断言。
- 所有新能力必须可离线单测；评测集不调用真实模型。
