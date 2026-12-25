/**
 * Attack-chain tools for Swarm members and the coordinator.
 *
 * The graph is stored per engine. Every mutation is applied to a freshly read
 * graph with compare-and-swap persistence, so concurrent members cannot lose
 * each other's nodes. Tools only expose the pure mutations from
 * `attack-chain.ts`; the rules (evidence + tool_call_id before a node can be
 * confirmed, stage checkpoints, branch merge semantics) live there and are
 * tested without a model.
 */

import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	ATTACK_CHAIN_STAGES,
	type AttackChainBranch,
	type AttackChainGraph,
	type AttackChainNode,
	abandonAttackChainBranch,
	activeAttackChainBranches,
	addHypothesisNode,
	attackChainStageLabel,
	createBranch,
	evaluateStageCheckpoint,
	formatAttackChainNodeLine,
	mergeAttackChainBranch,
	refuteAttackChainNode,
	verifyAttackChainNode,
} from "./attack-chain.ts";
import type { SentinelSwarmEvidenceRef } from "./protocol.ts";

export interface AttackChainPort {
	/** Current graph for this engine (empty graph when none). */
	read(): AttackChainGraph;
	/** Current persisted revision; 0 when never written. */
	revision(): number;
	/** Persist `graph` only if the stored revision still equals `expectedRevision`. */
	save(graph: AttackChainGraph, expectedRevision: number): boolean;
	/** Who is mutating: member name and role. */
	actor(): { name: string; role: string };
}

const StageSchema = Type.Union(ATTACK_CHAIN_STAGES.map((stage) => Type.Literal(stage)));

const EvidenceRefSchema = Type.Object({
	kind: Type.Union([
		Type.Literal("file"),
		Type.Literal("vuln"),
		Type.Literal("asset"),
		Type.Literal("command"),
		Type.Literal("url"),
		Type.Literal("session"),
		Type.Literal("other"),
	]),
	ref: Type.String({ minLength: 1, maxLength: 1000 }),
	label: Type.Optional(Type.String({ maxLength: 160 })),
});

function failure(text: string): AgentToolResult {
	return { content: [{ type: "text", text }], details: undefined, isError: true };
}

function ok(text: string): AgentToolResult {
	return { content: [{ type: "text", text }], details: undefined };
}

/** Read-mutate-save with one retry on a revision conflict. */
function mutate<T>(
	port: AttackChainPort,
	apply: (graph: AttackChainGraph) => { value?: T; error?: string },
): { value?: T; error?: string } {
	for (let attempt = 0; attempt < 3; attempt += 1) {
		const revision = port.revision();
		const graph = port.read();
		const result = apply(graph);
		if (result.error || result.value === undefined) return result;
		if (port.save(graph, revision)) return result;
		// Someone else wrote first; re-read and re-apply.
	}
	return { error: "攻击链已被其他成员并发修改，请重试" };
}

function branchLabel(graph: AttackChainGraph, branchId: string): string {
	const branch = graph.branches.find((item) => item.id === branchId);
	return branch ? `${branch.id}「${branch.name}」` : branchId;
}

function defaultBranch(port: AttackChainPort): { branch?: AttackChainBranch; error?: string } {
	const graph = port.read();
	const active = activeAttackChainBranches(graph);
	if (active.length === 1) return { branch: active[0] };
	if (active.length > 1) {
		return {
			error: `当前有多个活跃分支：${active.map((branch) => `${branch.id}「${branch.name}」`).join("；")}，请用 attack_chain_branch action=list 查看后指定 branch_id`,
		};
	}
	const actor = port.actor();
	const created = mutate(port, (draft) => {
		if (activeAttackChainBranches(draft).length > 0) return { error: "并发创建了分支，请重试" };
		const result = createBranch(draft, { name: "main", createdBy: actor.name });
		return result.branch ? { value: result.branch } : { error: result.error };
	});
	return created.value ? { branch: created.value } : { error: created.error };
}

/** Tools shared by executors, verifiers, and the coordinator. */
export function createAttackChainTools(port: AttackChainPort): ToolDefinition[] {
	const branch = defineTool({
		name: "attack_chain_branch",
		label: "Attack-chain branch",
		description:
			"Manage attack-chain branches. action=list shows branches with status and node counts; action=create opens a new active branch (optionally forked from a parent) for parallel exploration; action=merge moves ONLY tool-verified nodes from the source into an active target and closes the source (open hypotheses stay behind); action=abandon closes a dead branch.",
		parameters: Type.Object({
			action: Type.Union([
				Type.Literal("list"),
				Type.Literal("create"),
				Type.Literal("merge"),
				Type.Literal("abandon"),
			]),
			name: Type.Optional(Type.String({ maxLength: 120, description: "New branch name (create)." })),
			parent_branch_id: Type.Optional(Type.String({ description: "Optional parent branch id (create)." })),
			branch_id: Type.Optional(Type.String({ description: "Source/abandoned branch id (merge/abandon)." })),
			target_branch_id: Type.Optional(Type.String({ description: "Target branch id (merge)." })),
		}),
		async execute(_id, params): Promise<AgentToolResult> {
			const actor = port.actor();
			if (params.action === "list") {
				const graph = port.read();
				if (graph.branches.length === 0) return ok("攻击链尚无分支。用 action=create 建立分支后再添加假设节点。");
				const lines = graph.branches.map((item) => {
					const count = graph.nodes.filter((node) => node.branchId === item.id).length;
					const verified = graph.nodes.filter(
						(node) => node.branchId === item.id && node.status === "verified",
					).length;
					const extra = item.status === "merged" ? `，已合入 ${item.mergedIntoBranchId ?? "?"}` : "";
					return `- ${item.id}「${item.name}」${item.status}${extra}，节点 ${count}（已确认 ${verified}）`;
				});
				return ok([`攻击链分支（rev ${graph.revision}）：`, ...lines].join("\n"));
			}
			if (params.action === "create") {
				const name = params.name?.trim();
				if (!name) return failure("create 需要非空 name");
				const result = mutate(port, (graph) => {
					const created = createBranch(graph, {
						name,
						parentBranchId: params.parent_branch_id?.trim() || null,
						createdBy: actor.name,
					});
					return created.branch ? { value: created.branch } : { error: created.error };
				});
				return result.value
					? ok(
							`已创建分支 ${result.value.id}「${result.value.name}」。下一步用 attack_chain_add 添加攻击链假设节点。`,
						)
					: failure(`创建分支失败：${result.error}`);
			}
			if (params.action === "merge") {
				const source = params.branch_id?.trim();
				const target = params.target_branch_id?.trim();
				if (!source || !target) return failure("merge 需要 branch_id（源）和 target_branch_id（目标）");
				const result = mutate(port, (graph) => {
					const merged = mergeAttackChainBranch(graph, {
						sourceBranchId: source,
						targetBranchId: target,
						by: actor.name,
					});
					if (merged.error) return { error: merged.error };
					return { value: { mergedNodeIds: merged.mergedNodeIds ?? [], leftBehind: merged.leftBehind ?? [] } };
				});
				if (!result.value) return failure(`合并分支失败：${result.error}`);
				return ok(
					[
						`已把 ${branchLabel(port.read(), target)} 并入：${result.value.mergedNodeIds.length} 个已确认节点（${result.value.mergedNodeIds.join("、") || "无"}）。`,
						...(result.value.leftBehind.length > 0
							? [
									`以下未验证假设留在已关闭的源分支，未带入主线：${result.value.leftBehind.join("、")}。如需推进请先在源分支中工具验证，再重新添加假设。`,
								]
							: []),
					].join("\n"),
				);
			}
			const target = params.branch_id?.trim();
			if (!target) return failure("abandon 需要 branch_id");
			const result = mutate(port, (graph) => {
				const abandoned = abandonAttackChainBranch(graph, { branchId: target, by: actor.name });
				return abandoned.branch ? { value: abandoned.branch } : { error: abandoned.error };
			});
			return result.value
				? ok(`已放弃分支 ${result.value.id}「${result.value.name}」。`)
				: failure(`放弃分支失败：${result.error}`);
		},
	});

	const add = defineTool({
		name: "attack_chain_add",
		label: "Add attack-chain hypothesis",
		description:
			"Add a hypothesis node to the attack-chain DAG at a kill-chain stage. It starts as an UNVERIFIED hypothesis. Parent nodes must be verified facts or your own working hypotheses: another member's unverified guess cannot be used as a premise. Use attack_chain_verify after the hypothesis is proven by a tool.",
		parameters: Type.Object({
			stage: StageSchema,
			title: Type.String({ minLength: 1, maxLength: 200 }),
			hypothesis: Type.String({ minLength: 1, maxLength: 4000 }),
			branch_id: Type.Optional(
				Type.String({ description: "Branch id; omitted uses the only active branch or creates main." }),
			),
			parent_ids: Type.Optional(
				Type.Array(Type.String(), { description: "Parent node ids this hypothesis builds on." }),
			),
		}),
		async execute(_id, params): Promise<AgentToolResult> {
			const actor = port.actor();
			let branchId = params.branch_id?.trim() || "";
			if (!branchId) {
				const resolved = defaultBranch(port);
				if (resolved.error || !resolved.branch) return failure(`添加假设失败：${resolved.error}`);
				branchId = resolved.branch.id;
			}
			const result = mutate(port, (graph) => {
				const added = addHypothesisNode(graph, {
					branchId,
					stage: params.stage,
					title: params.title,
					hypothesis: params.hypothesis,
					parentIds: params.parent_ids,
					createdBy: actor.name,
				});
				return added.node ? { value: added.node } : { error: added.error };
			});
			if (!result.value) return failure(`添加假设失败：${result.error}`);
			return ok(
				`已添加${attackChainStageLabel(params.stage)}阶段假设节点 ${result.value.id}「${result.value.title}」（状态：未验证猜想）。用工具验证后调用 attack_chain_verify 并附 evidence_refs 与 tool_call_id 才能确认为事实。`,
			);
		},
	});

	const verify = defineTool({
		name: "attack_chain_verify",
		label: "Verify attack-chain node",
		description:
			"Confirm a hypothesis as a fact ONLY with structured evidence_refs AND the tool_call_id of the call that produced them. Verifying is refused when the node is already refuted or the branch closed. Unverified assumptions never become chain facts.",
		parameters: Type.Object({
			node_id: Type.String({ minLength: 1 }),
			evidence_refs: Type.Array(EvidenceRefSchema, {
				minItems: 1,
				description: "Structured evidence from real tool output.",
			}),
			tool_call_id: Type.String({ minLength: 1, description: "Tool call id that produced the evidence." }),
		}),
		async execute(_id, params): Promise<AgentToolResult> {
			const actor = port.actor();
			const result = mutate(port, (graph) => {
				const verified = verifyAttackChainNode(graph, {
					nodeId: params.node_id.trim(),
					evidenceRefs: params.evidence_refs as SentinelSwarmEvidenceRef[],
					toolCallId: params.tool_call_id,
					verifiedBy: actor.name,
				});
				return verified.node ? { value: verified.node } : { error: verified.error };
			});
			return result.value
				? ok(
						`已用工具证据确认节点 ${result.value.id}「${result.value.title}」（工具调用 ${result.value.toolCallId}）。`,
					)
				: failure(`确认节点失败：${result.error}`);
		},
	});

	const refute = defineTool({
		name: "attack_chain_refute",
		label: "Refute attack-chain node",
		description: "Mark a hypothesis as refuted with a concrete reason, so nobody builds on it again.",
		parameters: Type.Object({
			node_id: Type.String({ minLength: 1 }),
			reason: Type.String({ minLength: 1, maxLength: 1000 }),
		}),
		async execute(_id, params): Promise<AgentToolResult> {
			const actor = port.actor();
			const result = mutate(port, (graph) => {
				const refuted = refuteAttackChainNode(graph, {
					nodeId: params.node_id.trim(),
					reason: params.reason,
					by: actor.name,
				});
				return refuted.node ? { value: refuted.node } : { error: refuted.error };
			});
			return result.value
				? ok(`已否定节点 ${result.value.id}「${result.value.title}」：${result.value.refuteReason}`)
				: failure(`否定节点失败：${result.error}`);
		},
	});

	const checkpoint = defineTool({
		name: "attack_chain_checkpoint",
		label: "Stage checkpoint",
		description:
			"Evaluate a kill-chain stage checkpoint before moving deeper. Passes only when the stage has at least one tool-verified node, every earlier occupied stage on the branch has a passed checkpoint, and no earlier stage still has open hypotheses.",
		parameters: Type.Object({
			stage: StageSchema,
			branch_id: Type.Optional(Type.String({ description: "Branch id; omitted uses the only active branch." })),
		}),
		async execute(_id, params): Promise<AgentToolResult> {
			const actor = port.actor();
			let branchId = params.branch_id?.trim() || "";
			if (!branchId) {
				const active = activeAttackChainBranches(port.read());
				if (active.length !== 1) {
					return failure(
						active.length === 0
							? "当前没有活跃分支，不能做阶段检查点"
							: `当前有多个活跃分支，请用 branch_id 指定：${active.map((item) => item.id).join("、")}`,
					);
				}
				branchId = (active[0] as AttackChainBranch).id;
			}
			const result = mutate(port, (graph) => {
				const evaluated = evaluateStageCheckpoint(graph, {
					branchId,
					stage: params.stage,
					createdBy: actor.name,
				});
				if (evaluated.error || !evaluated.checkpoint) return { error: evaluated.error ?? "检查点评估失败" };
				return { value: evaluated.checkpoint };
			});
			if (!result.value) return failure(`阶段检查点失败：${result.error}`);
			const checkpointValue = result.value;
			if (checkpointValue.passed) {
				return ok(
					`阶段「${attackChainStageLabel(checkpointValue.stage)}」检查点通过（${branchLabel(port.read(), checkpointValue.branchId)}，已确认节点 ${checkpointValue.verifiedNodeIds.join("、")}）。可以推进到下一阶段。`,
				);
			}
			return ok(
				[
					`阶段「${attackChainStageLabel(checkpointValue.stage)}」检查点未通过，暂不能深入：`,
					...checkpointValue.missing.map((item) => `- ${item}`),
				].join("\n"),
			);
		},
	});

	const view = defineTool({
		name: "attack_chain_view",
		label: "View attack chain",
		description:
			"Show the attack-chain DAG: verified facts first (usable as premises), then unverified hypotheses (never usable as facts), refuted nodes, and passed checkpoints. Use it to recover the chain after a long session.",
		parameters: Type.Object({
			branch_id: Type.Optional(Type.String({ description: "Limit nodes to one branch." })),
		}),
		async execute(_id, params): Promise<AgentToolResult> {
			const graph = port.read();
			const branchId = params.branch_id?.trim() || null;
			const nodes = branchId ? graph.nodes.filter((node) => node.branchId === branchId) : graph.nodes;
			if (nodes.length === 0 && graph.branches.length === 0) {
				return ok("攻击链为空。先用 attack_chain_branch create（可选）与 attack_chain_add 记录假设。");
			}
			const verified = nodes.filter((node) => node.status === "verified");
			const hypotheses = nodes.filter((node) => node.status === "hypothesis");
			const refuted = nodes.filter((node) => node.status === "refuted");
			const lines: string[] = [
				`攻击链（rev ${graph.revision}）：已确认 ${verified.length}｜待验证 ${hypotheses.length}｜已否定 ${refuted.length}`,
				...activeAttackChainBranches(graph).map((item) => `- 活跃分支 ${item.id}「${item.name}」`),
			];
			if (verified.length > 0) {
				lines.push("已确认（可作前提）：", ...verified.map((node) => `- ${formatAttackChainNodeLine(node)}`));
			}
			if (hypotheses.length > 0) {
				lines.push(
					"待验证猜想（未验证，禁止作为事实前提）：",
					...hypotheses.map((node) => `- ${formatAttackChainNodeLine(node)}（分支 ${node.branchId}）`),
				);
			}
			if (refuted.length > 0) {
				lines.push(
					"已否定：",
					...refuted.map((node) => `- ${formatAttackChainNodeLine(node)}：${node.refuteReason ?? ""}`),
				);
			}
			return ok(lines.join("\n"));
		},
	});

	return [branch, add, verify, refute, checkpoint, view];
}

/** Tool names in the order members should meet them, for prompts. */
export function attackChainToolNames(): string[] {
	return [
		"attack_chain_branch",
		"attack_chain_add",
		"attack_chain_verify",
		"attack_chain_refute",
		"attack_chain_checkpoint",
		"attack_chain_view",
	];
}

export function summarizeNode(node: AttackChainNode): string {
	return formatAttackChainNodeLine(node);
}
