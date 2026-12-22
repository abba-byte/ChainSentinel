/**
 * Pure scheduling helpers for the swarm board.
 *
 * Waiting compensation: any assignment whose `updated_at` is older than the
 * revisit window is surfaced ahead of everything else. The coordinator is an
 * LLM and does not consume SQL ORDER BY, so this module only produces a stable
 * sort key and the board formatter renders the resulting warning text. It is a
 * read-side hint, never a write path; disabling it changes nothing but the text.
 */

export interface SwarmScheduleSettings {
	enabled: boolean;
	/** Seconds of inactivity after which an unsettled assignment counts as stale. */
	revisitSeconds: number;
}

export const swarmScheduleDefaults: SwarmScheduleSettings = {
	enabled: true,
	revisitSeconds: 600,
};

const REVISIT_MIN_SECONDS = 60;
const REVISIT_MAX_SECONDS = 3600;

export function validateSwarmScheduleSettings(value: Record<string, unknown>): SwarmScheduleSettings {
	const out = { ...swarmScheduleDefaults };
	if (typeof value.enabled !== "boolean") throw new Error("enabled 必须为布尔值");
	out.enabled = value.enabled;
	const n = value.revisitSeconds;
	if (!Number.isInteger(n) || Number(n) < REVISIT_MIN_SECONDS || Number(n) > REVISIT_MAX_SECONDS) {
		throw new Error(`revisitSeconds 超出允许范围（${REVISIT_MIN_SECONDS}–${REVISIT_MAX_SECONDS}）`);
	}
	out.revisitSeconds = Number(n);
	return out;
}

/** Parse a stored JSON column; a malformed value falls back to the defaults rather than failing the read. */
export function parseSwarmSchedule(raw: string | null): SwarmScheduleSettings {
	if (!raw) return { ...swarmScheduleDefaults };
	try {
		const parsed = JSON.parse(raw) as Record<string, unknown>;
		return parsed && typeof parsed === "object"
			? validateSwarmScheduleSettings({ ...swarmScheduleDefaults, ...parsed })
			: { ...swarmScheduleDefaults };
	} catch {
		return { ...swarmScheduleDefaults };
	}
}

/** An assignment is stale when its last write is older than the revisit window. */
export function isStaleSince(updatedAt: number, now: number, revisitSeconds: number): boolean {
	return now - updatedAt > revisitSeconds * 1000;
}

/** Priorities: 0 stale, 1 active, 2 settled. Settled work never crowds out open work. */
export type SwarmSortPriority = 0 | 1 | 2;

export function swarmSortPriority(
	status: string,
	updatedAt: number,
	now: number,
	revisitSeconds: number,
): SwarmSortPriority {
	if (status === "approved" || status === "cancelled" || status === "done") return 2;
	return isStaleSince(updatedAt, now, revisitSeconds) ? 0 : 1;
}

/**
 * Stale-before-active, settled last, and the oldest `updatedAt` first within a
 * priority. Mirrors Gatyusha's aging compensation without its dispatch ledger.
 */
export function compareSwarmOrder(
	a: { status: string; updatedAt: number },
	b: { status: string; updatedAt: number },
	now: number,
	revisitSeconds: number,
): number {
	const pa = swarmSortPriority(a.status, a.updatedAt, now, revisitSeconds);
	const pb = swarmSortPriority(b.status, b.updatedAt, now, revisitSeconds);
	return pa !== pb ? pa - pb : a.updatedAt - b.updatedAt;
}

/** Whole minutes of inactivity, floored at 1 for any stale item. */
export function staleMinutes(updatedAt: number, now: number): number {
	return Math.max(1, Math.floor((now - updatedAt) / 60_000));
}
