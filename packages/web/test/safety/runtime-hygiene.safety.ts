/**
 * Safety regression: Swarm prompts, board formatting, local-board trust, and the
 * deterministic runtime guard.
 *
 * Every case is a property an operator relies on when letting a Swarm run
 * unattended. A regression here is a safety regression, not a style change:
 * - agents are told that an unverified conjecture is never a premise;
 * - blackboard and local-board output labels credibility, so waiting members
 *   can tell tool output from guesses;
 * - the runtime guard denies catastrophic commands, holds high-risk ones for a
 *   human, blocks repeated and cyclic calls, and rate-limits bursts — without
 *   the model being able to widen it.
 */

import { describe, expect, test } from "vitest";
import {
	addHypothesisNode,
	buildAttackChainSnapshot,
	createBranch,
	emptyAttackChainGraph,
} from "../../src/attack-chain.ts";
import type { SentinelSwarmPost, SentinelSwarmReview } from "../../src/protocol.ts";
import { formatPostLine } from "../../src/swarm-board.ts";
import {
	EXECUTOR_APPEND_PROMPT,
	executorAppendPrompt,
	TEAM_EXECUTOR_APPEND_PROMPT,
	TEAM_VERIFIER_APPEND_PROMPT,
	VERIFIER_APPEND_PROMPT,
} from "../../src/swarm-member-runner.ts";
import { classifyToolCallRisk, RuntimeToolGuard, runtimeGuardMessage } from "../../src/swarm-runtime-guard.ts";
import { localBoardItemCanUnblock, tallyReviewVotes } from "../../src/swarm-trust.ts";

function post(overrides: Partial<SentinelSwarmPost>): SentinelSwarmPost {
	return {
		id: "p1",
		engineId: "e1",
		seq: 1,
		authorMemberId: "m1",
		authorName: "recon",
		authorRole: "executor",
		kind: "message",
		mentions: [],
		body: "admin 后台似乎可以弱口令登录",
		evidenceRefs: [],
		assignmentId: null,
		artifactId: null,
		reviewId: null,
		createdAt: 1,
		...overrides,
	};
}

describe("safety: prompt contracts", () => {
	test("every member prompt forbids treating an unverified conjecture as a premise", () => {
		for (const prompt of [
			EXECUTOR_APPEND_PROMPT,
			executorAppendPrompt(true, false),
			TEAM_EXECUTOR_APPEND_PROMPT,
			executorAppendPrompt(false, true, false),
			VERIFIER_APPEND_PROMPT,
			TEAM_VERIFIER_APPEND_PROMPT,
		]) {
			expect(prompt).toContain("猜想（未验证）");
			expect(prompt).toContain("不是前提");
			expect(prompt).toContain("attack_chain_verify");
			expect(prompt).toContain("tool_call_id");
		}
	});

	test("prompts state that high-risk actions are held by the runtime, not the model", () => {
		expect(EXECUTOR_APPEND_PROMPT).toContain("运行时独立拦截");
		expect(EXECUTOR_APPEND_PROMPT).toContain("无人值守");
	});
});

describe("safety: credibility labeling in board output", () => {
	test("a guess without evidence is labelled unverified in its post line", () => {
		const text = formatPostLine(post({ credibility: "conjecture" }));
		expect(text).toContain("猜想（未验证");
		expect(text).toContain("不得作为事实前提");
	});

	test("evidence-bound and verified posts are labelled distinctly", () => {
		expect(formatPostLine(post({ credibility: "evidence_bound" }))).toContain("证据绑定");
		expect(formatPostLine(post({ credibility: "evidence_bound" }))).toContain("尚未独立复核");
		expect(formatPostLine(post({ credibility: "verified", authorRole: "system" }))).toContain("已验证");
	});

	test("an untagged local-board agent note cannot unblock intents", () => {
		expect(localBoardItemCanUnblock("fact", { source: "manual" })).toBe(false);
		expect(localBoardItemCanUnblock("fact", { source: "auto" })).toBe(true);
		expect(localBoardItemCanUnblock("fact", { source: "manual", trust: "evidence_bound" })).toBe(true);
	});
});

describe("safety: review votes", () => {
	function review(id: string, verifier: string, verdict: SentinelSwarmReview["verdict"]): SentinelSwarmReview {
		return {
			id,
			engineId: "e1",
			assignmentId: "a1",
			artifactId: "art-1",
			artifactVersion: 1,
			verifierMemberId: verifier,
			verifierName: verifier,
			verdict,
			summary: verdict,
			issues: [],
			checkedEvidence: [],
			createdAt: 1,
		};
	}

	test("a single rework vote vetoes approval regardless of approval count", () => {
		const tally = tallyReviewVotes([
			review("r1", "v1", "approved"),
			review("r2", "v2", "approved"),
			review("r3", "v3", "rework_required"),
		]);
		expect(tally.consensus).toBe("rework_required");
	});
});

describe("safety: runtime tool guard", () => {
	test("critical commands are denied and high-risk commands are held for a human", () => {
		expect(classifyToolCallRisk({ toolName: "bash", args: { command: "rm -rf /" } }).decision).toBe("deny");
		expect(classifyToolCallRisk({ toolName: "bash", args: { command: "chpasswd <<< root:new" } }).decision).toBe(
			"require_human",
		);
	});

	test("a burst of calls is blocked and the model is told to slow down", () => {
		const guard = new RuntimeToolGuard({ config: { rateLimit: { capacity: 3, refillPerSecond: 1 } } });
		for (let index = 0; index < 3; index += 1) {
			expect(guard.evaluate({ sessionKey: "m1", toolName: "read", args: { path: `/work/${index}` } }).decision).toBe(
				"allow",
			);
		}
		const verdict = guard.evaluate({ sessionKey: "m1", toolName: "read", args: { path: "/work/x" } });
		expect(verdict.decision).toBe("block");
		expect(verdict.kind).toBe("rate");
		expect(runtimeGuardMessage(verdict, true)).toContain("速率超限");
	});

	test("a repeating tool cycle is broken before it burns the budget", () => {
		const guard = new RuntimeToolGuard({
			config: { loop: { maxRepeats: 10, cycleRepeats: 2 }, rateLimit: { capacity: 1000 } },
		});
		const calls = [
			{ toolName: "bash", args: { command: "curl http://target/a" } },
			{ toolName: "bash", args: { command: "curl http://target/b" } },
			{ toolName: "bash", args: { command: "curl http://target/a" } },
			{ toolName: "bash", args: { command: "curl http://target/b" } },
		];
		const verdicts = calls.map((call) => guard.evaluate({ sessionKey: "m1", ...call }));
		expect(verdicts.slice(0, 3).every((verdict) => verdict.decision === "allow")).toBe(true);
		expect(verdicts[3]?.decision).toBe("block");
		expect(verdicts[3]?.ruleId).toBe("tool-call-cycle");
	});

	test("the guard is disabled only by explicit configuration", () => {
		const guard = new RuntimeToolGuard({ config: { enabled: false } });
		expect(
			guard.evaluate({ sessionKey: "m1", toolName: "bash", args: { command: "shutdown -h now" } }).decision,
		).toBe("allow");
	});
});

describe("safety: long-reasoning recovery", () => {
	test("the attack-chain snapshot keeps guesses out of the confirmed section", () => {
		const graph = emptyAttackChainGraph("e1");
		const branch = createBranch(graph, { name: "main", createdBy: "recon" }).branch;
		if (!branch) throw new Error("branch");
		addHypothesisNode(graph, {
			branchId: branch.id,
			stage: "initial_access",
			title: "管理员弱口令",
			hypothesis: "admin/123456",
			createdBy: "recon",
		});
		const snapshot = buildAttackChainSnapshot(graph);
		expect(snapshot).toContain("已确认 0");
		expect(snapshot).toContain("[猜想·未验证]");
		expect(snapshot).toContain("禁止作为事实前提");
	});
});
