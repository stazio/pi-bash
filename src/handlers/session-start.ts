import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	app,
	tasks,
	lastLogPosition,
	dismissedIds,
	isProcessAlive,
} from "../state";
import { createTaskFromSaved } from "../utils";
import { loadSandboxConfig, getEffectiveConfig } from "../sandbox-config";
import { SandboxRuntimeBackend, DockerSandboxBackend } from "../sandbox-backend";
import { DockerFileProxy } from "../handlers/docker-file-proxy";

type SessionStartCtx = Parameters<Parameters<ExtensionAPI["on"]>[1]>[0];

export function registerSessionStart(pi: ExtensionAPI) {
	pi.on("session_start", async (_event, ctx) => {
		const branchEntries = ctx.sessionManager.getBranch();
		const savedData: Array<{
			id: string;
			command: string;
			pid: number;
			startedAt: number;
			exitCode: number | null;
			signal: string | null;
			outputFile: string;
		}> = [];

		for (const entry of branchEntries) {
			if (entry.type === "custom" && entry.customType === "bash-tasks" && entry.data) {
				const data = entry.data as typeof savedData;
				if (Array.isArray(data)) {
					savedData.push(...data);
				}
			}
		}

		tasks.clear();
		lastLogPosition.clear();
		dismissedIds.clear();

		// Restore dismissed IDs
		for (const entry of branchEntries) {
			if (entry.type === "custom" && entry.customType === "bash-dismissed" && entry.data) {
				const data = entry.data as string[];
				if (Array.isArray(data)) {
					for (const id of data) dismissedIds.add(id);
				}
			}
		}

		for (const t of savedData) {
			// Skip dismissed tasks
			if (dismissedIds.has(t.id)) continue;
			// Skip dead running tasks (exitCode null but PID gone)
			if (t.exitCode === null && !isProcessAlive(t.pid)) continue;

			const task = createTaskFromSaved(t);
			tasks.set(t.id, task);
			// Read file size for log cursor
			try {
				const { readFile } = await import("node:fs/promises");
				const content = await readFile(t.outputFile, "utf-8");
				lastLogPosition.set(t.id, content.length);
			} catch {
				lastLogPosition.set(t.id, 0);
			}
		}

		// Update counter
		const ids = savedData.filter((t) => /^\d+$/.test(t.id.replace("task-", "")));
		if (ids.length > 0) {
			app.taskIdCounter = Math.max(...ids.map((t) => parseInt(t.id.replace("task-", ""), 10)));
		}

		// Initialize sandbox
		const noSandbox = pi.getFlag("no-sandbox") as boolean;
		if (noSandbox) {
			app.sandboxBackend = null;
			app.dockerFileProxy = null;
			ctx.ui.notify("Sandbox disabled via --no-sandbox", "warning");
		} else {
			const config = loadSandboxConfig(ctx.cwd);
			if (!config) {
				// No .pi/sandbox.json — sandbox off, clear any stale state
				app.sandboxBackend = null;
				app.currentSandboxConfig = null;
				app.dockerFileProxy = null;
				app.sandboxFailed = false;
			} else {
				const backendKind = pi.getFlag("sandbox-backend") as string;
				const backend = backendKind === "docker"
					? new DockerSandboxBackend()
					: new SandboxRuntimeBackend();

				const deps = backend.checkDependencies();
				if (deps.errors.length === 0) {
					try {
						app.currentSandboxConfig = config;
						app.sandboxBackend = backend;
						await backend.setConfig(getEffectiveConfig(config));

						// Create file proxy for docker backend (resolves container ID dynamically)
						if (backend.kind === "docker") {
							app.dockerFileProxy = new DockerFileProxy();
						} else {
							app.dockerFileProxy = null;
						}

						const netCount = config.network.allowedDomains.length;
						const writeCount = getEffectiveConfig(config).filesystem.allowWrite.length;
						ctx.ui.setStatus(
							"sandbox",
							ctx.ui.theme.fg("accent", `🔒 Sandbox: ${netCount} domains, ${writeCount} write paths`),
						);
						pi.sendMessage({
							content: [
								{ type: "text", text: `All bash commands are sandboxed: ${netCount} allowed domains, ${writeCount} write paths. Network and filesystem access outside these restrictions will fail. When a command is blocked by the sandbox, use sandbox_ask to request permission for the specific path.` },
							],
							steering: true,
						});
					} catch (err) {
						// Fail closed: abort sandbox, block all bash commands
						app.sandboxFailed = true;
						app.sandboxBackend = null;
						app.dockerFileProxy = null;
						ctx.ui.notify(`Sandbox init failed: ${err instanceof Error ? err.message : err}`, "error");
					}
				} else {
					ctx.ui.notify(`Sandbox dependencies missing: ${deps.errors.join(", ")}`, "warning");
				}
			}
		}
	});
}
