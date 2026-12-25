import { defineConfig, mergeConfig } from "vitest/config";
import baseConfig, { workspaceSourcePaths } from "../../vitest.base.ts";

/**
 * Safety regression suite: behavior-level safety properties of the Swarm
 * runtime (credibility labels, evidence binding, premise isolation, loop and
 * rate limits, deterministic high-risk policy, DAG gating, stage checkpoints,
 * trace redaction). It runs fully offline against the faux/runtime model.
 */
export default mergeConfig(
	baseConfig,
	defineConfig({
		test: {
			globals: true,
			environment: "node",
			testTimeout: 120000,
			include: ["test/safety/**/*.safety.ts"],
			env: { PI_OFFLINE: "1", SENTINEL_ALLOW_HOST_SESSIONS: "1" },
			unstubEnvs: true,
			reporters: ["default"],
		},
		resolve: {
			alias: [
				{
					find: /^@earendil-works\/pi-coding-agent$/,
					replacement: workspaceSourcePaths.codingAgentIndex,
				},
			],
		},
	}),
);
