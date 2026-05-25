import type { SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import { SandboxManager } from "@anthropic-ai/sandbox-runtime";
import { spawn, type ChildProcess } from "node:child_process";
import type { SandboxBackend } from "./sandbox-backend";

export class SandboxRuntimeBackend implements SandboxBackend {
	public readonly kind = "runtime";

	private initialized = false;

	checkDependencies(): { errors: string[]; warnings: string[] } {
		return SandboxManager.checkDependencies();
	}

	async setConfig(config: SandboxRuntimeConfig): Promise<void> {
		if (this.initialized) {
			SandboxManager.updateConfig(config);
		} else {
			await SandboxManager.initialize(config);
			this.initialized = true;
		}
	}

	async runCommand(command: string, cwd: string): Promise<ChildProcess> {
		if (!this.initialized) {
			throw new Error("Sandbox not initialized");
		}
		const wrapped = await SandboxManager.wrapWithSandbox(command);
		return spawn("bash", ["-c", wrapped], { cwd, stdio: ["ignore", "pipe", "pipe"], detached: true });
	}

	async reset(): Promise<void> {
		await SandboxManager.reset();
	}
}
