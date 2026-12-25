import { describe, expect, test } from "vitest";
import type { SentinelSwarmEvidenceRef, SentinelSwarmReview } from "../src/protocol.ts";
import {
	ballotVerdict,
	canUseAsPremise,
	classifyPostCredibility,
	credibilityLabel,
	effectiveLocalBoardTrust,
	evidenceBindingError,
	formatVoteTally,
	localBoardItemCanUnblock,
	normalizeLocalBoardTrust,
	postCanBePremise,
	reviewBallot,
	tallyReviewVotes,
} from "../src/swarm-trust.ts";

const evidence: SentinelSwarmEvidenceRef[] = [{ kind: "file", ref: "/work/evidence/login.txt", label: "响应" }];

function review(overrides: Partial<SentinelSwarmReview>): SentinelSwarmReview {
	return {
		id: "rev-1",
		engineId: "e1",
		assignmentId: "a1",
		artifactId: "art-1",
		artifactVersion: 1,
		verifierMemberId: "v1",
		verifierName: "auditor",
		verdict: "approved",
		summary: "通过",
		issues: [],
		checkedEvidence: evidence,
		createdAt: 1,
		...overrides,
	};
}

describe("swarm credibility and evidence binding", () => {
	test("post credibility is derived from author, kind, and evidence binding", () => {
		expect(classifyPostCredibility({ kind: "message", authorRole: "executor", evidenceRefs: evidence })).toBe(
			"evidence_bound",
		);
		expect(classifyPostCredibility({ kind: "message", authorRole: "executor", evidenceRefs: [] })).toBe("conjecture");
		expect(classifyPostCredibility({ kind: "system", authorRole: "coordinator" })).toBe("verified");
		expect(classifyPostCredibility({ kind: "brief", authorRole: "coordinator" })).toBe("verified");
		expect(classifyPostCredibility({ kind: "message", authorRole: "operator" })).toBe("verified");
		expect(credibilityLabel("conjecture")).toContain("未验证");
	});

	test("a conjecture can never be a premise; evidence-bound and verified items can", () => {
		expect(canUseAsPremise("conjecture")).toBe(false);
		expect(canUseAsPremise("evidence_bound")).toBe(true);
		expect(canUseAsPremise("verified")).toBe(true);
		expect(canUseAsPremise("tool_output")).toBe(true);
		expect(postCanBePremise("conjecture")).toBe(false);
		expect(postCanBePremise("evidence_bound")).toBe(true);
		expect(postCanBePremise(undefined)).toBe(true);
	});

	test("finding conclusions require evidence binding", () => {
		expect(evidenceBindingError({ kind: "finding", evidenceRefs: [] })).toContain("缺少证据引用");
		expect(evidenceBindingError({ kind: "finding", evidenceRefs: evidence })).toBeNull();
		expect(evidenceBindingError({ kind: "record", evidenceRefs: [] })).toBeNull();
	});

	test("local board trust defaults separate auto tool captures from agent notes", () => {
		expect(effectiveLocalBoardTrust({ source: "auto" })).toBe("tool_output");
		expect(effectiveLocalBoardTrust({ source: "manual" })).toBe("conjecture");
		expect(effectiveLocalBoardTrust({ source: "manual", trust: "verified" })).toBe("verified");
		expect(normalizeLocalBoardTrust("bogus")).toBeUndefined();
		expect(localBoardItemCanUnblock("fact", { source: "manual" })).toBe(false);
		expect(localBoardItemCanUnblock("fact", { source: "manual", trust: "evidence_bound" })).toBe(true);
		expect(localBoardItemCanUnblock("fact", { source: "auto" })).toBe(true);
	});
});

describe("review vote aggregation", () => {
	test("single verifier keeps the existing verdict semantics", () => {
		const tally = tallyReviewVotes([review({ verdict: "approved" })]);
		expect(tally.consensus).toBe("approved");
		expect(tally.quorumMet).toBe(true);
		expect(tally.approve).toBe(1);
	});

	test("veto order: rework > insufficient > approved; quorum counts approvals", () => {
		const tally = tallyReviewVotes([
			review({ id: "r1", verifierMemberId: "v1", verdict: "approved" }),
			review({ id: "r2", verifierMemberId: "v2", verdict: "insufficient_evidence" }),
		]);
		expect(tally.consensus).toBe("insufficient_evidence");
		expect(formatVoteTally(tally)).toContain("证据不足");

		const rework = tallyReviewVotes([
			review({ id: "r1", verifierMemberId: "v1", verdict: "approved" }),
			review({ id: "r2", verifierMemberId: "v2", verdict: "rework_required" }),
			review({ id: "r3", verifierMemberId: "v3", verdict: "insufficient_evidence" }),
		]);
		expect(rework.consensus).toBe("rework_required");

		const quorum = tallyReviewVotes(
			[
				review({ id: "r1", verifierMemberId: "v1", verdict: "approved" }),
				review({ id: "r2", verifierMemberId: "v2", verdict: "approved" }),
			],
			{ quorum: 2 },
		);
		expect(quorum.consensus).toBe("approved");
		expect(quorum.quorumMet).toBe(true);

		const short = tallyReviewVotes([review({ id: "r1", verifierMemberId: "v1", verdict: "approved" })], {
			quorum: 2,
		});
		expect(short.quorumMet).toBe(false);
		expect(short.consensus).toBe("insufficient_evidence");
	});

	test("N-of-M: approvals must reach the quorum, and any veto blocks it", () => {
		const pair = [
			review({ id: "r1", verifierMemberId: "v1", verdict: "approved" }),
			review({ id: "r2", verifierMemberId: "v2", verdict: "approved" }),
		];
		const quorum2 = tallyReviewVotes(pair, { quorum: 2 });
		expect(quorum2.consensus).toBe("approved");
		expect(quorum2.quorumMet).toBe(true);
		expect(formatVoteTally(quorum2)).toContain("法定 2 票已满足");
		const oneOfThree = tallyReviewVotes(
			[
				review({ id: "r1", verifierMemberId: "v1", verdict: "approved" }),
				review({ id: "r2", verifierMemberId: "v2", verdict: "approved" }),
				review({ id: "r3", verifierMemberId: "v3", verdict: "approved" }),
			],
			{ quorum: 4 },
		);
		expect(oneOfThree.consensus).toBe("insufficient_evidence");
		expect(oneOfThree.quorumMet).toBe(false);
		expect(formatVoteTally(oneOfThree)).toContain("还差 1 票");
		const vetoed = tallyReviewVotes(
			[...pair, review({ id: "r3", verifierMemberId: "v3", verdict: "insufficient_evidence" })],
			{ quorum: 2 },
		);
		expect(vetoed.consensus).toBe("insufficient_evidence");
	});

	test("an explicit ballot overrides the combined verdict for tallying", () => {
		const tally = tallyReviewVotes([
			review({ id: "r1", verifierMemberId: "v1", verdict: "approved", vote: "rework" }),
		]);
		expect(tally.consensus).toBe("rework_required");
		expect(reviewBallot({ verdict: "rework_required" })).toBe("rework");
		expect(ballotVerdict("insufficient")).toBe("insufficient_evidence");
	});

	test("a verifier's later review supersedes their earlier vote", () => {
		const tally = tallyReviewVotes([
			review({ id: "r1", verifierMemberId: "v1", verdict: "rework_required", createdAt: 1 }),
			review({ id: "r2", verifierMemberId: "v1", verdict: "approved", createdAt: 2 }),
			review({ id: "r3", verifierMemberId: "v2", verdict: "approved", createdAt: 3 }),
		]);
		expect(tally.votes).toHaveLength(2);
		expect(tally.superseded).toBe(1);
		expect(tally.consensus).toBe("approved");
		expect(tally.votes.find((vote) => vote.verifierMemberId === "v1")?.reviewId).toBe("r2");
	});
});
