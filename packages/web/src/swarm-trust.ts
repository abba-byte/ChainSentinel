/**
 * Credibility tags, evidence binding, and review voting for Swarm conclusions.
 *
 * The shared blackboard mixes three very different things: raw tool output,
 * agent conclusions that cite evidence, and unverified guesses. Without a tag
 * a waiting member cannot tell them apart, and a guess posted once can be
 * quoted as fact by the next member ("conjecture propagation"). This module
 * derives a credibility tag deterministically from who authored a post and
 * whether it carries structured evidence, and exports the premise rule the
 * prompt formatter and runtime enforce: a `conjecture` can never be cited as
 * a premise by another agent.
 *
 * Voting aggregates the latest review of each distinct verifier for one
 * artifact version. A single verifier keeps the historic semantics (their
 * verdict decides); multiple verifiers combine by veto: any `rework_required`
 * wins over `insufficient_evidence`, which wins over `approved`.
 */

import type {
	SentinelSwarmArtifactKind,
	SentinelSwarmAuthorRole,
	SentinelSwarmCredibility,
	SentinelSwarmEvidenceRef,
	SentinelSwarmLocalBoardItem,
	SentinelSwarmLocalBoardItemKind,
	SentinelSwarmPostKind,
	SentinelSwarmReview,
	SentinelSwarmReviewVerdict,
	SentinelSwarmReviewVote,
} from "./protocol.ts";

export const SWARM_CREDIBILITY_TAGS: readonly SentinelSwarmCredibility[] = [
	"tool_output",
	"verified",
	"evidence_bound",
	"conjecture",
];

export function isSwarmCredibility(raw: unknown): raw is SentinelSwarmCredibility {
	return raw === "tool_output" || raw === "verified" || raw === "evidence_bound" || raw === "conjecture";
}

export function credibilityLabel(tag: SentinelSwarmCredibility): string {
	switch (tag) {
		case "tool_output":
			return "工具原始输出";
		case "verified":
			return "已验证/权威";
		case "evidence_bound":
			return "证据绑定（待独立复核）";
		case "conjecture":
			return "猜想（未验证）";
	}
}

/** Only evidence-bearing or authoritative items may be cited as a premise. */
export function canUseAsPremise(tag: SentinelSwarmCredibility): boolean {
	return tag !== "conjecture";
}

export interface PostCredibilityInput {
	kind: SentinelSwarmPostKind;
	authorRole: SentinelSwarmAuthorRole;
	evidenceRefs?: readonly SentinelSwarmEvidenceRef[];
}

/**
 * Derive the credibility tag of a blackboard post. Operator/system/brief posts
 * are authoritative instructions; every agent post with structured evidence is
 * evidence-bound (not independently verified); without evidence it is a guess.
 */
export function classifyPostCredibility(input: PostCredibilityInput): SentinelSwarmCredibility {
	if (input.authorRole === "operator" || input.authorRole === "system") return "verified";
	if (input.kind === "system" || input.kind === "brief") return "verified";
	const refs = input.evidenceRefs ?? [];
	return refs.length > 0 ? "evidence_bound" : "conjecture";
}

/** Whether a post (as stored) may be cited as a premise by another member. */
export function postCanBePremise(tag: SentinelSwarmCredibility | undefined): boolean {
	return tag === undefined ? true : canUseAsPremise(tag);
}

/** One-line tag shown next to posts so waiting members see what kind of claim it is. */
export function postCredibilityNote(tag: SentinelSwarmCredibility | undefined): string | null {
	if (!tag) return null;
	if (tag === "conjecture") return "可信度：猜想（未验证，其他成员不得作为事实前提引用）";
	if (tag === "evidence_bound") return "可信度：证据绑定（附证据引用，尚未独立复核）";
	if (tag === "tool_output") return "可信度：工具原始输出";
	return "可信度：已验证/权威来源";
}

/** Evidence-binding check for a conclusion; returns an error text or null. */
export function evidenceBindingError(input: {
	kind: SentinelSwarmArtifactKind | undefined;
	evidenceRefs: readonly SentinelSwarmEvidenceRef[] | undefined;
}): string | null {
	if (input.kind !== "finding") return null;
	const refs = input.evidenceRefs ?? [];
	if (refs.length > 0) return null;
	return "发现类成果缺少证据引用：独立复核不能通过没有证据绑定的结论，请用工具验证并补充 evidence_refs。";
}

export type LocalBoardTrustDefault = SentinelSwarmCredibility;

/**
 * Default trust of a local-board item when the writer did not set one:
 * engine auto-captures come from tool/engine records, anything written by an
 * agent is treated as an unverified agent note until a tag says otherwise.
 */
export function effectiveLocalBoardTrust(
	item: Pick<SentinelSwarmLocalBoardItem, "source" | "trust">,
): SentinelSwarmCredibility {
	if (isSwarmCredibility(item.trust)) return item.trust;
	return item.source === "auto" ? "tool_output" : "conjecture";
}

export function normalizeLocalBoardTrust(raw: unknown): SentinelSwarmCredibility | undefined {
	return isSwarmCredibility(raw) ? raw : undefined;
}

export function localBoardTrustLabel(tag: SentinelSwarmCredibility): string {
	return `[${credibilityLabel(tag)}]`;
}

/** Whether a local-board item of this kind/trust can be used to unblock intents. */
export function localBoardItemCanUnblock(
	kind: SentinelSwarmLocalBoardItemKind,
	item: Pick<SentinelSwarmLocalBoardItem, "source" | "trust">,
): boolean {
	return kind === "fact" && canUseAsPremise(effectiveLocalBoardTrust(item));
}

// --- Review voting -------------------------------------------------------

export interface ReviewVoteTally {
	artifactId: string;
	artifactVersion: number;
	/** Latest vote per distinct verifier, in first-seen order. */
	votes: Array<{
		verifierMemberId: string;
		verifierName: string;
		verdict: SentinelSwarmReviewVerdict;
		/** Ballot this verifier cast. */
		vote: SentinelSwarmReviewVote;
		reviewId: string;
	}>;
	approve: number;
	rework: number;
	insufficient: number;
	quorum: number;
	quorumMet: boolean;
	/** Combined verdict: rework > insufficient > approved (when quorum met). */
	consensus: SentinelSwarmReviewVerdict | null;
	/** Votes that were superseded by a later review from the same verifier. */
	superseded: number;
}

/** The ballot a review casts; a legacy row is read from its combined verdict. */
export function reviewBallot(review: Pick<SentinelSwarmReview, "vote" | "verdict">): SentinelSwarmReviewVote {
	if (review.vote === "approve" || review.vote === "rework" || review.vote === "insufficient") return review.vote;
	if (review.verdict === "approved") return "approve";
	if (review.verdict === "rework_required") return "rework";
	return "insufficient";
}

export function ballotVerdict(vote: SentinelSwarmReviewVote): SentinelSwarmReviewVerdict {
	return vote === "approve" ? "approved" : vote === "rework" ? "rework_required" : "insufficient_evidence";
}

/** Clamp a requested N-of-M quorum to what a team can satisfy (1..8); 0/absent means "not set". */
export function normalizeReviewQuorum(raw: unknown): number | null {
	const value = Number(raw);
	if (!Number.isFinite(value) || value <= 0) return null;
	return Math.min(8, Math.max(1, Math.floor(value)));
}

export function tallyReviewVotes(
	reviews: readonly SentinelSwarmReview[],
	options: { quorum?: number } = {},
): ReviewVoteTally {
	const artifactId = reviews[0]?.artifactId ?? "";
	const artifactVersion = reviews[0]?.artifactVersion ?? 0;
	const latestByVerifier = new Map<string, SentinelSwarmReview>();
	const seen = new Set<string>();
	for (const review of reviews) {
		if (review.artifactId !== artifactId) continue;
		seen.add(review.verifierMemberId);
		latestByVerifier.set(review.verifierMemberId, review);
	}
	// A review's own ballot is authoritative; rows written before ballots existed
	// are read through their combined verdict.
	const votes = [...latestByVerifier.values()].map((review) => ({
		verifierMemberId: review.verifierMemberId,
		verifierName: review.verifierName,
		verdict: review.verdict,
		vote: reviewBallot(review),
		reviewId: review.id,
	}));
	const approve = votes.filter((vote) => vote.vote === "approve").length;
	const rework = votes.filter((vote) => vote.vote === "rework").length;
	const insufficient = votes.filter((vote) => vote.vote === "insufficient").length;
	const quorum = Math.max(1, Math.floor(options.quorum ?? 1));
	const quorumMet = approve >= quorum && rework === 0 && insufficient === 0;
	let consensus: SentinelSwarmReviewVerdict | null = null;
	if (votes.length > 0) {
		if (rework > 0) consensus = "rework_required";
		else if (insufficient > 0) consensus = "insufficient_evidence";
		else if (quorumMet) consensus = "approved";
		else consensus = "insufficient_evidence";
	}
	return {
		artifactId,
		artifactVersion,
		votes,
		approve,
		rework,
		insufficient,
		quorum,
		quorumMet,
		consensus,
		superseded: Math.max(0, reviews.length - votes.length),
	};
}

/** One-line vote summary for the conclusion digest. */
export function formatVoteTally(tally: ReviewVoteTally): string {
	if (tally.votes.length === 0) return "无复核票";
	const parts = [`通过 ${tally.approve}`, `返工 ${tally.rework}`, `证据不足 ${tally.insufficient}`];
	const verdict =
		tally.consensus === "approved"
			? "通过"
			: tally.consensus === "rework_required"
				? "需返工"
				: tally.consensus === "insufficient_evidence"
					? "证据不足"
					: "未决";
	const need =
		tally.quorum > 1
			? `，法定 ${tally.quorum} 票${tally.quorumMet ? "已满足" : `，还差 ${Math.max(0, tally.quorum - tally.approve)} 票`}`
			: "";
	return `票 ${tally.votes.length} 人（${parts.join("/")}）→ ${verdict}${need}`;
}
