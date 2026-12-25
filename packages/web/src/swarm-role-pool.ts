/**
 * Explorer-Worker-Validator dynamic role pool.
 *
 * The persistent member record keeps a coarse role (`executor` / `verifier`)
 * because that decides the tool surface and session model. Inside that surface
 * a member carries a pool profile that can change as the task DAG changes:
 *
 * - explorer: reconnaissance, enumeration, and profiling work. Read-heavy;
 *   every conclusion must bind evidence.
 * - worker: exploitation, implementation, and artifact production.
 * - validator: independent evidence review. Never validates its own artifact.
 *
 * Everything here is deterministic and side-effect free: the coordinator sees
 * the pool snapshot and transition plan, and the runtime validates a requested
 * transition before persisting it.
 */

import type {
	SentinelSwarmAssignment,
	SentinelSwarmMember,
	SentinelSwarmMemberRole,
	SentinelSwarmPoolRole,
} from "./protocol.ts";
import { evaluateTaskReadiness, isAssignmentOpen } from "./swarm-task-dag.ts";

export interface SwarmPoolRoleSpec {
	role: SentinelSwarmPoolRole;
	label: string;
	memberRole: SentinelSwarmMemberRole;
	capabilities: readonly string[];
	evidenceObligation: string;
}

export const SWARM_POOL_ROLE_SPECS: Record<SentinelSwarmPoolRole, SwarmPoolRoleSpec> = {
	explorer: {
		role: "explorer",
		label: "探索者",
		memberRole: "executor",
		capabilities: ["recon", "enumeration", "profiling", "hypothesis-generation"],
		evidenceObligation: "每条结论必须绑定原始证据引用；没有工具证据的发现只能标记为猜想，不得作为其他成员的前提。",
	},
	worker: {
		role: "worker",
		label: "执行者",
		memberRole: "executor",
		capabilities: ["exploitation", "implementation", "artifact-production"],
		evidenceObligation: "提交成果必须附带可复核的证据引用；提交候选成果不等于已确认。",
	},
	validator: {
		role: "validator",
		label: "验证者",
		memberRole: "verifier",
		capabilities: ["independent-review", "evidence-check", "vote"],
		evidenceObligation: "复核必须绑定 checked_evidence，不能复核自己提交的成果；多个验证者按票聚合结论。",
	},
};

const POOL_ROLE_ORDER: readonly SentinelSwarmPoolRole[] = ["explorer", "worker", "validator"];

export function isPoolRole(raw: unknown): raw is SentinelSwarmPoolRole {
	return raw === "explorer" || raw === "worker" || raw === "validator";
}

export function normalizePoolRole(raw: unknown): SentinelSwarmPoolRole | null {
	return isPoolRole(raw) ? raw : null;
}

export function poolRoleLabel(role: SentinelSwarmPoolRole): string {
	return SWARM_POOL_ROLE_SPECS[role].label;
}

/** Default profile for a member when no explicit pool role was persisted. */
export function defaultPoolRoleForMemberRole(role: SentinelSwarmMemberRole): SentinelSwarmPoolRole | null {
	if (role === "verifier") return "validator";
	if (role === "executor") return "worker";
	return null;
}

/** Effective pool profile of a member; coordinator has none. */
export function resolveMemberPoolRole(
	member: Pick<SentinelSwarmMember, "role" | "poolRole">,
): SentinelSwarmPoolRole | null {
	if (member.role === "coordinator") return null;
	const explicit = normalizePoolRole(member.poolRole);
	if (!explicit) return defaultPoolRoleForMemberRole(member.role);
	// A stored profile that contradicts the coarse role (e.g. a verifier stored as
	// worker by an old row) falls back to the role's default instead of granting
	// a capability the tool surface does not provide.
	return SWARM_POOL_ROLE_SPECS[explicit].memberRole === member.role
		? explicit
		: defaultPoolRoleForMemberRole(member.role);
}

const EXPLORER_HINTS = [
	"recon",
	"explore",
	"exploration",
	"enum",
	"enumeration",
	"discovery",
	"profile",
	"model",
	"audit",
	"侦察",
	"枚举",
	"发现",
	"梳理",
	"画像",
	"建模",
	"审计",
	"信息收集",
	"资产",
];

/**
 * Which executor profile an assignment suggests. This is a hint for the
 * coordinator and the role pool, never a hard restriction: the runtime only
 * enforces the evidence and independence rules.
 */
export function inferPoolRoleForAssignment(
	assignment: Pick<SentinelSwarmAssignment, "kind" | "title" | "objective">,
): "explorer" | "worker" {
	const kind = assignment.kind.trim().toLowerCase();
	if (EXPLORER_HINTS.includes(kind)) return "explorer";
	const text = `${assignment.title}\n${assignment.objective}`.toLowerCase();
	const hits = EXPLORER_HINTS.filter((hint) => text.includes(hint)).length;
	return hits >= 2 ? "explorer" : "worker";
}

export interface SwarmRolePoolSnapshot {
	counts: Record<SentinelSwarmPoolRole, number>;
	members: Array<{
		memberId: string;
		name: string;
		poolRole: SentinelSwarmPoolRole;
		status: SentinelSwarmMember["status"];
	}>;
	idle: string[];
	demand: Record<SentinelSwarmPoolRole, number>;
	saturated: SentinelSwarmPoolRole[];
}

/**
 * Supply/demand view of the pool. Demand counts ready open assignments per
 * inferred profile plus validators needed for artifacts awaiting review.
 */
export function snapshotRolePool(input: {
	members: readonly SentinelSwarmMember[];
	assignments: readonly SentinelSwarmAssignment[];
}): SwarmRolePoolSnapshot {
	const counts: Record<SentinelSwarmPoolRole, number> = { explorer: 0, worker: 0, validator: 0 };
	const demand: Record<SentinelSwarmPoolRole, number> = { explorer: 0, worker: 0, validator: 0 };
	const members: SwarmRolePoolSnapshot["members"] = [];
	const idle: string[] = [];
	for (const member of input.members) {
		if (member.status === "removed") continue;
		const poolRole = resolveMemberPoolRole(member);
		if (!poolRole) continue;
		counts[poolRole] += 1;
		members.push({ memberId: member.id, name: member.name, poolRole, status: member.status });
		if (member.status === "waiting" && member.stateReason === "idle") idle.push(member.id);
	}
	const ready = new Set(evaluateTaskReadiness(input.assignments).ready);
	for (const assignment of input.assignments) {
		if (!isAssignmentOpen(assignment) || assignment.status === "cancelled") continue;
		if (!ready.has(assignment.id)) continue;
		demand[inferPoolRoleForAssignment(assignment)] += 1;
		if (assignment.requiresReview && assignment.status !== "approved") demand.validator += 1;
	}
	const saturated = POOL_ROLE_ORDER.filter((role) => demand[role] > counts[role]);
	return { counts, members, idle, demand, saturated };
}

export interface SwarmRoleTransition {
	memberId: string;
	memberName: string;
	from: SentinelSwarmPoolRole;
	to: SentinelSwarmPoolRole;
	reason: string;
}

/**
 * Validate a requested profile change. Executors move freely between explorer
 * and worker; only a verifier member can act as validator because the tool
 * surface and session role are fixed at member creation. A validator may not
 * cover an assignment it owns.
 */
export function validateRoleTransition(input: {
	member: Pick<SentinelSwarmMember, "role" | "poolRole" | "id" | "name">;
	to: SentinelSwarmPoolRole;
	assignments: readonly SentinelSwarmAssignment[];
	verifiersEnabled?: boolean;
}): string | null {
	const target = SWARM_POOL_ROLE_SPECS[input.to];
	if (!target) return "无效的角色池角色";
	if (input.member.role === "coordinator") return "协调者不属于角色池，不能切换角色";
	if (target.memberRole !== input.member.role) {
		return input.to === "validator"
			? "只有验证者成员可以承担验证者角色（工具面与独立复核要求固定）"
			: "验证者成员不能切换为探索者或执行者";
	}
	if (input.to === "validator" && input.verifiersEnabled === false) {
		return "本工程已关闭独立验证者，不能切换到验证者角色";
	}
	if (input.to === "validator") {
		const own = input.assignments.find(
			(assignment) =>
				isAssignmentOpen(assignment) &&
				(assignment.ownerMemberId === input.member.id || assignment.verifierMemberId === input.member.id),
		);
		if (own && own.ownerMemberId === input.member.id) {
			return `成员 @${input.member.name} 仍是分工 ${own.id} 的负责人，不能同时作为该分工的验证者`;
		}
	}
	return null;
}

/**
 * Deterministic rebalancing plan: when ready work demands a profile the pool
 * has no idle member for, move an idle executor from the over-supplied profile.
 */
export function planRoleTransitions(input: {
	members: readonly SentinelSwarmMember[];
	assignments: readonly SentinelSwarmAssignment[];
	maxTransitions?: number;
}): SwarmRoleTransition[] {
	const snapshot = snapshotRolePool(input);
	const idleSet = new Set(snapshot.idle);
	const limit = Math.max(1, input.maxTransitions ?? 2);
	const transitions: SwarmRoleTransition[] = [];
	const byId = new Map(input.members.map((member) => [member.id, member]));
	for (const role of POOL_ROLE_ORDER) {
		if (snapshot.demand[role] <= snapshot.counts[role]) continue;
		if (role === "validator") continue; // validators are added/removed explicitly, never promoted
		const sourceRole: SentinelSwarmPoolRole = role === "explorer" ? "worker" : "explorer";
		if (snapshot.counts[sourceRole] <= snapshot.demand[sourceRole]) continue;
		const candidate = input.members.find((member) => {
			if (!idleSet.has(member.id)) return false;
			if (member.status === "removed") return false;
			if (resolveMemberPoolRole(member) !== sourceRole) return false;
			return validateRoleTransition({ member, to: role, assignments: input.assignments }) === null;
		});
		if (!candidate) continue;
		const live = byId.get(candidate.id);
		if (!live) continue;
		transitions.push({
			memberId: live.id,
			memberName: live.name,
			from: sourceRole,
			to: role,
			reason: `可执行事项需要 ${poolRoleLabel(role)}，空闲成员 @${live.name} 从${poolRoleLabel(sourceRole)}调整`,
		});
		if (transitions.length >= limit) break;
	}
	return transitions;
}

/** Roster/prompt text for the pool snapshot. */
export function formatRolePoolSnapshot(snapshot: SwarmRolePoolSnapshot): string {
	const parts = POOL_ROLE_ORDER.map(
		(role) => `${poolRoleLabel(role)} ${snapshot.counts[role]}/${snapshot.demand[role]}`,
	);
	const lines = [`【角色池】${parts.join("｜")}（供给/需求）`];
	if (snapshot.saturated.length > 0) {
		lines.push(
			`缺口：${snapshot.saturated.map((role) => poolRoleLabel(role)).join("、")}；可调整空闲成员或用 swarm_add_member 补充。`,
		);
	}
	return lines.join("\n");
}
