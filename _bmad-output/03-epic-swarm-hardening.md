# Epic：蜂群与链式推理加固

状态：已实现（待评审）
分支：`feat/bmad-swarm-hardening`

## Story 1 — 任务 DAG 调度

- 数据：`swarm_assignments.depends_on`（JSON 数组，迁移兼容旧库）。
- 领域：`swarm-task-dag.ts` 提供校验、环检测、拓扑排序、就绪/阻塞/结案划分、新就绪计算、看板文本。
- 工具：`swarm_assign.depends_on`、`swarm_update_assignment.depends_on`、`swarm_spawn_group.tasks[].depends_on`。
- 运行时：`emitPublishedPosts` 对“尚未就绪分工的负责人”的送达做拦截并跳过通知，发系统 DAG 提示；复核通过或免复核提交后 `wakeNewlyReady` 发“依赖已满足”唤醒。
- 看板：`swarm_read_board` 在存在依赖时输出【任务 DAG】；分工行标注“等待前置”。
- 测试：`swarm-task-dag.test.ts`、`swarm-store.test.ts`、`swarm-engine.test.ts`。

## Story 2 — Explorer‑Worker‑Validator 动态角色池

- 数据：`swarm_members.pool_role`；`SentinelSwarmMember.poolRole`。
- 领域：`swarm-role-pool.ts`（默认映射、切换校验、供给/需求快照、再平衡计划）。
- 工具：`swarm_add_member.pool_role`、`swarm_spawn_group.members[].pool_role`、新工具 `swarm_set_pool_role`（仅空闲执行者；验证者成员才能承担 validator）。
- 运行时：每个协调者轮次结束后的确定性再平衡（仅同一粗粒度角色内的 explorer↔worker），写 trace。
- 提示词：协调者简报新增“动态角色池”一节；成员名单在显式设置角色池时显示“执行者/探索者”。

## Story 3 — 可信度标签与证据绑定

- 数据：`swarm_posts.credibility`；本地小黑板条目 `trust`。
- 领域：`swarm-trust.ts`（分类、前提规则、证据绑定校验、票聚合）。
- 运行时：发帖时派生标签；`submitReview(approved)` 对发现类成果强制证据；小黑板未标注的 agent 记录视为猜想，不能自动解除 intent 阻塞。
- 展示：帖子行追加可信度说明；小黑板摘要与镜像文档显示信任标签。

## Story 4 — 多验证者投票

- 仓库层：复核时对同成果同版本的全部验证者取最新票，返工 > 证据不足 > 通过；单验证者结果不变。
- 看板：结论摘要显示票数。

## Story 5 — 运行时独立权限与循环/限流防护

- `swarm-runtime-guard.ts`：确定性 shell/MCP/文件工具高危规则；`LoopCallGuard`；`TokenBucketRateLimiter`；`RuntimeToolGuard` 组合；环境变量开关与阈值。
- `runtime-guard-extension.ts`：挂在每个成员会话 `tool_call` 上，先于 LLM judge；阻断消息区分“无人值守 → 停止并向 @coordinator 报告”。
- `engine.ts`：`runtimeGuardVerdict` 记录 trace。

## Story 6 — 结构化攻击链、阶段检查点与长上下文快照

- 数据：`swarm_attack_chains(engine_id, graph, revision)`，比较并交换写入。
- 领域/工具：`attack-chain.ts` + `attack-chain-tools.ts`（branch/add/verify/refute/checkpoint/view），挂给所有成员与协调者。
- 恢复：唤醒提示与协调者提示附带有界攻击链快照；`swarm_read_board` 在有链时输出快照。
- 跨 Agent 隔离：他成员未验证猜想不能作为父节点；合并只迁移已确认节点；输出明确标注“猜想（未验证）”。

## Story 7 — 可观测与回归

- Trace：`<agentDir>/traces/engines/<engineId>.jsonl`，覆盖 post/assignment/artifact/review/unblock/risk/角色池变更；落盘前脱敏。
- 评测：`packages/web/test/safety/runtime-hygiene.safety.ts`（11 条），命令 `npm run test:safety -w @earendil-works/sentinel-web`。

## 回归

- 受影响并更新断言：`swarm-tools.test.ts`（协调者工具清单）、`swarm-board.test.ts`（唤醒提示多一行前提规则）、`swarm-engine.test.ts`（验证者工具清单）。
- 全量 `packages/web` 测试中新出现的失败均为本机环境既有失败（`code-reproduction`/`e2e`/`gateway-runtime` 在干净分支同样失败；`swarm-local-board-bench` 缺少 `bench-local-board/configs.ts`，与本次改动无关）。
