import { Empty, Space, Tag, Tooltip, Typography } from "antd";
import { memo, useMemo, useState } from "react";
import { t } from "../i18n.ts";
import type {
	SentinelAttackChainBranch,
	SentinelAttackChainGraph,
	SentinelAttackChainNode,
} from "../types.ts";

const { Text } = Typography;

/** The kill-chain stages in order; labels match the backend's stage words. */
const STAGES = [
	{ key: "recon", label: "侦察" },
	{ key: "initial_access", label: "初始访问" },
	{ key: "execution", label: "执行" },
	{ key: "persistence", label: "持久化" },
	{ key: "privilege_escalation", label: "权限提升" },
	{ key: "lateral_movement", label: "横向移动" },
	{ key: "collection", label: "收集" },
	{ key: "exfiltration", label: "外带" },
	{ key: "impact", label: "影响" },
] as const;

function stageLabel(stage: string): string {
	return STAGES.find((item) => item.key === stage)?.label ?? stage;
}

const STATUS_META: Record<SentinelAttackChainNode["status"], { label: string; color: string }> = {
	verified: { label: "已确认", color: "success" },
	hypothesis: { label: "猜想·未验证", color: "error" },
	refuted: { label: "已否定", color: "default" },
};

const BRANCH_STATUS_META: Record<SentinelAttackChainBranch["status"], { label: string; color: string }> = {
	active: { label: "活跃", color: "processing" },
	merged: { label: "已合入", color: "default" },
	abandoned: { label: "已放弃", color: "default" },
};

export interface SwarmAttackChainViewProps {
	graph: SentinelAttackChainGraph | undefined;
	/** Whether this view's tab is the one shown; other tabs are not mounted. */
	active?: boolean;
}

/**
 * The structured attack chain as a stage-by-branch matrix. Verified facts come
 * first and carry their evidence and tool provenance; hypotheses are labelled
 * unverified in red so they can never be read as facts. Runs are long-lived, so
 * it also summarises passed stage checkpoints.
 */
export const SwarmAttackChainView = memo(function SwarmAttackChainView({
	graph,
}: SwarmAttackChainViewProps) {
	const branches = useMemo(() => graph?.branches ?? [], [graph]);
	const nodes = useMemo(() => graph?.nodes ?? [], [graph]);
	const checkpoints = useMemo(() => graph?.checkpoints ?? [], [graph]);
	const [branchFilter, setBranchFilter] = useState<string | null>(null);
	const [nodeId, setNodeId] = useState<string | null>(null);

	if (!graph || branches.length === 0) {
		return (
			<Empty
				image={Empty.PRESENTED_IMAGE_SIMPLE}
				description={t("尚未记录攻击链：成员用 attack_chain_add 在阶段上记录假设，工具验证后 attack_chain_verify 确认。")}
			/>
		);
	}
	const shownNodes = branchFilter ? nodes.filter((node) => node.branchId === branchFilter) : nodes;
	const verified = shownNodes.filter((node) => node.status === "verified");
	const hypotheses = shownNodes.filter((node) => node.status === "hypothesis");
	const refuted = shownNodes.filter((node) => node.status === "refuted");
	const selected = nodeId ? nodes.find((node) => node.id === nodeId) : undefined;
	const passedCheckpoints = checkpoints.filter((checkpoint) => checkpoint.passed);
	const failedCheckpoints = checkpoints.filter((checkpoint) => !checkpoint.passed);

	const byStage = new Map<string, SentinelAttackChainNode[]>();
	for (const node of shownNodes) {
		const list = byStage.get(node.stage) ?? [];
		list.push(node);
		byStage.set(node.stage, list);
	}

	return (
		<div className="swarm-attack-chain">
			<Space size={8} wrap style={{ marginBottom: 8 }}>
				<Text strong>{t("攻击链")}</Text>
				<Text type="secondary" style={{ fontSize: 12 }}>
					rev {graph.revision} · 已确认 {verified.length} · 待验证 {hypotheses.length} · 已否定 {refuted.length}
				</Text>
				<Tag color={branchFilter ? "default" : "blue"} onClick={() => setBranchFilter(null)}>
					全部分支
				</Tag>
				{branches.map((branch) => {
					const meta = BRANCH_STATUS_META[branch.status];
					const isActive = branchFilter === branch.id;
					return (
						<Tooltip key={branch.id} title={`分支 ${branch.id}${branch.mergedIntoBranchId ? `，合入 ${branch.mergedIntoBranchId}` : ""}`}>
							<Tag
								color={isActive ? "blue" : meta.color}
								onClick={() => setBranchFilter(isActive ? null : branch.id)}
								style={{ cursor: "pointer" }}
							>
								{branch.name}
								{branch.status !== "active" ? ` · ${meta.label}` : ""}
							</Tag>
						</Tooltip>
					);
				})}
			</Space>
			<div className="swarm-attack-chain__matrix">
				{STAGES.map((stage) => {
					const stageNodes = byStage.get(stage.key) ?? [];
					const passed = passedCheckpoints.some(
						(checkpoint) =>
							checkpoint.stage === stage.key && (!branchFilter || checkpoint.branchId === branchFilter),
					);
					const stageVerified = stageNodes.filter((node) => node.status === "verified").length;
					return (
						<div key={stage.key} className="swarm-attack-chain__stage">
							<div className="swarm-attack-chain__stage-head">
								<Text strong>{stageLabel(stage.key)}</Text>
								{stageNodes.length > 0 && (
									<Text type="secondary" style={{ fontSize: 12 }}>
										{stageVerified}/{stageNodes.length}
									</Text>
								)}
								{passed && <Tag color="success">检查点通过</Tag>}
								{!passed && stageNodes.length > 0 && <Tag color="default">检查点未通过</Tag>}
							</div>
							{stageNodes.length === 0 ? (
								<Text type="secondary" style={{ fontSize: 12 }}>
									暂无节点
								</Text>
							) : (
								<div className="swarm-attack-chain__nodes">
									{stageNodes.map((node) => {
										const meta = STATUS_META[node.status];
										return (
											<Tag
												key={node.id}
												color={meta.color}
												onClick={() => setNodeId(node.id === nodeId ? null : node.id)}
												style={{ cursor: "pointer", maxWidth: "100%", whiteSpace: "normal" }}
											>
												{node.status === "hypothesis" ? "猜想 · " : ""}
												{node.title}
											</Tag>
										);
									})}
								</div>
							)}
						</div>
					);
				})}
			</div>
			{failedCheckpoints.length > 0 && (
				<div style={{ marginTop: 8 }}>
					<Text strong style={{ fontSize: 12 }}>
						{t("未通过的阶段检查点：")}
					</Text>
					{failedCheckpoints.slice(-5).map((checkpoint) => (
						<div key={checkpoint.id} style={{ fontSize: 12, color: "var(--ant-color-warning)" }}>
							{checkpoint.branchId} · {stageLabel(checkpoint.stage)}：{checkpoint.missing.join("；")}
						</div>
					))}
				</div>
			)}
			{selected && (
				<div className="swarm-attack-chain__detail">
					<Space size={6} wrap>
						<Tag color={STATUS_META[selected.status].color}>{STATUS_META[selected.status].label}</Tag>
						<Text strong>{selected.id}</Text>
						<Text>{stageLabel(selected.stage)}</Text>
						<Text type="secondary" style={{ fontSize: 12 }}>
							分支 {selected.branchId} · 记录 @{selected.createdBy}
							{selected.verifiedBy ? ` · 确认 @${selected.verifiedBy}` : ""}
						</Text>
					</Space>
					<div style={{ marginTop: 4 }}>
						<Text strong>{selected.title}</Text>：{selected.hypothesis}
					</div>
					{selected.evidenceRefs.length > 0 ? (
						<Space size={4} wrap style={{ marginTop: 4 }}>
							{selected.evidenceRefs.map((ref, index) => (
								<Tag key={index} style={{ fontFamily: "monospace", fontSize: 12 }}>
									[{ref.kind}] {ref.label ? `${ref.label}: ` : ""}
									{ref.ref}
								</Tag>
							))}
							{selected.toolCallId && <Tag color="success">工具调用 {selected.toolCallId}</Tag>}
						</Space>
					) : (
						<Text type="danger" style={{ fontSize: 12, display: "block", marginTop: 4 }}>
							无证据绑定：未经工具验证的猜想，其他成员不得作为事实前提引用。
						</Text>
					)}
					{selected.refuteReason && (
						<Text type="secondary" style={{ fontSize: 12, display: "block", marginTop: 4 }}>
							否定原因：{selected.refuteReason}
						</Text>
					)}
				</div>
			)}
		</div>
	);
});
