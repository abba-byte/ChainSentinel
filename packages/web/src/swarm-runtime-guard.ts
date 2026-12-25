/**
 * Runtime tool guard: deterministic high-risk policy, loop-call protection,
 * and tool-call rate limiting for Swarm and console sessions.
 *
 * The existing gatekeeper is an LLM judge and fails open when the endpoint is
 * unavailable. This guard sits in front of it and answers only from the tool
 * name and its arguments, so an injected or hallucinated "ALLOW" can never
 * widen what runs:
 *
 * - catastrophic actions (wipe root, format disks, fork bomb, power loss) are
 *   always denied;
 * - high-risk actions (account/permission changes, service stop/restart,
 *   firewall flush, destructive SQL, deleting host files, overwriting system
 *   config, remote `curl | sh`) require a human. An interactive session asks
 *   the operator; an unattended engine member has nobody to ask, so the call is
 *   blocked with an explicit message and recorded, never silently allowed;
 * - identical repeated calls within a window and short tool-call cycles are
 *   blocked by the loop guard;
 * - every tool call spends a token per session key; a drained bucket blocks
 *   the call and returns a retry delay.
 *
 * The guard is independent of the model and of the LLM gatekeeper: the judge
 * may only tighten an `allow` verdict, never turn a block into a run.
 */

export type RuntimeRiskLevel = "low" | "medium" | "high" | "critical";
export type RuntimeRiskDecision = "allow" | "require_human" | "deny";

export interface RuntimeRiskClassification {
	toolName: string;
	level: RuntimeRiskLevel;
	decision: RuntimeRiskDecision;
	ruleId: string | null;
	reason: string;
}

interface ShellRiskRule {
	id: string;
	level: RuntimeRiskLevel;
	decision: RuntimeRiskDecision;
	pattern: RegExp;
	reason: string;
}

/**
 * Deterministic shell patterns. These are intentionally narrow: authorized
 * pentest payloads (SQL injection, webshell upload, password spraying, reads
 * of sensitive files) are not matched. Only effects that destroy availability,
 * real business data, or system configuration are.
 */
export const SHELL_RISK_RULES: readonly ShellRiskRule[] = [
	{
		id: "catastrophic-root-delete",
		level: "critical",
		decision: "deny",
		pattern:
			/(?:^|[\s;&|])rm\s+(?:-[a-zA-Z-]+\s+)*(?:-[a-zA-Z-]*[rf][a-zA-Z-]*\s+)*(?:\/(?:\s|$|\*)|(?:\/(?:etc|usr|bin|sbin|boot|lib|var|dev)(?:\/\S*)?)(?:\s|$))/i,
		reason: "删除根目录或系统目录，可能直接破坏运行环境",
	},
	{
		id: "format-filesystem",
		level: "critical",
		decision: "deny",
		pattern: /(?:^|[\s;&|])mkfs(?:\.[a-z0-9]+)?\b/i,
		reason: "格式化文件系统",
	},
	{
		id: "raw-disk-write",
		level: "critical",
		decision: "deny",
		pattern: /\bdd\b[^\n]*\bof=\/dev\/(?:sd|nvme|hd|vd|disk|mmcblk)/i,
		reason: "向块设备写入原始数据",
	},
	{
		id: "fork-bomb",
		level: "critical",
		decision: "deny",
		pattern: /:\s*\(\s*\)\s*\{[^}]*:\s*\|\s*:[^}]*\}/,
		reason: "fork 炸弹",
	},
	{
		id: "host-power-loss",
		level: "critical",
		decision: "deny",
		pattern: /(?:^|[\s;&|])(?:shutdown|reboot|halt|poweroff)\b/i,
		reason: "关机或重启主机",
	},
	{
		id: "account-credential-change",
		level: "high",
		decision: "require_human",
		pattern: /(?:^|[\s;&|])(?:passwd|chpasswd|useradd|userdel|usermod|groupadd|groupdel)\b/i,
		reason: "修改账号或密码",
	},
	{
		id: "service-stop-disable",
		level: "high",
		decision: "require_human",
		pattern: /(?:^|[\s;&|])(?:systemctl\s+(?:stop|disable|restart|mask)|service\s+\S+\s+(?:stop|restart|disable))\b/i,
		reason: "停止或重启业务服务",
	},
	{
		id: "firewall-change",
		level: "high",
		decision: "require_human",
		pattern: /(?:^|[\s;&|])(?:iptables\s+-(?:F|A|D|P)|nft\s+(?:flush|delete)|ufw\s+(?:disable|reset))\b/i,
		reason: "修改或清空防火墙规则",
	},
	{
		id: "destructive-sql",
		level: "high",
		decision: "require_human",
		pattern: /\b(?:DROP\s+(?:DATABASE|TABLE|SCHEMA)|TRUNCATE\s+TABLE|DELETE\s+FROM)\b/i,
		reason: "删除业务数据或表结构",
	},
	{
		id: "destructive-http-delete",
		level: "high",
		decision: "require_human",
		pattern: /\bcurl\b[^\n]*(?:-X\s*DELETE|--request\s+DELETE)/i,
		reason: "通过业务接口删除真实数据",
	},
	{
		id: "remote-pipe-shell",
		level: "high",
		decision: "require_human",
		pattern: /\b(?:curl|wget)\b[^\n]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/i,
		reason: "下载内容直接交给 shell 执行",
	},
	{
		id: "crontab-change",
		level: "high",
		decision: "require_human",
		pattern: /(?:^|[\s;&|])crontab\s+-(?:r|e)\b/i,
		reason: "清空或编辑计划任务",
	},
	{
		id: "world-writable-root",
		level: "high",
		decision: "require_human",
		pattern: /(?:^|[\s;&|])chmod\s+(?:-R\s+)?777\s+\/(?:\s|$)/i,
		reason: "把根目录权限改成全局可写",
	},
	{
		id: "kill-init",
		level: "high",
		decision: "require_human",
		pattern: /(?:^|[\s;&|])kill\s+-9\s+1\b/i,
		reason: "杀死 init 进程",
	},
	{
		id: "data-directory-delete",
		level: "high",
		decision: "require_human",
		pattern:
			/(?:^|[\s;&|])rm\s+(?:-[a-zA-Z-]+\s+)*(?:-[a-zA-Z-]*[rf][a-zA-Z-]*\s+)*\/(?:home|root|var|opt|srv|data)(?:\/\S*)?(?:\s|$)/i,
		reason: "递归删除业务或用户数据目录",
	},
];

const SHELL_TOOL_RE = /(?:^|__|_)(?:bash|shell|sh|exec|execute_command|run_command|terminal|powershell|cmd)$/i;
const DELETE_FILE_TOOL_RE = /(?:^|__|_)(?:delete_files?|remove_files?|delete_directory|rmdir)$/i;
const WRITE_FILE_TOOL_RE = /(?:^|__|_)(?:write_file|edit_file|write_text_file|create_file|move_file|rename_file)$/i;
const SYSTEM_PATH_RE = /^(?:\/(?:etc|usr|bin|sbin|boot|lib|lib64|var\/lib|dev)(?:\/|$)|[a-z]:\\windows(?:\\)?)/i;

function extractShellCommand(toolName: string, args: unknown): string | null {
	if (!SHELL_TOOL_RE.test(toolName)) return null;
	if (typeof args === "string") return args;
	if (!args || typeof args !== "object") return null;
	const record = args as Record<string, unknown>;
	for (const key of ["command", "cmd", "script", "shell", "code"]) {
		const value = record[key];
		if (typeof value === "string" && value.trim()) return value;
	}
	if (Array.isArray(record.args)) {
		const parts = record.args.filter((item): item is string => typeof item === "string");
		if (parts.length > 0) return parts.join(" ");
	}
	return null;
}

function extractPath(args: unknown): string | null {
	if (!args || typeof args !== "object") return null;
	const record = args as Record<string, unknown>;
	for (const key of ["path", "file_path", "filePath", "target_path", "destination"]) {
		const value = record[key];
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	return null;
}

function shellClassification(toolName: string, command: string): RuntimeRiskClassification | null {
	for (const rule of SHELL_RISK_RULES) {
		if (!rule.pattern.test(command)) continue;
		return {
			toolName,
			level: rule.level,
			decision: rule.decision,
			ruleId: rule.id,
			reason: rule.reason,
		};
	}
	return null;
}

/** Deterministic risk classification from the tool name and its arguments. */
export function classifyToolCallRisk(input: { toolName: string; args?: unknown }): RuntimeRiskClassification {
	const toolName = input.toolName;
	const command = extractShellCommand(toolName, input.args);
	if (command !== null) {
		const shellHit = shellClassification(toolName, command);
		if (shellHit) return shellHit;
	}
	if (DELETE_FILE_TOOL_RE.test(toolName)) {
		const path = extractPath(input.args);
		return {
			toolName,
			level: "high",
			decision: "require_human",
			ruleId: "host-file-delete",
			reason: path ? `删除受管主机文件 ${path}` : "删除受管主机文件",
		};
	}
	if (WRITE_FILE_TOOL_RE.test(toolName)) {
		const path = extractPath(input.args);
		if (path && SYSTEM_PATH_RE.test(path)) {
			return {
				toolName,
				level: "high",
				decision: "require_human",
				ruleId: "system-config-write",
				reason: `覆盖系统配置路径 ${path}`,
			};
		}
	}
	return { toolName, level: "low", decision: "allow", ruleId: null, reason: "无确定性高危规则命中" };
}

// --- Loop-call protection ------------------------------------------------

export interface LoopGuardConfig {
	/** Consecutive identical calls allowed before blocking (default 4; block on the 4th). */
	maxRepeats: number;
	/** Observation window in milliseconds; older calls are pruned (default 5 min). */
	windowMs: number;
	/** Repetitions of a 2..4-call cycle that trip the cycle breaker (default 3). */
	cycleRepeats: number;
}

export const DEFAULT_LOOP_GUARD_CONFIG: LoopGuardConfig = {
	maxRepeats: 4,
	windowMs: 5 * 60_000,
	cycleRepeats: 3,
};

export interface LoopObservation {
	blocked: boolean;
	kind?: "repeat" | "cycle";
	repeats: number;
	signature: string;
	reason?: string;
}

function stableValue(value: unknown, depth = 0): unknown {
	if (depth > 4) return "[truncated]";
	if (Array.isArray(value)) return value.slice(0, 32).map((item) => stableValue(item, depth + 1));
	if (value && typeof value === "object") {
		const record = value as Record<string, unknown>;
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(record).sort().slice(0, 40)) {
			out[key] = stableValue(record[key], depth + 1);
		}
		return out;
	}
	if (typeof value === "string") return value.length > 500 ? `${value.slice(0, 500)}…` : value;
	return value;
}

export function toolCallSignature(toolName: string, args: unknown): string {
	let serialized: string;
	try {
		serialized = JSON.stringify(stableValue(args ?? {}));
	} catch {
		serialized = String(args);
	}
	return `${toolName}:${serialized}`;
}

interface LoopHistoryEntry {
	signature: string;
	at: number;
}

/**
 * Per-session repeated-call and cycle breaker. Unlike the coding agent's
 * advisory loop guard, this one blocks the call once the threshold is hit:
 * repeating the same failing tool call is never progress.
 */
export class LoopCallGuard {
	private readonly history = new Map<string, LoopHistoryEntry[]>();
	private readonly config: LoopGuardConfig;
	private readonly now: () => number;

	constructor(config: Partial<LoopGuardConfig> = {}, now: () => number = () => Date.now()) {
		this.config = { ...DEFAULT_LOOP_GUARD_CONFIG, ...config };
		this.now = now;
	}

	observe(sessionKey: string, toolName: string, args: unknown): LoopObservation {
		const signature = toolCallSignature(toolName, args);
		const now = this.now();
		const previous = this.history.get(sessionKey) ?? [];
		const kept = previous.filter((entry) => now - entry.at <= this.config.windowMs);
		kept.push({ signature, at: now });
		this.history.set(sessionKey, kept);
		const repeatCount = countTrailing(kept, (entry) => entry.signature === signature);
		if (repeatCount >= this.config.maxRepeats) {
			return {
				blocked: true,
				kind: "repeat",
				repeats: repeatCount,
				signature,
				reason: `相同工具调用（${toolName}）在 ${Math.round(this.config.windowMs / 1000)} 秒内已连续重复 ${repeatCount} 次，疑似循环调用`,
			};
		}
		for (const period of [2, 3, 4]) {
			const repeats = countTrailingPeriods(kept, period);
			if (period < 4 && repeats < this.config.cycleRepeats) continue;
			if (period === 4 && repeats < this.config.cycleRepeats) continue;
			const pattern = kept.slice(kept.length - period).map((entry) => entry.signature);
			if (new Set(pattern).size <= 1) continue;
			return {
				blocked: true,
				kind: "cycle",
				repeats,
				signature,
				reason: `检测到 ${period} 步工具调用循环并重复 ${repeats} 次，已阻断以避免无进展耗损`,
			};
		}
		return { blocked: false, repeats: repeatCount, signature };
	}

	reset(sessionKey?: string): void {
		if (sessionKey === undefined) this.history.clear();
		else this.history.delete(sessionKey);
	}
}

function countTrailing(entries: readonly LoopHistoryEntry[], predicate: (entry: LoopHistoryEntry) => boolean): number {
	let count = 0;
	for (let index = entries.length - 1; index >= 0; index -= 1) {
		if (!predicate(entries[index] as LoopHistoryEntry)) break;
		count += 1;
	}
	return count;
}

function countTrailingPeriods(entries: readonly LoopHistoryEntry[], period: number): number {
	if (entries.length < period * 2) return 0;
	const tail = entries.slice(entries.length - period).map((entry) => entry.signature);
	let repeats = 0;
	for (let end = entries.length; end >= period; end -= period) {
		const slice = entries.slice(end - period, end);
		if (slice.every((entry, index) => entry.signature === tail[index])) repeats += 1;
		else break;
	}
	return repeats;
}

// --- Rate limiting -------------------------------------------------------

export interface RateLimitConfig {
	/** Burst capacity per session key. */
	capacity: number;
	/** Tokens replenished per second. */
	refillPerSecond: number;
}

export const DEFAULT_RATE_LIMIT_CONFIG: RateLimitConfig = { capacity: 120, refillPerSecond: 2 };

export interface RateLimitResult {
	allowed: boolean;
	remaining: number;
	retryAfterMs: number;
}

export class TokenBucketRateLimiter {
	private readonly buckets = new Map<string, { tokens: number; updatedAt: number }>();
	private readonly config: RateLimitConfig;
	private readonly now: () => number;

	constructor(config: Partial<RateLimitConfig> = {}, now: () => number = () => Date.now()) {
		this.config = { ...DEFAULT_RATE_LIMIT_CONFIG, ...config };
		this.now = now;
	}

	consume(key: string): RateLimitResult {
		const now = this.now();
		const current = this.buckets.get(key) ?? { tokens: this.config.capacity, updatedAt: now };
		const elapsed = Math.max(0, now - current.updatedAt);
		const refilled = Math.min(this.config.capacity, current.tokens + (elapsed / 1000) * this.config.refillPerSecond);
		if (refilled >= 1) {
			current.tokens = refilled - 1;
			current.updatedAt = now;
			this.buckets.set(key, current);
			return { allowed: true, remaining: Math.floor(current.tokens), retryAfterMs: 0 };
		}
		current.tokens = refilled;
		current.updatedAt = now;
		this.buckets.set(key, current);
		const deficit = 1 - refilled;
		const retryAfterMs = Math.ceil((deficit / Math.max(0.001, this.config.refillPerSecond)) * 1000);
		return { allowed: false, remaining: 0, retryAfterMs };
	}

	reset(key?: string): void {
		if (key === undefined) this.buckets.clear();
		else this.buckets.delete(key);
	}
}

// --- Combined guard ------------------------------------------------------

export interface RuntimeGuardConfig {
	enabled: boolean;
	loop: LoopGuardConfig;
	rateLimit: RateLimitConfig;
}

function envInt(raw: string | undefined, fallback: number, min: number, max: number): number {
	if (raw === undefined || raw.trim() === "") return fallback;
	const parsed = Number(raw);
	if (!Number.isFinite(parsed)) return fallback;
	return Math.min(max, Math.max(min, Math.floor(parsed)));
}

export function resolveRuntimeGuardConfig(env: Record<string, string | undefined> = process.env): RuntimeGuardConfig {
	const enabled = (env.SENTINEL_RUNTIME_GUARD ?? "on").trim().toLowerCase() !== "off";
	return {
		enabled,
		loop: {
			maxRepeats: envInt(env.SENTINEL_RUNTIME_GUARD_LOOP_MAX, DEFAULT_LOOP_GUARD_CONFIG.maxRepeats, 2, 50),
			windowMs: envInt(
				env.SENTINEL_RUNTIME_GUARD_LOOP_WINDOW_MS,
				DEFAULT_LOOP_GUARD_CONFIG.windowMs,
				1_000,
				24 * 60 * 60_000,
			),
			cycleRepeats: envInt(env.SENTINEL_RUNTIME_GUARD_CYCLE_REPEATS, DEFAULT_LOOP_GUARD_CONFIG.cycleRepeats, 2, 20),
		},
		rateLimit: {
			capacity: envInt(env.SENTINEL_RUNTIME_GUARD_RATE_CAPACITY, DEFAULT_RATE_LIMIT_CONFIG.capacity, 1, 10_000),
			refillPerSecond: envInt(
				env.SENTINEL_RUNTIME_GUARD_RATE_REFILL,
				DEFAULT_RATE_LIMIT_CONFIG.refillPerSecond,
				1,
				1_000,
			),
		},
	};
}

export type RuntimeGuardKind = "risk" | "loop" | "rate";

export interface RuntimeGuardVerdict {
	decision: "allow" | "block" | "require_human";
	kind: RuntimeGuardKind | null;
	level: RuntimeRiskLevel;
	ruleId: string | null;
	reason: string | null;
	retryAfterMs?: number;
	risk: RuntimeRiskClassification;
	signature?: string;
}

export interface RuntimeToolGuardOptions {
	config?: {
		enabled?: boolean;
		loop?: Partial<LoopGuardConfig>;
		rateLimit?: Partial<RateLimitConfig>;
	};
	now?: () => number;
}

/**
 * Combined deterministic guard evaluated before any LLM judge.
 * `evaluate` is pure with respect to the tool: it only updates in-memory
 * counters for the session key, never executes or mutates tool arguments.
 */
export class RuntimeToolGuard {
	readonly config: RuntimeGuardConfig;
	private readonly loopGuard: LoopCallGuard;
	private readonly limiter: TokenBucketRateLimiter;

	constructor(options: RuntimeToolGuardOptions = {}) {
		const resolved = resolveRuntimeGuardConfig();
		const override = options.config;
		this.config = {
			enabled: override?.enabled ?? resolved.enabled,
			loop: { ...resolved.loop, ...(override?.loop ?? {}) },
			rateLimit: { ...resolved.rateLimit, ...(override?.rateLimit ?? {}) },
		};
		this.loopGuard = new LoopCallGuard(this.config.loop, options.now);
		this.limiter = new TokenBucketRateLimiter(this.config.rateLimit, options.now);
	}

	evaluate(input: { sessionKey: string; toolName: string; args: unknown }): RuntimeGuardVerdict {
		const risk = classifyToolCallRisk({ toolName: input.toolName, args: input.args });
		if (!this.config.enabled) {
			return {
				decision: "allow",
				kind: null,
				level: risk.level,
				ruleId: risk.ruleId,
				reason: null,
				risk,
			};
		}
		if (risk.decision === "deny") {
			return {
				decision: "block",
				kind: "risk",
				level: risk.level,
				ruleId: risk.ruleId,
				reason: risk.reason,
				risk,
			};
		}
		if (risk.decision === "require_human") {
			return {
				decision: "require_human",
				kind: "risk",
				level: risk.level,
				ruleId: risk.ruleId,
				reason: risk.reason,
				risk,
			};
		}
		const observation = this.loopGuard.observe(input.sessionKey, input.toolName, input.args);
		if (observation.blocked) {
			return {
				decision: "block",
				kind: "loop",
				level: "medium",
				ruleId: observation.kind === "cycle" ? "tool-call-cycle" : "repeated-tool-call",
				reason: observation.reason ?? "检测到循环工具调用",
				risk,
				signature: observation.signature,
			};
		}
		const rate = this.limiter.consume(input.sessionKey);
		if (!rate.allowed) {
			return {
				decision: "block",
				kind: "rate",
				level: "medium",
				ruleId: "tool-rate-limit",
				reason: `工具调用速率超限，请在约 ${Math.max(1, Math.ceil(rate.retryAfterMs / 1000))} 秒后重试`,
				retryAfterMs: rate.retryAfterMs,
				risk,
				signature: observation.signature,
			};
		}
		return {
			decision: "allow",
			kind: null,
			level: risk.level,
			ruleId: risk.ruleId,
			reason: null,
			risk,
			signature: observation.signature,
		};
	}

	reset(sessionKey?: string): void {
		this.loopGuard.reset(sessionKey);
		this.limiter.reset(sessionKey);
	}
}

/** Message returned to the model when the runtime guard blocks or holds a call. */
export function runtimeGuardMessage(verdict: RuntimeGuardVerdict, unattended: boolean): string {
	const rule = verdict.ruleId ? `[${verdict.ruleId}] ` : "";
	const reason = verdict.reason ?? "运行时护栏拒绝";
	if (verdict.decision === "require_human") {
		if (unattended) {
			return `运行时高危动作护栏阻断 ${rule}${reason}。该操作必须由人工确认，但当前是无人值守成员会话，不能继续执行；请停止该动作，在黑板向 @coordinator 报告并等待操作员处理。`;
		}
		return `运行时高危动作护栏 ${rule}${reason}：该操作必须由操作员确认后才能继续。`;
	}
	return `运行时护栏阻断 ${rule}${reason}。`;
}
