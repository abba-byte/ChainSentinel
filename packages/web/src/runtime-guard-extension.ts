/**
 * Engine-member runtime guard as a pi extension.
 *
 * The guard is deterministic (see `swarm-runtime-guard.ts`) and is evaluated
 * on the `tool_call` event, which fires for every tool before it runs: bash,
 * edits, MCP and plugin tools, codemode, and sub-agent tools. A `block` verdict
 * is final; the later LLM judge may only tighten an `allow`, never widen a
 * block. Holding a high-risk call (`require_human`) blocks it in an unattended
 * member session, where nobody can answer, with a message telling the model to
 * stop and report to the coordinator.
 */

import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { RuntimeGuardVerdict } from "./swarm-runtime-guard.ts";

export function createRuntimeGuardExtension(
	check: (toolName: string, args: unknown) => RuntimeGuardVerdict,
	message: (verdict: RuntimeGuardVerdict) => string,
): ExtensionFactory {
	return (pi) => {
		pi.on("tool_call", (event) => {
			const verdict = check(event.toolName, event.input);
			if (verdict.decision === "allow") return undefined;
			return { block: true, reason: message(verdict) };
		});
	};
}
