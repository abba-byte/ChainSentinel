/**
 * Structured reasoning-chain trace.
 *
 * The engines database records final facts (posts, assignments, artifacts,
 * reviews) but not the causal story around them: which review unblocked which
 * dependent assignment, which evidence a conclusion was bound to, which
 * runtime decision stopped a tool call. This module appends one JSON object
 * per event to `<agentDir>/traces/engines/<engineId>.jsonl`, with secrets
 * redacted before anything reaches disk, so an operator (and a regression
 * test) can replay the chain deterministically and offline.
 */

import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SentinelSwarmEvidenceRef } from "./protocol.ts";

export type ReasoningTraceKind =
	| "post"
	| "assignment"
	| "artifact"
	| "review"
	| "vote"
	| "unblock"
	| "snapshot"
	| "risk"
	| "other";

export interface ReasoningTraceActor {
	role: string;
	name: string;
	memberId?: string | null;
}

export interface ReasoningTraceEntry {
	/** Milliseconds since epoch; assigned by the trace when omitted. */
	ts: number;
	engineId: string;
	traceId: string;
	kind: ReasoningTraceKind;
	actor: ReasoningTraceActor;
	summary: string;
	assignmentId?: string | null;
	artifactId?: string | null;
	reviewId?: string | null;
	evidenceRefs?: SentinelSwarmEvidenceRef[];
	/** Machine-readable outcome, e.g. allow/block/approved/rework_required. */
	decision?: string | null;
	data?: Record<string, unknown>;
}

const PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const AUTHORIZATION_RE = /(\bauthorization\s*[:=]\s*)(?:bearer\s+|basic\s+)?[A-Za-z0-9._~+/=-]{6,}/gi;
const COOKIE_HEADER_RE = /(\b(?:set-)?cookie\s*:\s*)[^\n]+/gi;
const SECRET_ASSIGNMENT_RE =
	/\b(password|passwd|pwd|token|secret|api[_-]?key|access[_-]?key|session[_-]?id)\b(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;"']+)/gi;

/** Redact common credential shapes from free text before it is stored. */
export function redactSecrets(text: string): string {
	return text
		.replace(PRIVATE_KEY_RE, "[REDACTED_PRIVATE_KEY]")
		.replace(AUTHORIZATION_RE, "$1[REDACTED]")
		.replace(COOKIE_HEADER_RE, "$1[REDACTED]")
		.replace(SECRET_ASSIGNMENT_RE, "$1$2[REDACTED]");
}

function redactValue(value: unknown, depth = 0): unknown {
	if (depth > 4) return "[truncated]";
	if (typeof value === "string") return redactSecrets(value);
	if (Array.isArray(value)) return value.slice(0, 50).map((item) => redactValue(item, depth + 1));
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(value as Record<string, unknown>).slice(0, 50)) {
			const lower = key.toLowerCase();
			if (
				lower === "password" ||
				lower === "passwd" ||
				lower === "token" ||
				lower === "secret" ||
				lower === "authorization" ||
				lower === "cookie"
			) {
				out[key] = "[REDACTED]";
			} else {
				out[key] = redactValue((value as Record<string, unknown>)[key], depth + 1);
			}
		}
		return out;
	}
	return value;
}

function safeEngineSegment(engineId: string): string {
	return engineId.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 120) || "engine";
}

export function reasoningTracePath(agentDir: string, engineId: string): string {
	return join(agentDir, "traces", "engines", `${safeEngineSegment(engineId)}.jsonl`);
}

export type ReasoningTraceInput = Omit<ReasoningTraceEntry, "ts" | "engineId" | "traceId"> & {
	engineId: string;
	traceId?: string;
	ts?: number;
};

export class ReasoningTrace {
	private readonly filePath: string;

	constructor(filePath: string) {
		this.filePath = filePath;
	}

	append(input: ReasoningTraceInput): ReasoningTraceEntry {
		const entry: ReasoningTraceEntry = {
			ts: input.ts ?? Date.now(),
			engineId: input.engineId,
			traceId: input.traceId ?? `trace-${randomUUID()}`,
			kind: input.kind,
			actor: input.actor,
			summary: redactSecrets(input.summary).slice(0, 4000),
			...(input.assignmentId !== undefined ? { assignmentId: input.assignmentId } : {}),
			...(input.artifactId !== undefined ? { artifactId: input.artifactId } : {}),
			...(input.reviewId !== undefined ? { reviewId: input.reviewId } : {}),
			...(input.evidenceRefs && input.evidenceRefs.length > 0
				? {
						evidenceRefs: input.evidenceRefs.map((ref) => ({
							...ref,
							ref: redactSecrets(ref.ref),
							...(ref.label ? { label: redactSecrets(ref.label) } : {}),
						})),
					}
				: {}),
			...(input.decision !== undefined ? { decision: input.decision } : {}),
			...(input.data ? { data: redactValue(input.data) as Record<string, unknown> } : {}),
		};
		mkdirSync(dirname(this.filePath), { recursive: true });
		appendFileSync(this.filePath, `${JSON.stringify(entry)}\n`, "utf8");
		return entry;
	}

	read(options: { limit?: number; sinceTs?: number; kind?: ReasoningTraceKind } = {}): ReasoningTraceEntry[] {
		if (!existsSync(this.filePath)) return [];
		const entries: ReasoningTraceEntry[] = [];
		const lines = readFileSync(this.filePath, "utf8").split("\n");
		for (const line of lines) {
			if (!line.trim()) continue;
			try {
				const parsed = JSON.parse(line) as ReasoningTraceEntry;
				if (!parsed || typeof parsed.ts !== "number" || typeof parsed.kind !== "string") continue;
				if (options.sinceTs !== undefined && parsed.ts < options.sinceTs) continue;
				if (options.kind && parsed.kind !== options.kind) continue;
				entries.push(parsed);
			} catch {
				// A truncated trailing line (crash mid-append) is skipped, not fatal.
			}
		}
		const limit = options.limit ?? entries.length;
		return entries.slice(Math.max(0, entries.length - limit));
	}
}

export function createReasoningTrace(agentDir: string, engineId: string): ReasoningTrace {
	return new ReasoningTrace(reasoningTracePath(agentDir, engineId));
}

export function formatReasoningTraceEntry(entry: ReasoningTraceEntry): string {
	const refs =
		entry.evidenceRefs && entry.evidenceRefs.length > 0
			? ` 证据：${entry.evidenceRefs.map((ref) => `${ref.kind}:${ref.ref}`).join("；")}`
			: "";
	const decision = entry.decision ? ` → ${entry.decision}` : "";
	return `[${new Date(entry.ts).toISOString()}] ${entry.kind} ${entry.actor.role}:${entry.actor.name}${decision} ${entry.summary}${refs}`;
}
