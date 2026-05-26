import type { SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import type { ChildProcess } from "node:child_process";

// ============================================================================
// SandboxBackend — abstract interface for sandboxing strategies
// ============================================================================

export interface SandboxBackend {
	/** Human-readable identifier (e.g. "runtime", "docker") */
	kind: string;

	/** Check whether the required host dependencies are available. */
	checkDependencies(): { errors: string[]; warnings: string[] };

	/**
	 * Set the sandbox config. On first call initializes the backend (starts
	 * containers, proxies, etc.). On subsequent calls updates the live config
	 * (recreates containers with new mounts for docker backend).
	 */
	setConfig(config: SandboxRuntimeConfig): Promise<void>;

	/**
	 * Force recreate the sandbox with new config (bypasses mount comparison).
	 * Used by sandbox_ask to apply permission changes immediately.
	 * Optional — only Docker backend implements this.
	 */
	recreateContainer?(config: SandboxRuntimeConfig): Promise<void>;

	/**
	 * Run a command inside the sandbox. Returns the spawned host process.
	 * The backend handles wrapping, spawning, and internal task tracking.
	 * The caller owns the process lifecycle (stdout/stderr piping, exit handling).
	 * May be async (e.g. runtime backend awaits wrapWithSandbox).
	 */
	runCommand(command: string, cwd: string): ChildProcess | Promise<ChildProcess>;

	/** Tear down proxies, containers, sockets, etc. */
	reset(): Promise<void>;
}

export { SandboxRuntimeBackend } from "./sandbox-backend-runtime";
export { DockerSandboxBackend } from "./sandbox-backend-docker";
