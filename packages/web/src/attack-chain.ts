/**
 * Structured attack-chain DAG.
 *
 * An engagement's reasoning is no longer a paragraph in a report: it is a
 * graph of hypothesis nodes grouped by kill-chain stage, belonging to branches
 * that can be explored in parallel, merged, or abandoned. Three rules make the
 * graph trustworthy:
 *
 * - A hypothesis is only a hypothesis. `verifyNode` requires both structured
 *   evidence references and a tool-call id, so an assumption cannot become a
 *   confirmed link by an agent asserting it.
 * - Stage checkpoints (`evaluateStageCheckpoint`) only pass when the stage has
 *   at least one tool-verified node, every earlier occupied stage on the same
 *   branch has a passed checkpoint, and no earlier stage still has open
 *   hypotheses.
 * - A branch merge only carries verified nodes into the target branch; open
 *   hypotheses stay behind on the closed source branch and never silently
 *   become part of the main chain.
 *
 * `buildChainSnapshot` renders a bounded text summary used when a long
 * reasoning session is recovered (wake prompts, coordinator brief, after
 * context compaction): confirmed links and evidence come first, hypotheses are
 * labelled as unverified so they cannot be mistaken for facts.
 */

import type { SentinelSwarmEvidenceRef } from "./protocol.ts";

export const ATTACK_CHAIN_STAGES = [
	"recon",
	"initial_access",
	"execution",
	"persistence",
	"privilege_escalation",
	"lateral_movement",
	"collection",
	"exfiltration",
	"impact",
] as const;

export type AttackChainStage = (typeof ATTACK_CHAIN_STAGES)[number];

const STAGE_LABELS: Record<AttackChainStage, string> = {
	recon: "侦察",
	initial_access: "初始访问",
	execution: "执行",
	persistence: "持久化",
	privilege_escalation: "权限提升",
	lateral_movement: "横向移动",
	collection: "收集",
	exfiltration: "外带",
	impact: "影响",
};

export function attackChainStageLabel(stage: AttackChainStage): string {
	return STAGE_LABELS[stage];
}

export function normalizeAttackChainStage(raw: unknown): AttackChainStage | null {
	if (typeof raw !== "string") return null;
	const value = raw
		.trim()
		.toLowerCase()
		.replace(/[\s-]+/g, "_");
	return (ATTACK_CHAIN_STAGES as readonly string[]).includes(value) ? (value as AttackChainStage) : null;
}

export function stageIndex(stage: AttackChainStage): number {
	return ATTACK_CHAIN_STAGES.indexOf(stage);
}

export type AttackChainNodeStatus = "hypothesis" | "verified" | "refuted";

export interface AttackChainNode {
	id: string;
	engineId: string;
	branchId: string;
	stage: AttackChainStage;
	title: string;
	hypothesis: string;
	status: AttackChainNodeStatus;
	evidenceRefs: SentinelSwarmEvidenceRef[];
	/** Tool call that verified this node; required before status can become `verified`. */
	toolCallId: string | null;
	parentIds: string[];
	/** Branch the node was created on (kept after a merge moves the node). */
	originBranchId: string;
	createdBy: string;
	verifiedBy: string | null;
	verifiedAt: number | null;
	refuteReason: string | null;
	createdAt: number;
	updatedAt: number;
}

export type AttackChainBranchStatus = "active" | "merged" | "abandoned";

export interface AttackChainBranch {
	id: string;
	engineId: string;
	name: string;
	status: AttackChainBranchStatus;
	parentBranchId: string | null;
	mergedIntoBranchId: string | null;
	createdBy: string;
	createdAt: number;
	updatedAt: number;
}

export interface AttackChainCheckpoint {
	id: string;
	engineId: string;
	branchId: string;
	stage: AttackChainStage;
	passed: boolean;
	verifiedNodeIds: string[];
	missing: string[];
	createdBy: string;
	createdAt: number;
}

export interface AttackChainGraph {
	engineId: string;
	branches: AttackChainBranch[];
	nodes: AttackChainNode[];
	checkpoints: AttackChainCheckpoint[];
	revision: number;
	updatedAt: number;
}

export function emptyAttackChainGraph(engineId: string, now = Date.now()): AttackChainGraph {
	return { engineId, branches: [], nodes: [], checkpoints: [], revision: 1, updatedAt: now };
}

function nextId(prefix: string, existing: readonly { id: string }[]): string {
	for (let index = existing.length + 1; ; index += 1) {
		const candidate = `${prefix}-${index}`;
		if (!existing.some((item) => item.id === candidate)) return candidate;
	}
}

export function createBranch(
	graph: AttackChainGraph,
	input: { name: string; parentBranchId?: string | null; createdBy: string; now?: number },
): { branch?: AttackChainBranch; error?: string } {
	const name = input.name.trim().slice(0, 120);
	if (!name) return { error: "分支名称不能为空" };
	if (graph.branches.some((branch) => branch.status === "active" && branch.name === name)) {
		return { error: `已存在同名活跃分支「${name}」` };
	}
	const parent = input.parentBranchId
		? graph.branches.find((branch) => branch.id === input.parentBranchId)
		: undefined;
	if (input.parentBranchId && !parent) return { error: `父分支 ${input.parentBranchId} 不存在` };
	if (parent && parent.status !== "active") return { error: `父分支 ${parent.id} 不是活跃分支` };
	const now = input.now ?? Date.now();
	const branch: AttackChainBranch = {
		id: nextId("branch", graph.branches),
		engineId: graph.engineId,
		name,
		status: "active",
		parentBranchId: parent?.id ?? null,
		mergedIntoBranchId: null,
		createdBy: input.createdBy,
		createdAt: now,
		updatedAt: now,
	};
	graph.branches.push(branch);
	graph.revision += 1;
	graph.updatedAt = now;
	return { branch };
}

export function addHypothesisNode(
	graph: AttackChainGraph,
	input: {
		branchId: string;
		stage: AttackChainStage | string;
		title: string;
		hypothesis: string;
		parentIds?: readonly string[];
		createdBy: string;
		now?: number;
	},
): { node?: AttackChainNode; error?: string } {
	const branch = graph.branches.find((item) => item.id === input.branchId);
	if (!branch) return { error: `分支 ${input.branchId} 不存在` };
	if (branch.status !== "active") return { error: `分支 ${branch.id} 已关闭（${branch.status}），不能新增假设` };
	const stage = normalizeAttackChainStage(input.stage);
	if (!stage) return { error: `无效攻击链阶段：${String(input.stage)}` };
	const title = input.title.trim().slice(0, 200);
	const hypothesis = input.hypothesis.trim().slice(0, 4000);
	if (!title || !hypothesis) return { error: "假设节点必须包含标题和说明" };
	const parentIds = [...new Set((input.parentIds ?? []).map((id) => id.trim()).filter(Boolean))];
	for (const parentId of parentIds) {
		const parent = graph.nodes.find((node) => node.id === parentId);
		if (!parent) return { error: `父节点 ${parentId} 不存在` };
		if (parent.status === "refuted") return { error: `父节点 ${parentId} 已被否定，不能在其上建立假设` };
		if (parent.status === "hypothesis" && parent.createdBy !== input.createdBy) {
			return {
				error: `父节点 ${parentId} 仍是其他成员（${parent.createdBy}）的未验证猜想，禁止把无证据假设当作前提；请先调用 attack_chain_verify 用工具验证`,
			};
		}
	}
	const now = input.now ?? Date.now();
	const node: AttackChainNode = {
		id: nextId("node", graph.nodes),
		engineId: graph.engineId,
		branchId: branch.id,
		stage,
		title,
		hypothesis,
		status: "hypothesis",
		evidenceRefs: [],
		toolCallId: null,
		parentIds,
		originBranchId: branch.id,
		createdBy: input.createdBy,
		verifiedBy: null,
		verifiedAt: null,
		refuteReason: null,
		createdAt: now,
		updatedAt: now,
	};
	graph.nodes.push(node);
	graph.revision += 1;
	graph.updatedAt = now;
	return { node };
}

function normalizeRefs(raw: readonly SentinelSwarmEvidenceRef[] | undefined): SentinelSwarmEvidenceRef[] {
	if (!Array.isArray(raw)) return [];
	const out: SentinelSwarmEvidenceRef[] = [];
	for (const item of raw.slice(0, 30)) {
		if (!item || typeof item.ref !== "string") continue;
		const ref = item.ref.trim().slice(0, 1000);
		if (!ref) continue;
		const kind =
			item.kind === "file" ||
			item.kind === "vuln" ||
			item.kind === "asset" ||
			item.kind === "command" ||
			item.kind === "url" ||
			item.kind === "session" ||
			item.kind === "other"
				? item.kind
				: "other";
		const label = typeof item.label === "string" && item.label.trim() ? item.label.trim().slice(0, 160) : undefined;
		out.push(label ? { kind, ref, label } : { kind, ref });
	}
	return out;
}

/**
 * Confirm a hypothesis ONLY with structured evidence and a tool-call id. This
 * is the runtime seam against unverified assumptions becoming chain facts.
 */
export function verifyAttackChainNode(
	graph: AttackChainGraph,
	input: {
		nodeId: string;
		evidenceRefs: readonly SentinelSwarmEvidenceRef[];
		toolCallId: string;
		verifiedBy: string;
		now?: number;
	},
): { node?: AttackChainNode; error?: string } {
	const node = graph.nodes.find((item) => item.id === input.nodeId);
	if (!node) return { error: `节点 ${input.nodeId} 不存在` };
	if (node.status === "refuted") return { error: `节点 ${node.id} 已被否定，不能确认为事实` };
	if (node.status === "verified") return { error: `节点 ${node.id} 已确认，无需重复验证` };
	const branch = graph.branches.find((item) => item.id === node.branchId);
	if (branch?.status === "abandoned") return { error: `节点所在分支 ${branch.id} 已放弃，不能验证` };
	const evidenceRefs = normalizeRefs(input.evidenceRefs);
	if (evidenceRefs.length === 0) {
		return { error: "验证假设必须提供至少一条结构化证据引用（evidence_refs）；无证据假设不能确认为事实" };
	}
	const toolCallId = input.toolCallId.trim();
	if (!toolCallId) {
		return { error: "验证假设必须提供工具调用凭据 tool_call_id（证据必须来自实际工具输出）" };
	}
	const now = input.now ?? Date.now();
	node.status = "verified";
	node.evidenceRefs = evidenceRefs;
	node.toolCallId = toolCallId;
	node.verifiedBy = input.verifiedBy;
	node.verifiedAt = now;
	node.updatedAt = now;
	graph.revision += 1;
	graph.updatedAt = now;
	return { node };
}

export function refuteAttackChainNode(
	graph: AttackChainGraph,
	input: { nodeId: string; reason: string; by: string; now?: number },
): { node?: AttackChainNode; error?: string } {
	const node = graph.nodes.find((item) => item.id === input.nodeId);
	if (!node) return { error: `节点 ${input.nodeId} 不存在` };
	const reason = input.reason.trim().slice(0, 1000);
	if (!reason) return { error: "否定节点必须写明原因" };
	const now = input.now ?? Date.now();
	node.status = "refuted";
	node.refuteReason = `${input.by}：${reason}`;
	node.updatedAt = now;
	graph.revision += 1;
	graph.updatedAt = now;
	return { node };
}

/** A node counts as a checkpoint fact only if verified with evidence and tool provenance. */
export function isVerifiedChainFact(node: AttackChainNode): boolean {
	return node.status === "verified" && node.evidenceRefs.length > 0 && Boolean(node.toolCallId);
}

export function evaluateStageCheckpoint(
	graph: AttackChainGraph,
	input: { branchId: string; stage: AttackChainStage | string; createdBy: string; now?: number },
): { checkpoint?: AttackChainCheckpoint; passed: boolean; missing: string[]; error?: string } {
	const branch = graph.branches.find((item) => item.id === input.branchId);
	if (!branch) return { passed: false, missing: [], error: `分支 ${input.branchId} 不存在` };
	if (branch.status !== "active") {
		return { passed: false, missing: [], error: `分支 ${branch.id} 不是活跃分支（${branch.status}）` };
	}
	const stage = normalizeAttackChainStage(input.stage);
	if (!stage) return { passed: false, missing: [], error: `无效攻击链阶段：${String(input.stage)}` };
	const now = input.now ?? Date.now();
	const branchNodes = graph.nodes.filter((node) => node.branchId === branch.id);
	const currentIndex = stageIndex(stage);
	const missing: string[] = [];
	const verifiedNodeIds: string[] = [];

	for (const node of branchNodes) {
		if (node.stage !== stage) continue;
		if (isVerifiedChainFact(node)) verifiedNodeIds.push(node.id);
		else if (node.status === "hypothesis") {
			missing.push(
				`阶段「${attackChainStageLabel(stage)}」仍有未验证假设 ${node.id}「${node.title}」，请先用工具验证或否定`,
			);
		}
	}
	if (verifiedNodeIds.length === 0) {
		missing.push(`阶段「${attackChainStageLabel(stage)}」还没有经工具验证的节点（需 evidence_refs + tool_call_id）`);
	}
	for (const prior of ATTACK_CHAIN_STAGES.slice(0, currentIndex)) {
		const occupied = branchNodes.some((node) => node.stage === prior && node.status !== "refuted");
		if (!occupied) continue;
		const passed = graph.checkpoints.some(
			(checkpoint) => checkpoint.branchId === branch.id && checkpoint.stage === prior && checkpoint.passed,
		);
		if (!passed) {
			missing.push(`前置阶段「${attackChainStageLabel(prior)}」尚未通过检查点`);
		}
		const openHypotheses = branchNodes.filter((node) => node.stage === prior && node.status === "hypothesis");
		if (openHypotheses.length > 0) {
			missing.push(
				`前置阶段「${attackChainStageLabel(prior)}」仍有未验证假设：${openHypotheses.map((node) => node.id).join("、")}`,
			);
		}
	}
	const checkpoint: AttackChainCheckpoint = {
		id: nextId("checkpoint", graph.checkpoints),
		engineId: graph.engineId,
		branchId: branch.id,
		stage,
		passed: missing.length === 0,
		verifiedNodeIds,
		missing,
		createdBy: input.createdBy,
		createdAt: now,
	};
	graph.checkpoints.push(checkpoint);
	graph.revision += 1;
	graph.updatedAt = now;
	return { checkpoint, passed: checkpoint.passed, missing };
}

/**
 * Merge verified nodes of an active source branch into an active target
 * branch. Open hypotheses and refuted nodes stay on the source branch, which
 * becomes `merged` and can no longer receive work.
 */
export function mergeAttackChainBranch(
	graph: AttackChainGraph,
	input: { sourceBranchId: string; targetBranchId: string; by: string; now?: number },
): { mergedNodeIds?: string[]; leftBehind?: string[]; error?: string } {
	if (input.sourceBranchId === input.targetBranchId) return { error: "不能把分支合并到自身" };
	const source = graph.branches.find((branch) => branch.id === input.sourceBranchId);
	const target = graph.branches.find((branch) => branch.id === input.targetBranchId);
	if (!source) return { error: `源分支 ${input.sourceBranchId} 不存在` };
	if (!target) return { error: `目标分支 ${input.targetBranchId} 不存在` };
	if (source.status !== "active") return { error: `源分支 ${source.id} 不是活跃分支（${source.status}）` };
	if (target.status !== "active") return { error: `目标分支 ${target.id} 不是活跃分支（${target.status}）` };
	const now = input.now ?? Date.now();
	const mergedNodeIds: string[] = [];
	const leftBehind: string[] = [];
	for (const node of graph.nodes) {
		if (node.branchId !== source.id) continue;
		if (isVerifiedChainFact(node)) {
			node.branchId = target.id;
			node.updatedAt = now;
			mergedNodeIds.push(node.id);
		} else if (node.status === "hypothesis") {
			leftBehind.push(node.id);
		}
	}
	source.status = "merged";
	source.mergedIntoBranchId = target.id;
	source.updatedAt = now;
	graph.revision += 1;
	graph.updatedAt = now;
	return { mergedNodeIds, leftBehind };
}

export function abandonAttackChainBranch(
	graph: AttackChainGraph,
	input: { branchId: string; by: string; now?: number },
): { branch?: AttackChainBranch; error?: string } {
	const branch = graph.branches.find((item) => item.id === input.branchId);
	if (!branch) return { error: `分支 ${input.branchId} 不存在` };
	if (branch.status !== "active") return { error: `分支 ${branch.id} 不是活跃分支（${branch.status}）` };
	const now = input.now ?? Date.now();
	branch.status = "abandoned";
	branch.updatedAt = now;
	graph.revision += 1;
	graph.updatedAt = now;
	return { branch };
}

export function activeAttackChainBranches(graph: AttackChainGraph): AttackChainBranch[] {
	return graph.branches.filter((branch) => branch.status === "active");
}

export function chainVerifiedFacts(graph: AttackChainGraph): AttackChainNode[] {
	return graph.nodes.filter(isVerifiedChainFact);
}

export function chainOpenHypotheses(graph: AttackChainGraph): AttackChainNode[] {
	return graph.nodes.filter((node) => node.status === "hypothesis");
}

function clip(raw: string, max: number): string {
	const text = raw.trim().replace(/\s+/g, " ");
	return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
}

/**
 * Bounded, deterministic snapshot for long-context recovery. Verified links
 * and their evidence come first; open hypotheses are explicitly marked as
 * unverified and never presented as facts.
 */
export function buildAttackChainSnapshot(graph: AttackChainGraph, options: { maxChars?: number } = {}): string {
	const maxChars = Math.max(200, options.maxChars ?? 3000);
	const verified = chainVerifiedFacts(graph);
	const hypotheses = chainOpenHypotheses(graph);
	const refuted = graph.nodes.filter((node) => node.status === "refuted");
	const branches = activeAttackChainBranches(graph);
	const branchName = new Map(graph.branches.map((branch) => [branch.id, branch.name]));
	const lines: string[] = [];
	lines.push(
		`【攻击链快照】rev ${graph.revision}｜已确认 ${verified.length}｜待验证猜想 ${hypotheses.length}｜已否定 ${refuted.length}`,
	);
	lines.push(
		`活跃分支：${branches.length > 0 ? branches.map((branch) => `${branch.id}「${branch.name}」`).join("；") : "无"}`,
	);
	lines.push("已确认（工具验证，可作前提）：");
	if (verified.length === 0) lines.push("（暂无）");
	for (const node of [...verified].sort(
		(a, b) => stageIndex(a.stage) - stageIndex(b.stage) || a.id.localeCompare(b.id),
	)) {
		const evidence = node.evidenceRefs
			.slice(0, 3)
			.map((ref) => `${ref.kind}:${ref.ref}`)
			.join("、");
		lines.push(
			`- ${node.id} [${attackChainStageLabel(node.stage)}]「${clip(node.title, 60)}」证据：${clip(evidence, 160)}（工具调用 ${node.toolCallId}）`,
		);
	}
	const passedCheckpoints = graph.checkpoints.filter((checkpoint) => checkpoint.passed);
	if (passedCheckpoints.length > 0) {
		lines.push("已通过阶段检查点：");
		for (const checkpoint of passedCheckpoints) {
			lines.push(
				`- ${checkpoint.branchId}「${branchName.get(checkpoint.branchId) ?? "?"}」${attackChainStageLabel(checkpoint.stage)}（节点 ${checkpoint.verifiedNodeIds.join("、")}）`,
			);
		}
	}
	if (hypotheses.length > 0) {
		lines.push("待验证猜想（未验证，禁止作为事实前提引用，必须先工具验证）：");
		for (const node of hypotheses.slice(0, 12)) {
			lines.push(
				`- [猜想·未验证] ${node.id} [${attackChainStageLabel(node.stage)}]「${clip(node.title, 60)}」分支 ${node.branchId}（${branchName.get(node.branchId) ?? "?"}）`,
			);
		}
		if (hypotheses.length > 12) lines.push(`- 另有 ${hypotheses.length - 12} 条猜想未列出`);
	}
	let text = lines.join("\n");
	if (text.length > maxChars) {
		text = `${text.slice(0, Math.max(0, maxChars - 20))}\n…（快照已截断）`;
	}
	return text;
}

export function serializeAttackChain(graph: AttackChainGraph): string {
	return JSON.stringify(graph);
}

/** Parse a stored graph snapshot; returns null on any malformed input. */
export function deserializeAttackChain(raw: string, engineId: string): AttackChainGraph | null {
	try {
		const parsed = JSON.parse(raw) as Partial<AttackChainGraph>;
		if (!parsed || parsed.engineId !== engineId) return null;
		if (!Array.isArray(parsed.branches) || !Array.isArray(parsed.nodes) || !Array.isArray(parsed.checkpoints)) {
			return null;
		}
		return {
			engineId,
			branches: parsed.branches,
			nodes: parsed.nodes,
			checkpoints: parsed.checkpoints,
			revision: typeof parsed.revision === "number" ? parsed.revision : 1,
			updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
		};
	} catch {
		return null;
	}
}

export function formatAttackChainNodeLine(node: AttackChainNode): string {
	const status = node.status === "verified" ? "已确认" : node.status === "refuted" ? "已否定" : "猜想·未验证";
	return `${node.id} [${attackChainStageLabel(node.stage)}]「${node.title}」${status}${node.toolCallId ? `（工具 ${node.toolCallId}）` : ""}`;
}
