import { describe, expect, test } from "vitest";
import type { SentinelSwarmAssignment, SentinelSwarmMember } from "../src/protocol.ts";
import {
	defaultPoolRoleForMemberRole,
	formatRolePoolSnapshot,
	inferPoolRoleForAssignment,
	planRoleTransitions,
	resolveMemberPoolRole,
	snapshotRolePool,
	validateRoleTransition,
} from "../src/swarm-role-pool.ts";

function member(
	id: string,
	role: SentinelSwarmMember["role"],
	overrides: Partial<SentinelSwarmMember> = {},
): SentinelSwarmMember {
	return {
		id,
		engineId: "e1",
		role,
		name: id,
		handle: id,
		groupName: null,
		presetId: null,
		presetName: null,
		workspace: null,
		sessionId: null,
		status: "waiting",
		stateReason: "idle",
		stateDetail: null,
		lastPostSeq: null,
		usage: null,
		vulns: 0,
		createdAt: 1,
		updatedAt: 1,
		removedAt: null,
		...overrides,
	};
}

function assignment(id: string, overrides: Partial<SentinelSwarmAssignment> = {}): SentinelSwarmAssignment {
	return {
		id,
		engineId: "e1",
		seq: 1,
		title: id,
		objective: "目标",
		target: null,
		objectId: null,
		kind: "general",
		ownerMemberId: "w1",
		ownerName: "w1",
		verifierMemberId: "v1",
		verifierName: "v1",
		scopeRules: "",
		criteria: [],
		requiresReview: true,
		sourceArtifactId: null,
		sourceReviewId: null,
		dependsOn: [],
		status: "assigned",
		latestArtifactId: null,
		latestReviewId: null,
		createdAt: 1,
		updatedAt: 1,
		...overrides,
	};
}

describe("swarm role pool", () => {
	test("defaults map existing roles onto the pool; coordinator has none", () => {
		expect(defaultPoolRoleForMemberRole("executor")).toBe("worker");
		expect(defaultPoolRoleForMemberRole("verifier")).toBe("validator");
		expect(defaultPoolRoleForMemberRole("coordinator")).toBeNull();
		expect(resolveMemberPoolRole(member("c", "coordinator"))).toBeNull();
		expect(resolveMemberPoolRole(member("e", "executor"))).toBe("worker");
		expect(resolveMemberPoolRole(member("e", "executor", { poolRole: "explorer" }))).toBe("explorer");
		// A mismatched stored profile never grants a capability the tool surface lacks.
		expect(resolveMemberPoolRole(member("e", "executor", { poolRole: "validator" }))).toBe("worker");
		expect(resolveMemberPoolRole(member("v", "verifier", { poolRole: "worker" }))).toBe("validator");
	});

	test("assignment hints pick explorer for recon-ish work and worker otherwise", () => {
		expect(inferPoolRoleForAssignment({ kind: "recon", title: "x", objective: "y" })).toBe("explorer");
		expect(inferPoolRoleForAssignment({ kind: "general", title: "Web 信息收集与画像", objective: "梳理资产" })).toBe(
			"explorer",
		);
		expect(inferPoolRoleForAssignment({ kind: "test", title: "RCE 利用", objective: "拿到 shell" })).toBe("worker");
	});

	test("snapshot counts supply, demand, saturation, and idle members", () => {
		const members = [member("c", "coordinator"), member("w1", "executor"), member("v1", "verifier")];
		const assignments = [
			assignment("a1", { kind: "recon", requiresReview: false }),
			assignment("a2", { kind: "test", requiresReview: false }),
		];
		const snapshot = snapshotRolePool({ members, assignments });
		expect(snapshot.counts).toEqual({ explorer: 0, worker: 1, validator: 1 });
		expect(snapshot.demand.explorer).toBe(1);
		expect(snapshot.demand.worker).toBe(1);
		expect(snapshot.saturated).toEqual(["explorer"]);
		expect(snapshot.idle).toEqual(["w1", "v1"]);
		expect(formatRolePoolSnapshot(snapshot)).toContain("探索者 0/1");
	});

	test("rebalancing moves an idle over-supplied executor to the demanded profile", () => {
		const members = [
			member("w1", "executor", { poolRole: "worker" }),
			member("w2", "executor", { poolRole: "worker", status: "working", stateReason: "working" }),
		];
		const assignments = [
			assignment("a1", { kind: "recon", requiresReview: false }),
			assignment("a2", { kind: "test", requiresReview: false }),
			assignment("a3", { kind: "test", requiresReview: false }),
			assignment("a4", { kind: "test", requiresReview: false }),
		];
		// Demand: explorer=1, worker=3; supply worker=2 → explorer demanded and worker
		// over-supplied, but worker demand (3) > worker supply (2), so no source.
		expect(planRoleTransitions({ members, assignments })).toEqual([]);
		const moreExplorerNeed = [
			assignment("a1", { kind: "recon", requiresReview: false }),
			assignment("a2", { kind: "recon", requiresReview: false }),
			assignment("a3", { kind: "test", requiresReview: false }),
		];
		// explorer demand 2 > 0, worker supply 2 >= worker demand 1 → move w1 to explorer.
		const transitions = planRoleTransitions({ members, assignments: moreExplorerNeed });
		expect(transitions).toHaveLength(1);
		expect(transitions[0]).toMatchObject({ memberId: "w1", from: "worker", to: "explorer" });
	});

	test("transitions respect member role, verifier switch, and assignment ownership", () => {
		expect(validateRoleTransition({ member: member("w1", "executor"), to: "explorer", assignments: [] })).toBeNull();
		expect(validateRoleTransition({ member: member("w1", "executor"), to: "validator", assignments: [] })).toContain(
			"只有验证者成员",
		);
		expect(validateRoleTransition({ member: member("v1", "verifier"), to: "worker", assignments: [] })).toContain(
			"验证者成员不能切换",
		);
		expect(
			validateRoleTransition({
				member: member("v1", "verifier"),
				to: "validator",
				assignments: [],
				verifiersEnabled: false,
			}),
		).toContain("已关闭独立验证者");
		expect(
			validateRoleTransition({
				member: member("v1", "verifier"),
				to: "validator",
				assignments: [assignment("a1", { ownerMemberId: "v1" })],
			}),
		).toContain("不能同时作为该分工的验证者");
		expect(validateRoleTransition({ member: member("c", "coordinator"), to: "worker", assignments: [] })).toContain(
			"协调者不属于角色池",
		);
	});
});
