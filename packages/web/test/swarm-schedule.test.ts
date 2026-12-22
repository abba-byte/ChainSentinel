/**
 * Waiting compensation for the swarm board.
 *
 * The coordinator is an LLM and does not consume an SQL ORDER BY, so a stale
 * assignment never resurfaces by itself. These helpers pin the sort key the
 * board uses to surface it: stale before active, settled last, oldest first.
 */

import { describe, expect, test } from "vitest";
import {
	compareSwarmOrder,
	isStaleSince,
	staleMinutes,
	swarmScheduleDefaults,
	swarmSortPriority,
	validateSwarmScheduleSettings,
} from "../src/swarm-schedule.ts";

const now = 1_000_000_000_000;

describe("isStaleSince", () => {
	test("past the window is stale, inside it is not", () => {
		expect(isStaleSince(now - 601_000, now, 600)).toBe(true);
		expect(isStaleSince(now - 599_000, now, 600)).toBe(false);
	});

	test("the boundary itself is not stale", () => {
		expect(isStaleSince(now - 600_000, now, 600)).toBe(false);
	});
});

describe("swarmSortPriority", () => {
	test("settled statuses always rank last", () => {
		expect(swarmSortPriority("approved", now, now, 600)).toBe(2);
		expect(swarmSortPriority("cancelled", now, now, 600)).toBe(2);
	});

	test("open statuses split into stale and active", () => {
		expect(swarmSortPriority("in_progress", now, now, 600)).toBe(1);
		expect(swarmSortPriority("submitted", now, now, 600)).toBe(1);
		expect(swarmSortPriority("assigned", now - 900_000, now, 600)).toBe(0);
	});
});

describe("compareSwarmOrder", () => {
	test("a stale assignment outranks a fresh one", () => {
		const stale = { status: "assigned", updatedAt: now - 900_000 };
		const fresh = { status: "in_progress", updatedAt: now - 10_000 };
		expect(compareSwarmOrder(stale, fresh, now, 600)).toBeLessThan(0);
		expect(compareSwarmOrder(fresh, stale, now, 600)).toBeGreaterThan(0);
	});

	test("among stale assignments the oldest comes first", () => {
		const older = { status: "assigned", updatedAt: now - 1_800_000 };
		const newer = { status: "assigned", updatedAt: now - 700_000 };
		expect(compareSwarmOrder(older, newer, now, 600)).toBeLessThan(0);
	});

	test("among active assignments the oldest comes first", () => {
		const a = { status: "in_progress", updatedAt: now - 120_000 };
		const b = { status: "in_progress", updatedAt: now - 30_000 };
		expect(compareSwarmOrder(a, b, now, 600)).toBeLessThan(0);
	});

	test("settled work never crowds out open work", () => {
		const done = { status: "approved", updatedAt: now - 9_000_000 };
		const stale = { status: "assigned", updatedAt: now - 900_000 };
		expect(compareSwarmOrder(stale, done, now, 600)).toBeLessThan(0);
	});
});

describe("staleMinutes", () => {
	test("floors to whole minutes and never reports zero", () => {
		expect(staleMinutes(now - 30_000, now)).toBe(1);
		expect(staleMinutes(now - 1_800_000, now)).toBe(30);
	});
});

describe("validateSwarmScheduleSettings", () => {
	test("rejects out-of-range or malformed input", () => {
		expect(() => validateSwarmScheduleSettings({ enabled: true, revisitSeconds: 30 })).toThrow();
		expect(() => validateSwarmScheduleSettings({ enabled: true, revisitSeconds: 4000 })).toThrow();
		expect(() => validateSwarmScheduleSettings({ enabled: true, revisitSeconds: 60.5 })).toThrow();
		expect(() => validateSwarmScheduleSettings({ enabled: "yes", revisitSeconds: 600 })).toThrow();
	});

	test("accepts a valid override and keeps the defaults", () => {
		expect(validateSwarmScheduleSettings({ enabled: false, revisitSeconds: 900 })).toEqual({
			enabled: false,
			revisitSeconds: 900,
		});
		expect(swarmScheduleDefaults).toEqual({ enabled: true, revisitSeconds: 600 });
	});
});
