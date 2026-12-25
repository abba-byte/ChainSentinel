/**
 * Task DAG scheduling for Swarm assignments.
 *
 * Assignments are the unit of work. A dependency edge means "the dependent
 * assignment is not ready until every prerequisite assignment has settled
 * successfully" (approved, or submitted without requiring review). The DAG is
 * validated when edges are written (self, unknown, cycle) and evaluated
 * deterministically whenever the coordinator or the engine needs the ready set,
 * so scheduling never depends on a model deciding what is unblocked.
 */

import type { SentinelSwarmAssignment } from "./protocol.ts";

export interface TaskDagEdge {
	/** Prerequisite assignment id. */
	from: string;
	/** Dependent assignment id. */
	to: string;
}

export interface TaskDagStatus {
	ready: string[];
	blocked: Array<{ assignmentId: string; missing: string[] }>;
	settled: string[];
}

export interface TaskDagOrder {
	order: string[];
	cycles: string[][];
}

export function assignmentDependencies(assignment: Pick<SentinelSwarmAssignment, "dependsOn">): string[] {
	return Array.isArray(assignment.dependsOn) ? [...new Set(assignment.dependsOn)] : [];
}

/** Whether an assignment has settled successfully and can satisfy a dependency. */
export function isAssignmentSettledSuccessfully(assignment: SentinelSwarmAssignment): boolean {
	return assignment.status === "approved" || (assignment.status === "submitted" && !assignment.requiresReview);
}

/** Whether the assignment is still open work (not settled, not cancelled). */
export function isAssignmentOpen(assignment: SentinelSwarmAssignment): boolean {
	return (
		assignment.status !== "approved" &&
		assignment.status !== "cancelled" &&
		!(assignment.status === "submitted" && !assignment.requiresReview)
	);
}

export function buildTaskDag(assignments: readonly SentinelSwarmAssignment[]): {
	nodes: string[];
	edges: TaskDagEdge[];
} {
	const nodes = assignments.map((item) => item.id);
	const edges: TaskDagEdge[] = [];
	for (const assignment of assignments) {
		for (const dependency of assignmentDependencies(assignment)) {
			edges.push({ from: dependency, to: assignment.id });
		}
	}
	return { nodes, edges };
}

/** Find dependency cycles among assignments; returns each cycle as an id path. */
export function findDependencyCycles(assignments: readonly SentinelSwarmAssignment[]): string[][] {
	const dependencies = new Map<string, string[]>();
	for (const assignment of assignments) dependencies.set(assignment.id, assignmentDependencies(assignment));
	const state = new Map<string, "visiting" | "done">();
	const stack: string[] = [];
	const cycles: string[][] = [];
	const seen = new Set<string>();
	const visit = (id: string): void => {
		const current = state.get(id);
		if (current === "done") return;
		if (current === "visiting") {
			const start = stack.indexOf(id);
			const cycle = [...stack.slice(start), id];
			const key = [...cycle].sort().join("|");
			if (!seen.has(key)) {
				seen.add(key);
				cycles.push(cycle);
			}
			return;
		}
		state.set(id, "visiting");
		stack.push(id);
		for (const dependency of dependencies.get(id) ?? []) {
			if (dependencies.has(dependency)) visit(dependency);
		}
		stack.pop();
		state.set(id, "done");
	};
	for (const id of dependencies.keys()) visit(id);
	return cycles;
}

/** Topological order (prerequisites first) plus any cycles that prevent one. */
export function topologicalOrder(assignments: readonly SentinelSwarmAssignment[]): TaskDagOrder {
	const byId = new Map(assignments.map((item) => [item.id, item]));
	const indegree = new Map<string, number>();
	const dependents = new Map<string, string[]>();
	for (const assignment of assignments) {
		indegree.set(assignment.id, 0);
		dependents.set(assignment.id, []);
	}
	for (const assignment of assignments) {
		for (const dependency of assignmentDependencies(assignment)) {
			if (!byId.has(dependency)) continue;
			indegree.set(assignment.id, (indegree.get(assignment.id) ?? 0) + 1);
			dependents.get(dependency)?.push(assignment.id);
		}
	}
	const queue = assignments
		.filter((assignment) => (indegree.get(assignment.id) ?? 0) === 0)
		.map((assignment) => assignment.id);
	const order: string[] = [];
	while (queue.length > 0) {
		const id = queue.shift() as string;
		order.push(id);
		for (const dependent of dependents.get(id) ?? []) {
			const next = (indegree.get(dependent) ?? 0) - 1;
			indegree.set(dependent, next);
			if (next === 0) queue.push(dependent);
		}
	}
	const cycles = findDependencyCycles(assignments);
	return { order, cycles };
}

/**
 * Validate a candidate dependency list for one assignment. Returns a user-facing
 * error message, or null when the edge set is acceptable.
 */
export function validateAssignmentDependencies(input: {
	assignments: readonly SentinelSwarmAssignment[];
	assignmentId: string;
	dependsOn: readonly string[];
}): string | null {
	const unique = [...new Set(input.dependsOn.map((item) => item.trim()).filter(Boolean))];
	if (unique.length === 0) return null;
	if (unique.length > 20) return "依赖分工数量不能超过 20 条";
	const byId = new Map(input.assignments.map((item) => [item.id, item]));
	for (const dependency of unique) {
		if (dependency === input.assignmentId) return "分工不能依赖自身";
		if (!byId.has(dependency)) return `依赖的分工 ${dependency} 不存在`;
	}
	const candidate = input.assignments.map((item) =>
		item.id === input.assignmentId ? { ...item, dependsOn: unique } : item,
	);
	if (!byId.has(input.assignmentId)) {
		candidate.push({
			...emptyCandidate(input.assignmentId),
			dependsOn: unique,
		});
	}
	const cycles = findDependencyCycles(candidate);
	if (cycles.length > 0) {
		return `分工依赖存在循环：${cycles[0]?.join(" → ")}`;
	}
	return null;
}

function emptyCandidate(assignmentId: string): SentinelSwarmAssignment {
	return {
		id: assignmentId,
		engineId: "",
		seq: 0,
		title: "",
		objective: "",
		target: null,
		objectId: null,
		kind: "general",
		ownerMemberId: "",
		ownerName: "",
		verifierMemberId: null,
		verifierName: null,
		scopeRules: "",
		criteria: [],
		requiresReview: true,
		sourceArtifactId: null,
		sourceReviewId: null,
		dependsOn: [],
		status: "assigned",
		latestArtifactId: null,
		latestReviewId: null,
		createdAt: 0,
		updatedAt: 0,
	};
}

/** Deterministic ready / blocked / settled partition for the current board state. */
export function evaluateTaskReadiness(assignments: readonly SentinelSwarmAssignment[]): TaskDagStatus {
	const byId = new Map(assignments.map((item) => [item.id, item]));
	const ready: string[] = [];
	const blocked: Array<{ assignmentId: string; missing: string[] }> = [];
	const settled: string[] = [];
	for (const assignment of assignments) {
		if (assignment.status === "cancelled") continue;
		if (!isAssignmentOpen(assignment)) {
			settled.push(assignment.id);
			continue;
		}
		const missing = assignmentDependencies(assignment).filter((dependency) => {
			const prerequisite = byId.get(dependency);
			return !prerequisite || !isAssignmentSettledSuccessfully(prerequisite);
		});
		if (missing.length === 0) ready.push(assignment.id);
		else blocked.push({ assignmentId: assignment.id, missing });
	}
	return { ready, blocked, settled };
}

/** Assignments that became ready between two board states (used to wake owners after approvals). */
export function newlyReadyAssignments(
	previous: readonly SentinelSwarmAssignment[],
	next: readonly SentinelSwarmAssignment[],
): string[] {
	const before = new Set(evaluateTaskReadiness(previous).ready);
	return evaluateTaskReadiness(next).ready.filter((id) => !before.has(id));
}

/** Compact DAG view for coordinator prompts: ready, blocked, and dependency edges. */
export function formatTaskDagStatus(
	assignments: readonly SentinelSwarmAssignment[],
	options: { includeSettled?: boolean } = {},
): string {
	const active = assignments.filter((item) => item.status !== "cancelled");
	if (active.length === 0) return "（尚无分工）";
	const status = evaluateTaskReadiness(active);
	const byId = new Map(active.map((item) => [item.id, item]));
	const lines: string[] = ["【任务 DAG】"];
	const edgeLines = active
		.filter((item) => assignmentDependencies(item).length > 0)
		.map(
			(item) =>
				`- ${assignmentDependencies(item).join("、")} → ${item.id}「${item.title}」（${item.status === "assigned" ? "未开始" : item.status}）`,
		);
	if (edgeLines.length > 0) {
		lines.push("依赖关系：", ...edgeLines);
	} else {
		lines.push("依赖关系：无（所有分工相互独立）");
	}
	lines.push(
		`可执行：${status.ready.length > 0 ? status.ready.map((id) => `${id}「${byId.get(id)?.title ?? ""}」`).join("；") : "无"}`,
	);
	if (status.blocked.length > 0) {
		lines.push(
			"等待前置依赖：",
			...status.blocked.map(
				(item) =>
					`- ${item.assignmentId}「${byId.get(item.assignmentId)?.title ?? ""}」等待 ${item.missing.join("、")}`,
			),
		);
	}
	if (options.includeSettled) {
		lines.push(`已结案：${status.settled.length} 项`);
	}
	return lines.join("\n");
}
