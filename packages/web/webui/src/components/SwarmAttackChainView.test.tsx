import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import type { SentinelAttackChainGraph } from "../types.ts";
import { SwarmAttackChainView } from "./SwarmAttackChainView.tsx";

const EVIDENCE = [{ kind: "file" as const, ref: "/work/evidence/scan.txt", label: "扫描输出" }];

function graph(): SentinelAttackChainGraph {
	return {
		engineId: "e1",
		revision: 4,
		updatedAt: 1,
		branches: [
			{
				id: "branch-1",
				engineId: "e1",
				name: "主线",
				status: "active",
				parentBranchId: null,
				mergedIntoBranchId: null,
				createdBy: "recon",
				createdAt: 1,
				updatedAt: 1,
			},
			{
				id: "branch-2",
				engineId: "e1",
				name: "备选入口",
				status: "merged",
				parentBranchId: "branch-1",
				mergedIntoBranchId: "branch-1",
				createdBy: "worker",
				createdAt: 2,
				updatedAt: 2,
			},
		],
		nodes: [
			{
				id: "node-1",
				engineId: "e1",
				branchId: "branch-1",
				stage: "recon",
				title: "管理员入口",
				hypothesis: "443 开放管理后台",
				status: "verified",
				evidenceRefs: EVIDENCE,
				toolCallId: "call-9",
				parentIds: [],
				originBranchId: "branch-1",
				createdBy: "recon",
				verifiedBy: "recon",
				verifiedAt: 3,
				refuteReason: null,
				createdAt: 1,
				updatedAt: 3,
			},
			{
				id: "node-2",
				engineId: "e1",
				branchId: "branch-1",
				stage: "recon",
				title: "备份目录",
				hypothesis: "可能有 /backup",
				status: "hypothesis",
				evidenceRefs: [],
				toolCallId: null,
				parentIds: [],
				originBranchId: "branch-1",
				createdBy: "recon",
				verifiedBy: null,
				verifiedAt: null,
				refuteReason: null,
				createdAt: 2,
				updatedAt: 2,
			},
		],
		checkpoints: [
			{
				id: "checkpoint-1",
				engineId: "e1",
				branchId: "branch-1",
				stage: "recon",
				passed: false,
				verifiedNodeIds: ["node-1"],
				missing: ["阶段「侦察」仍有未验证假设 node-2"],
				createdBy: "coordinator",
				createdAt: 4,
			},
		],
	};
}

function render(value: SentinelAttackChainGraph | undefined): string {
	return renderToStaticMarkup(<SwarmAttackChainView graph={value} />);
}

test("the chain shows verified facts and labels hypotheses as unverified guesses", () => {
	const html = render(graph());
	expect(html).toContain("已确认 1");
	expect(html).toContain("待验证 1");
	expect(html).toContain("管理员入口");
	expect(html).toContain("猜想 · 备份目录");
	expect(html).toContain("检查点未通过");
	expect(html).toContain("阶段「侦察」仍有未验证假设 node-2");
});

test("branches are labelled by status", () => {
	const html = render(graph());
	expect(html).toContain("主线");
	expect(html).toContain("备选入口 · 已合入");
});

test("an empty chain says how to record one", () => {
	expect(render(undefined)).toContain("尚未记录攻击链");
	expect(render({ ...graph(), branches: [], nodes: [], checkpoints: [] })).toContain("尚未记录攻击链");
});
