import { describe, expect, test } from "vitest";
import type { SentinelSwarmAssignment, SentinelSwarmAssignmentStatus } from "../src/protocol.ts";
import {
	assignmentDependencies,
	buildTaskDag,
	evaluateTaskReadiness,
	findDependencyCycles,
	formatTaskDagStatus,
	newlyReadyAssignments,
	topologicalOrder,
	validateAssignmentDependencies,
} from "../src/swarm-task-dag.ts";

function assignment(id: string, overrides: Partial<SentinelSwarmAssignment> = {}): SentinelSwarmAssignment {
	return {
		id,
		engineId: "e1",
		seq: 1,
		title: `任务 ${id}`,
		objective: "目标",
		target: null,
		objectId: null,
		kind: "general",
		ownerMemberId: "m1",
		ownerName: "alice",
		verifierMemberId: "m2",
		verifierName: "auditor",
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

describe("swarm task DAG", () => {
	test("validates self, unknown, duplicate, and cyclic dependencies", () => {
		const a = assignment("a", { dependsOn: ["b"] });
		const b = assignment("b", { dependsOn: ["a"] });
		expect(validateAssignmentDependencies({ assignments: [a], assignmentId: "a", dependsOn: ["a"] })).toContain(
			"不能依赖自身",
		);
		expect(validateAssignmentDependencies({ assignments: [a], assignmentId: "a", dependsOn: ["ghost"] })).toContain(
			"不存在",
		);
		expect(validateAssignmentDependencies({ assignments: [a, b], assignmentId: "a", dependsOn: ["b"] })).toContain(
			"循环",
		);
		expect(validateAssignmentDependencies({ assignments: [a, b], assignmentId: "c", dependsOn: [] })).toBeNull();
		const c = assignment("c", { dependsOn: ["a"] });
		expect(validateAssignmentDependencies({ assignments: [a, b, c], assignmentId: "c", dependsOn: ["a"] })).toContain(
			"循环",
		);
		expect(
			validateAssignmentDependencies({
				assignments: [assignment("x"), assignment("y")],
				assignmentId: "x",
				dependsOn: ["y", "y"],
			}),
		).toBeNull();
	});

	test("finds every distinct cycle in a larger graph", () => {
		const items = [
			assignment("a", { dependsOn: ["c"] }),
			assignment("b", { dependsOn: ["a"] }),
			assignment("c", { dependsOn: ["b"] }),
			assignment("d", { dependsOn: ["d"] }),
		];
		const cycles = findDependencyCycles(items);
		expect(cycles.length).toBeGreaterThanOrEqual(2);
		expect(topologicalOrder(items).cycles.length).toBe(cycles.length);
	});

	test("topological order places prerequisites first", () => {
		const items = [assignment("c", { dependsOn: ["b"] }), assignment("b", { dependsOn: ["a"] }), assignment("a")];
		expect(topologicalOrder(items)).toEqual({ order: ["a", "b", "c"], cycles: [] });
		expect(buildTaskDag(items).edges).toEqual([
			{ from: "b", to: "c" },
			{ from: "a", to: "b" },
		]);
	});

	test("readiness requires dependencies to settle successfully", () => {
		const statuses: Array<[string, SentinelSwarmAssignmentStatus, boolean]> = [
			["assigned", "assigned", false],
			["in_progress", "in_progress", false],
			["submitted", "submitted", false],
			["approved", "approved", false],
			["cancelled", "cancelled", false],
			["submitted_noreview", "submitted", true],
		];
		for (const [id, status, reviewFree] of statuses) {
			const a = assignment(id, { status, requiresReview: !reviewFree });
			const b = assignment("b", { dependsOn: [id] });
			const readiness = evaluateTaskReadiness([a, b]);
			const expectedReady = status === "approved" || (status === "submitted" && reviewFree);
			expect(readiness.ready.includes("b"), `${status}/${reviewFree}`).toBe(expectedReady);
			if (status === "assigned") {
				expect(readiness.blocked.find((item) => item.assignmentId === "b")?.missing).toEqual([id]);
			}
		}
	});

	test("newly ready assignments are exactly the ones unblocked by an approval", () => {
		const before = [
			assignment("a", { status: "approved" }),
			assignment("b", { status: "assigned", dependsOn: ["a"] }),
			assignment("c", { status: "assigned", dependsOn: ["b"] }),
			assignment("d", { status: "assigned" }),
		];
		const after = [
			assignment("a", { status: "approved" }),
			assignment("b", { status: "approved", dependsOn: ["a"] }),
			assignment("c", { status: "assigned", dependsOn: ["b"] }),
			assignment("d", { status: "assigned" }),
		];
		expect(newlyReadyAssignments(before, after)).toEqual(["c"]);
	});

	test("DAG status text separates ready work from blocked work", () => {
		const items = [
			assignment("a", { title: "侦察", status: "assigned" }),
			assignment("b", { title: "利用", dependsOn: ["a"] }),
		];
		const text = formatTaskDagStatus(items);
		expect(text).toContain("a → b");
		expect(text).toContain("可执行：a「侦察」");
		expect(text).toContain("等待 a");
		expect(assignmentDependencies(items[1] as SentinelSwarmAssignment)).toEqual(["a"]);
	});
});
