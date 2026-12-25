import { describe, expect, test } from "vitest";
import {
	abandonAttackChainBranch,
	activeAttackChainBranches,
	addHypothesisNode,
	buildAttackChainSnapshot,
	createBranch,
	deserializeAttackChain,
	emptyAttackChainGraph,
	evaluateStageCheckpoint,
	mergeAttackChainBranch,
	refuteAttackChainNode,
	serializeAttackChain,
	verifyAttackChainNode,
} from "../src/attack-chain.ts";

const evidence = [{ kind: "file" as const, ref: "/work/evidence/login.txt", label: "响应" }];

function seeded() {
	const graph = emptyAttackChainGraph("e1", 100);
	const main = createBranch(graph, { name: "主线", createdBy: "coordinator", now: 101 }).branch;
	if (!main) throw new Error("branch");
	return { graph, main };
}

describe("attack chain graph", () => {
	test("hypotheses start unverified and require tool evidence to be confirmed", () => {
		const { graph, main } = seeded();
		const proposed = addHypothesisNode(graph, {
			branchId: main.id,
			stage: "initial_access",
			title: "登录接口存在弱口令",
			hypothesis: "admin/123456 可登录",
			createdBy: "recon",
			now: 102,
		});
		const node = proposed.node;
		if (!node) throw new Error("node");
		expect(node.status).toBe("hypothesis");

		// No evidence → refused.
		expect(
			verifyAttackChainNode(graph, {
				nodeId: node.id,
				evidenceRefs: [],
				toolCallId: "call-1",
				verifiedBy: "auditor",
			}).error,
		).toContain("证据引用");
		// Evidence without tool provenance → refused.
		expect(
			verifyAttackChainNode(graph, {
				nodeId: node.id,
				evidenceRefs: evidence,
				toolCallId: " ",
				verifiedBy: "auditor",
			}).error,
		).toContain("tool_call_id");

		const verified = verifyAttackChainNode(graph, {
			nodeId: node.id,
			evidenceRefs: evidence,
			toolCallId: "call-1",
			verifiedBy: "auditor",
			now: 103,
		});
		expect(verified.node?.status).toBe("verified");
		expect(verified.node?.toolCallId).toBe("call-1");
		expect(
			verifyAttackChainNode(graph, { nodeId: node.id, evidenceRefs: evidence, toolCallId: "c2", verifiedBy: "x" })
				.error,
		).toContain("已确认");
	});

	test("a hypothesis cannot be built on another member's unverified guess", () => {
		const { graph, main } = seeded();
		const first = addHypothesisNode(graph, {
			branchId: main.id,
			stage: "recon",
			title: "暴露面",
			hypothesis: "存在管理后台",
			createdBy: "recon",
		}).node;
		if (!first) throw new Error("node");
		const cross = addHypothesisNode(graph, {
			branchId: main.id,
			stage: "initial_access",
			title: "利用",
			hypothesis: "管理后台弱口令",
			parentIds: [first.id],
			createdBy: "worker",
		});
		expect(cross.error).toContain("未验证猜想");
		// Same author may extend their own working hypothesis.
		expect(
			addHypothesisNode(graph, {
				branchId: main.id,
				stage: "initial_access",
				title: "延伸",
				hypothesis: "继续探测",
				parentIds: [first.id],
				createdBy: "recon",
			}).node,
		).toBeTruthy();
		// Once verified, any member may build on it.
		verifyAttackChainNode(graph, { nodeId: first.id, evidenceRefs: evidence, toolCallId: "c1", verifiedBy: "recon" });
		expect(
			addHypothesisNode(graph, {
				branchId: main.id,
				stage: "initial_access",
				title: "利用",
				hypothesis: "管理后台弱口令",
				parentIds: [first.id],
				createdBy: "worker",
			}).node,
		).toBeTruthy();
	});

	test("stage checkpoints require verified nodes and earlier checkpoints", () => {
		const { graph, main } = seeded();
		const recon = addHypothesisNode(graph, {
			branchId: main.id,
			stage: "recon",
			title: "端口扫描",
			hypothesis: "开放 443",
			createdBy: "recon",
		}).node;
		if (!recon) throw new Error("node");
		verifyAttackChainNode(graph, {
			nodeId: recon.id,
			evidenceRefs: evidence,
			toolCallId: "c-recon",
			verifiedBy: "recon",
		});

		const reconCheckpoint = evaluateStageCheckpoint(graph, {
			branchId: main.id,
			stage: "recon",
			createdBy: "coordinator",
		});
		expect(reconCheckpoint.passed).toBe(true);

		const access = addHypothesisNode(graph, {
			branchId: main.id,
			stage: "initial_access",
			title: "弱口令",
			hypothesis: "admin/123456",
			createdBy: "worker",
		}).node;
		if (!access) throw new Error("node");
		// Unverified node blocks the checkpoint.
		const blocked = evaluateStageCheckpoint(graph, {
			branchId: main.id,
			stage: "initial_access",
			createdBy: "coordinator",
		});
		expect(blocked.passed).toBe(false);
		expect(blocked.missing.join("\n")).toContain("未验证假设");
		verifyAttackChainNode(graph, {
			nodeId: access.id,
			evidenceRefs: evidence,
			toolCallId: "c-access",
			verifiedBy: "auditor",
		});
		const passed = evaluateStageCheckpoint(graph, {
			branchId: main.id,
			stage: "initial_access",
			createdBy: "coordinator",
		});
		expect(passed.passed).toBe(true);
	});

	test("a later stage checkpoint fails when an earlier occupied stage has no passed checkpoint", () => {
		const { graph, main } = seeded();
		const recon = addHypothesisNode(graph, {
			branchId: main.id,
			stage: "recon",
			title: "扫描",
			hypothesis: "发现入口",
			createdBy: "recon",
		}).node;
		if (!recon) throw new Error("node");
		verifyAttackChainNode(graph, { nodeId: recon.id, evidenceRefs: evidence, toolCallId: "c1", verifiedBy: "recon" });
		const exec = addHypothesisNode(graph, {
			branchId: main.id,
			stage: "execution",
			title: "命令执行",
			hypothesis: "可执行 id",
			createdBy: "worker",
		}).node;
		if (!exec) throw new Error("node");
		verifyAttackChainNode(graph, {
			nodeId: exec.id,
			evidenceRefs: evidence,
			toolCallId: "c2",
			verifiedBy: "auditor",
		});
		const checkpoint = evaluateStageCheckpoint(graph, {
			branchId: main.id,
			stage: "execution",
			createdBy: "coordinator",
		});
		expect(checkpoint.passed).toBe(false);
		expect(checkpoint.missing.join("\n")).toContain("前置阶段「侦察」尚未通过检查点");
	});

	test("parallel branches merge verified nodes only; open hypotheses stay behind", () => {
		const { graph, main } = seeded();
		const verifiedNode = addHypothesisNode(graph, {
			branchId: main.id,
			stage: "recon",
			title: "已验证线索",
			hypothesis: "x",
			createdBy: "recon",
		}).node;
		if (!verifiedNode) throw new Error("node");
		verifyAttackChainNode(graph, {
			nodeId: verifiedNode.id,
			evidenceRefs: evidence,
			toolCallId: "c1",
			verifiedBy: "recon",
		});
		const alt = createBranch(graph, { name: "备选分支", parentBranchId: main.id, createdBy: "coordinator" }).branch;
		if (!alt) throw new Error("branch");
		const altVerified = addHypothesisNode(graph, {
			branchId: alt.id,
			stage: "initial_access",
			title: "备用入口",
			hypothesis: "y",
			createdBy: "worker",
		}).node;
		const altGuess = addHypothesisNode(graph, {
			branchId: alt.id,
			stage: "execution",
			title: "未验证猜测",
			hypothesis: "z",
			createdBy: "worker",
		}).node;
		if (!altVerified || !altGuess) throw new Error("node");
		verifyAttackChainNode(graph, {
			nodeId: altVerified.id,
			evidenceRefs: evidence,
			toolCallId: "c2",
			verifiedBy: "auditor",
		});

		const merged = mergeAttackChainBranch(graph, {
			sourceBranchId: alt.id,
			targetBranchId: main.id,
			by: "coordinator",
		});
		expect(merged.mergedNodeIds).toEqual([altVerified.id]);
		expect(merged.leftBehind).toEqual([altGuess.id]);
		expect(graph.nodes.find((node) => node.id === altVerified.id)?.branchId).toBe(main.id);
		expect(graph.nodes.find((node) => node.id === altGuess.id)?.branchId).toBe(alt.id);
		expect(activeAttackChainBranches(graph)).toHaveLength(1);
		expect(
			addHypothesisNode(graph, { branchId: alt.id, stage: "recon", title: "x", hypothesis: "y", createdBy: "w" })
				.error,
		).toContain("已关闭");
		expect(
			mergeAttackChainBranch(graph, { sourceBranchId: alt.id, targetBranchId: main.id, by: "x" }).error,
		).toContain("不是活跃分支");
		expect(abandonAttackChainBranch(graph, { branchId: main.id, by: "coordinator" }).branch?.status).toBe(
			"abandoned",
		);
	});

	test("refutation requires a reason and blocks verification", () => {
		const { graph, main } = seeded();
		const node = addHypothesisNode(graph, {
			branchId: main.id,
			stage: "recon",
			title: "猜测",
			hypothesis: "可能有服务",
			createdBy: "recon",
		}).node;
		if (!node) throw new Error("node");
		expect(refuteAttackChainNode(graph, { nodeId: node.id, reason: " ", by: "auditor" }).error).toContain("原因");
		expect(refuteAttackChainNode(graph, { nodeId: node.id, reason: "端口未开放", by: "auditor" }).node?.status).toBe(
			"refuted",
		);
		expect(
			verifyAttackChainNode(graph, { nodeId: node.id, evidenceRefs: evidence, toolCallId: "c", verifiedBy: "x" })
				.error,
		).toContain("已被否定");
	});

	test("snapshot keeps verified facts first, labels hypotheses unverified, and round-trips", () => {
		const { graph, main } = seeded();
		const verified = addHypothesisNode(graph, {
			branchId: main.id,
			stage: "recon",
			title: "已确认端口",
			hypothesis: "443 开放",
			createdBy: "recon",
		}).node;
		if (!verified) throw new Error("node");
		verifyAttackChainNode(graph, {
			nodeId: verified.id,
			evidenceRefs: evidence,
			toolCallId: "c1",
			verifiedBy: "recon",
		});
		addHypothesisNode(graph, {
			branchId: main.id,
			stage: "initial_access",
			title: "未验证猜想",
			hypothesis: "弱口令",
			createdBy: "worker",
		});
		const snapshot = buildAttackChainSnapshot(graph);
		expect(snapshot).toContain("已确认 1");
		expect(snapshot).toContain("待验证猜想 1");
		expect(snapshot).toContain("工具验证，可作前提");
		expect(snapshot).toContain("[猜想·未验证]");
		expect(snapshot.indexOf("已确认端口")).toBeLessThan(snapshot.indexOf("未验证猜想"));
		const restored = deserializeAttackChain(serializeAttackChain(graph), "e1");
		expect(restored?.nodes.map((node) => node.id)).toEqual(graph.nodes.map((node) => node.id));
		expect(deserializeAttackChain(serializeAttackChain(graph), "other-engine")).toBeNull();
		expect(deserializeAttackChain("not json", "e1")).toBeNull();
		const tiny = buildAttackChainSnapshot(graph, { maxChars: 200 });
		expect(tiny.length).toBeLessThanOrEqual(200);
		expect(tiny).toContain("快照已截断");
	});
});
