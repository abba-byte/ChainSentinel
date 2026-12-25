# ChainSentinel 蜂群加固 — 方案简报（BMAD Brief）

- 日期：2026-12-25
- 形态：单能力（横跨蜂群运行时、工具面、持久层、评测），按 `epic-*` 处理
- 依据：`01-analysis-swarm-hardening.md` 与四条改造意见

## 1. 目标

让无人值守的 Swarm 工程在四条约束下可被信任地长期运行：

1. 编排是任务图而不是静态分工表；角色随需求调整；
2. 任何结论都能区分“工具验证过的事实”与“Agent 的猜测”；
3. 高危动作不经过模型判断；
4. 推理链可回放、可回归。

## 2. 交付物（全部已落地在 `feat/bmad-swarm-hardening` 分支）

| 编号 | 能力 | 主要文件 |
| --- | --- | --- |
| A | 任务 DAG：`depends_on` 依赖边、环/未知/自依赖校验、拓扑排序、就绪集、前置结案后自动唤醒 | `swarm-task-dag.ts`、`engine-store.ts`、`swarm-tools.ts`、`engine.ts` |
| B | 动态角色池 Explorer/Worker/Validator：成员 `pool_role`、切换校验、供给/需求快照、每轮自动再平衡 | `swarm-role-pool.ts`、`swarm-tools.ts`（`swarm_set_pool_role`）、`engine.ts` |
| C | 可信度标签与证据绑定：帖子 `credibility`（verified/evidence_bound/conjecture）、发现类成果必须有证据、小黑板 `trust` | `swarm-trust.ts`、`swarm-board.ts`、`swarm-local-board.ts`、`engine-store.ts` |
| D | 多验证者投票：同版本按验证者聚合最新票，返工/证据不足一票否决 | `swarm-trust.ts`、`EngineStore.submitReview` |
| E | 运行时护栏：确定性高危策略（deny/require_human）、循环调用熔断、令牌桶限流，扩展挂在每个成员会话，先于 LLM judge | `swarm-runtime-guard.ts`、`runtime-guard-extension.ts`、`sentinel-session.ts`、`engine.ts` |
| F | 结构化攻击链 DAG：阶段节点、分支创建/合并/放弃、阶段检查点、快照恢复 | `attack-chain.ts`、`attack-chain-tools.ts`、`engine-store.ts` |
| G | 跨 Agent 假设隔离：他成员未验证猜想不能作为父节点；合并只带走已确认节点；快照把猜想单列 | `attack-chain.ts`、`attack-chain-tools.ts`、prompts |
| H | 推理链路观测：JSONL trace（帖子/分工/成果/复核/解锁/护栏裁决），落盘前脱敏 | `reasoning-trace.ts`、`engine.ts` |
| I | 安全 Agent 评测集：`npm run test:safety`（离线、确定性，11 条安全属性） | `test/safety/runtime-hygiene.safety.ts`、`vitest.safety.config.ts` |

## 3. 验收标准

1. DAG：依赖创建/更新时的环与未知 id 被拒绝；前置结案前依赖负责人不被唤醒，结案后自动收到“依赖已满足”唤醒（`swarm-engine` 集成测试）。
2. 角色池：`swarm_add_member` 的 `pool_role` 持久化；验证者不能被切为 worker；协调者可 `swarm_set_pool_role` 切空闲执行者；系统自动再平衡有 trace。
3. 可信度：无证据帖子为 `conjecture` 且在格式化中标注“不得作为事实前提”；证据帖子为 `evidence_bound`；系统/操作员为 `verified`。
4. 证据绑定：`kind=finding` 无 `evidence_refs` 的成果不能通过复核。
5. 投票：单验证者语义不变；多验证者时任一返工票否决。
6. 护栏：`rm -rf /`、`mkfs`、dd 写块设备、fork 炸弹、关机 → deny；改密码/停服务/清数据/改系统配置/`curl | sh` → require_human（无人值守时阻断并提示报告）；重复与循环工具调用被阻断；令牌桶超限被阻断。
7. 攻击链：无证据或无 `tool_call_id` 不能确认；阶段检查点要求已确认节点 + 前序检查点 + 无未决猜想；合并不带入未验证猜想；快照猜想单列。
8. Trace：常见凭据形态（Authorization/Cookie/password=/私钥）在落盘前被替换。

## 4. 非目标

- 不改 HTTP/WebSocket 契约与前端页面（新增能力通过工具与黑板文本暴露）。
- 不替换 LLM gatekeeper；护栏只做更严格的一层。
- 不改变单验证者工程的既有收尾语义。
