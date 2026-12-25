# 结果：蜂群与链式推理加固

## 变更清单

新增（`packages/web/src`）：

- `swarm-task-dag.ts` — 任务 DAG：依赖校验、环检测、拓扑排序、就绪集、新就绪计算、看板文本
- `swarm-role-pool.ts` — Explorer/Worker/Validator 角色池：默认映射、切换校验、供给/需求快照、再平衡
- `swarm-trust.ts` — 可信度标签、前提规则、证据绑定、复核投票聚合
- `swarm-runtime-guard.ts` — 确定性高危策略、循环调用熔断、令牌桶限流、组合护栏
- `runtime-guard-extension.ts` — 把护栏挂到成员会话 `tool_call`
- `attack-chain.ts` / `attack-chain-tools.ts` — 攻击链 DAG 与六个工具
- `reasoning-trace.ts` — JSONL 推理链路 trace（脱敏）

修改：

- `protocol.ts` — 新类型（`SentinelSwarmPoolRole`、`SentinelSwarmCredibility`），成员 `poolRole`、帖子 `credibility`、分工 `dependsOn`、小黑板条目 `trust`
- `engine-store.ts` — 新列与 `swarm_attack_chains` 表（带 `ensureLegacyColumns` 迁移）、DAG 校验、投票聚合、证据强制、帖子可信度、`skipDelivery`、`listNotifiedMemberIds`、攻击链读写
- `swarm-board.ts` — 帖子可信度行、角色池标注、DAG 状态、结论摘要票数、唤醒提示前提规则与攻击链快照
- `swarm-local-board.ts` — 条目 `trust` 的写入、合并、显示与镜像
- `swarm-tools.ts` — `depends_on`、`pool_role`、`swarm_set_pool_role`、`local_board.trust`、看板 DAG/角色池区块
- `swarm-member-runner.ts` — 成员提示词新增“结构化攻击链（防幻觉沿链放大）”段落
- `sentinel-session.ts` — `MemberSessionOptions.runtimeGuard/guardMessage` 与护栏扩展挂载
- `engine.ts` — DAG 送达拦截与解锁唤醒、角色池再平衡、`setPoolRole` 端口、攻击链工具与快照、trace 埋点、协调者提示词新增 DAG/角色池/攻击链/可信度四节
- `package.json` — `test:safety` 脚本；新增 `vitest.safety.config.ts`

测试：

- 新增单元：`swarm-task-dag.test.ts`、`swarm-role-pool.test.ts`、`swarm-trust.test.ts`、`swarm-runtime-guard.test.ts`、`attack-chain.test.ts`、`reasoning-trace.test.ts`
- 新增安全回归：`test/safety/runtime-hygiene.safety.ts`（11 条）
- 新增集成：`swarm-store.test.ts` 5 条、`swarm-engine.test.ts` 5 条

## 验证

- `tsc --noEmit`（仓库根配置）：通过
- `biome check --error-on-warnings`（`packages/web/src`、`packages/web/test`）：通过
- `packages/web` 蜂群相关套件：387 通过，0 失败（`swarm-local-board-bench` 因仓库缺少 `bench-local-board/configs.ts` 无法收集，改动前同样如此）
- `npm run test:safety`：11 通过

## 已知限制

1. DAG 的“拦截送达”是读侧策略：被拦截的 delivery 标记为 `skipped`，快照消息仍留在事件流与黑板上供轮询路径返回；预热提示词不是判权途径。
2. 攻击链未暴露 HTTP/WS 契约与前端页面，目前通过工具、`swarm_read_board` 与唤醒提示可见；如需控制台可视化需另开契约 Story。
3. 投票法定人数固定为 1（通过票数 ≥1 且无否决票），多验证者语义为“一票否决”；如需 N-of-M 法定人数，扩展 `tallyReviewVotes` 的 `quorum` 即可。
4. 护栏规则为白名单式确定性模式，覆盖常见破坏性 shell/MCP 形态；不在列表中的高危形态仍依赖规则/裁判层。
5. 角色池再平衡只在 explorer↔worker 之间移动空闲成员，不会自动增减成员。

## 追加（第二轮）

### 攻击链接入控制台

- 契约：`SentinelSwarmBoardSnapshot.attackChain?`（分支/节点/检查点），成员 `poolRole`、`reviewQuorum`，分工 `dependsOn`、`reviewQuorum`，复核 `vote`，帖子 `credibility`，小黑板条目 `trust`。
- 生成物：`docs/contract/frontend/*`（schemas、websocket-messages、http-api、postman）重新生成；`engine.md`、`acceptance.md` 手工更新。
- 界面：工程页新增「攻击链」页签（`SwarmAttackChainView`，阶段矩阵、分支筛选、检查点状态、已确认/猜想分色）；消息页签显示可信度标签；成果抽屉显示投票与法定票数；成员列表显示角色池与法定票数。

### N-of-M 复核（必要性）

必要：法定票数解决的是“谁来确认结论”的问题。单验证者时一票即终，既可能被单个验证者的疏漏放过，也会让“复核通过”和“多人确认”混为一谈；多验证者时没有法定票数只会在“全部通过”与“任一否决”之间二选一。做成可配置后：

- 每个验证者可带默认法定票数（`swarm_set_review_quorum`），每条分工可单独覆盖（`swarm_assign.review_quorum` / `swarm_update_assignment.review_quorum`），行为保持单验证者默认 1 票不变；
- 复核按 `vote`（approve/rework/insufficient）计票，同一版本按验证者取最新票，任一非通过票否决；
- 提高法定票数会把已通过的分工重新打开（`submitted`）；降低或新增验证者后系统在黑板变化与协调者每轮结束时确定性结算已达到法定票数的成果，不需要再手工补一票。

适用建议：高危发现（利用链、越权）用 2 票 + 独立验证者；低风险记录保持 1 票。超过 2 票的法定人数收益递减，边际风险主要来自验证者同质化而非票数不足。

### 推送

`a7e7fe0` 已推送到 `origin/main`（快进，无合并提交）。
