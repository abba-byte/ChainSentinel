import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { createReasoningTrace, ReasoningTrace, reasoningTracePath, redactSecrets } from "../src/reasoning-trace.ts";

const dirs: string[] = [];

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "sentinel-trace-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("reasoning trace", () => {
	test("redacts common credential shapes before writing", () => {
		expect(redactSecrets("Authorization: Bearer abcdef123456")).not.toContain("abcdef123456");
		expect(redactSecrets("password=hunter2 token: xyz")).not.toContain("hunter2");
		expect(redactSecrets("Cookie: session=deadbeef")).not.toContain("deadbeef");
		expect(redactSecrets("-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----")).toBe(
			"[REDACTED_PRIVATE_KEY]",
		);
	});

	test("appends JSONL entries, redacts data, filters, and tolerates truncated lines", () => {
		const agentDir = tempDir();
		const trace = createReasoningTrace(agentDir, "eng/../weird id");
		const first = trace.append({
			engineId: "eng/../weird id",
			ts: 1000,
			kind: "assignment",
			actor: { role: "coordinator", name: "lead", memberId: "c1" },
			summary: "创建分工 password=secret123 for /etc/shadow",
			assignmentId: "assign-1",
			data: { password: "hunter2", note: "cookie: a=b", argc: 2 },
		});
		expect(first.ts).toBeGreaterThan(0);
		trace.append({
			engineId: "eng/../weird id",
			ts: 2000,
			kind: "review",
			actor: { role: "verifier", name: "auditor" },
			summary: "复核通过",
			artifactId: "art-1",
			reviewId: "rev-1",
			evidenceRefs: [{ kind: "file", ref: "/work/token=abc123", label: "响应" }],
			decision: "approved",
		});
		trace.append({
			engineId: "eng/../weird id",
			ts: 3000,
			kind: "unblock",
			actor: { role: "system", name: "engine" },
			summary: "依赖满足，唤醒负责人",
			assignmentId: "assign-2",
		});

		const entries = trace.read();
		expect(entries).toHaveLength(3);
		expect(entries[0]?.summary).not.toContain("secret123");
		expect(entries[0]?.summary).toContain("password=[REDACTED]");
		expect(JSON.stringify(entries[0]?.data)).not.toContain("hunter2");
		expect(entries[0]?.data?.argc).toBe(2);
		expect(entries[1]?.evidenceRefs?.[0]?.ref).not.toContain("abc123");
		expect(normalize(entries[0]?.traceId)).toBe(true);

		expect(trace.read({ kind: "review" })).toHaveLength(1);
		expect(trace.read({ limit: 1 })[0]?.kind).toBe("unblock");
		expect(trace.read({ sinceTs: 1500 }).length).toBe(2);

		// A partially written trailing line is skipped, not fatal.
		const file = reasoningTracePath(agentDir, "eng/../weird id");
		appendFileSync(file, '{"ts": 1, "kind": "post"');
		expect(trace.read()).toHaveLength(3);
		expect(new ReasoningTrace(file).read()).toHaveLength(3);
	});

	test("traces are isolated per engine", () => {
		const agentDir = tempDir();
		createReasoningTrace(agentDir, "engine-a").append({
			engineId: "engine-a",
			kind: "post",
			actor: { role: "executor", name: "alice" },
			summary: "a",
		});
		createReasoningTrace(agentDir, "engine-b").append({
			engineId: "engine-b",
			kind: "post",
			actor: { role: "executor", name: "bob" },
			summary: "b",
		});
		expect(
			createReasoningTrace(agentDir, "engine-a")
				.read()
				.map((item) => item.summary),
		).toEqual(["a"]);
		expect(
			createReasoningTrace(agentDir, "engine-b")
				.read()
				.map((item) => item.summary),
		).toEqual(["b"]);
	});
});

function normalize(value: string | undefined): boolean {
	return typeof value === "string" && value.startsWith("trace-") && value.length > 10;
}
