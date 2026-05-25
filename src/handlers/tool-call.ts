import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { app } from "../state";
import { resolvePathForSandbox, isPathUnder } from "../utils";
import { getEffectiveConfig } from "../sandbox-config";

const LOG_FILE = join(homedir(), ".pi", "agent", "logs", "docker-proxy.log");

function log(msg: string): void {
	try {
		mkdirSync(join(homedir(), ".pi", "agent", "logs"), { recursive: true });
		appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${msg}\n`);
	} catch { /* best effort */ }
}

type ToolCallEvent = Parameters<Parameters<ExtensionAPI["on"]>[1]>[0];
type ToolCallCtx = Parameters<Parameters<ExtensionAPI["on"]>[1]>[1];
type ToolResultEvent = Parameters<Parameters<ExtensionAPI["on"]>[1]>[0] & { type: "tool_result" };

export function registerToolCallInterceptor(pi: ExtensionAPI) {
	// Before tool execution: enforce path policy + proxy files for docker
	pi.on("tool_call", async (event: ToolCallEvent, ctx: ToolCallCtx) => {
		if (!event.input) return;

		const tool = event.toolName;
		if (tool !== "read" && tool !== "write" && tool !== "edit") return;

		if (app.sandboxBackend?.kind === "docker") {
			log(`tool_call: ${tool}, proxy=${!!app.dockerFileProxy}`);
		}

		const input = event.input as Record<string, unknown>;
		const rawPath = input.path as string;
		if (!rawPath) return;

		const path = resolvePathForSandbox(rawPath);

		// --- Path policy enforcement ---
		if (app.sandboxEnabled && app.currentSandboxConfig) {
			const eff = getEffectiveConfig(app.currentSandboxConfig);
			const denyRead = (eff.filesystem.denyRead ?? []).map(p => resolvePathForSandbox(p));
			const allowRead = (eff.filesystem.allowRead ?? []).map(p => resolvePathForSandbox(p));
			const allowWrite = (eff.filesystem.allowWrite ?? []).map(p => resolvePathForSandbox(p));

			// Read: block if path is under a denyRead directory (unless under an allowRead exception)
			if (tool === "read") {
				for (const denied of denyRead) {
					if (isPathUnder(path, denied)) {
						const excepted = allowRead.some(ar => isPathUnder(path, ar));
						if (!excepted) {
							return { block: true, reason: `Blocked by sandbox: ${path} is in denied read path ${denied}. Use sandbox_ask to request permission.` };
						}
					}
				}
			}

			// Write/edit: block if path is NOT under an allowed write directory
			if (tool === "write" || tool === "edit") {
				if (!allowWrite.some(aw => isPathUnder(path, aw))) {
					return { block: true, reason: `Blocked by sandbox: ${path} is not in allowed write paths. Use sandbox_ask to request permission.` };
				}
			}
		}

		// --- Docker file proxy ---
		const proxy = app.dockerFileProxy;
		if (!proxy) {
			if (app.sandboxBackend?.kind === "docker") {
				log("proxy not initialized yet");
			}
			return;
		}

		if (tool === "read") {
			// Copy from container to temp, redirect path
			const tempPath = proxy.copyToTemp(path);
			if (tempPath) {
				log(`read: redirecting ${path} → ${tempPath}`);
				input.path = tempPath;
			}
		}

		if (tool === "edit") {
			// Copy from container to temp, redirect path. After edit, sync back.
			const tempPath = proxy.copyToTemp(path);
			if (tempPath) {
				input.path = tempPath;
				// Store original path for sync-back in tool_result
				(ctx as any)._proxyOriginalPath = path;
			}
		}

		if (tool === "write") {
			// For writes, the file may not exist yet. After write, sync to container.
			(ctx as any)._proxyOriginalPath = path;
		}
	});

	// After tool execution: sync modified files back to container
	pi.on("tool_result", async (event: any, ctx: any) => {
		if (!app.dockerFileProxy || event.isError) return;

		const tool = event.toolName;
		if (tool !== "write" && tool !== "edit") return;

		const originalPath = ctx?._proxyOriginalPath;
		if (!originalPath) return;

		app.dockerFileProxy.syncBack(originalPath);
	});
}
