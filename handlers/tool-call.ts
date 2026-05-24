import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { app } from "../state";
import { resolvePathForSandbox, isPathUnder } from "../utils";
import { getEffectiveConfig } from "../sandbox-config";

type ToolCallEvent = Parameters<Parameters<ExtensionAPI["on"]>[1]>[0];
type ToolCallCtx = Parameters<Parameters<ExtensionAPI["on"]>[1]>[1];

export function registerToolCallInterceptor(pi: ExtensionAPI) {
	pi.on("tool_call", async (event: ToolCallEvent, ctx: ToolCallCtx) => {
		if (!app.sandboxEnabled || !app.currentSandboxConfig) return;
		if (!event.input) return;

		const tool = event.toolName;
		if (tool !== "read" && tool !== "write" && tool !== "edit") return;

		// Extract path(s) from input
		let paths: string[] = [];
		if (tool === "read" || tool === "write") {
			const p = (event.input as any).path as string;
			if (p) paths.push(resolvePathForSandbox(p));
		} else if (tool === "edit") {
			const p = (event.input as any).path as string;
			if (p) paths.push(resolvePathForSandbox(p));
		}
		if (paths.length === 0) return;

		const eff = getEffectiveConfig(app.currentSandboxConfig);
		const denyRead = (eff.filesystem.denyRead ?? []).map(p => resolvePathForSandbox(p));
		const allowRead = (eff.filesystem.allowRead ?? []).map(p => resolvePathForSandbox(p));
		const allowWrite = (eff.filesystem.allowWrite ?? []).map(p => resolvePathForSandbox(p));

		for (const targetPath of paths) {
			// Read: block if path is under a denyRead directory (unless under an allowRead exception)
			if (tool === "read") {
				for (const denied of denyRead) {
					if (isPathUnder(targetPath, denied)) {
						const excepted = allowRead.some(ar => isPathUnder(targetPath, ar));
						if (!excepted) {
							return { block: true, reason: `Blocked by sandbox: ${targetPath} is in denied read path ${denied}. Use sandbox_ask to request permission.` };
						}
					}
				}
			}

			// Write/edit: block if path is NOT under an allowed write directory
			if (tool === "write" || tool === "edit") {
				if (!allowWrite.some(aw => isPathUnder(targetPath, aw))) {
					return { block: true, reason: `Blocked by sandbox: ${targetPath} is not in allowed write paths. Use sandbox_ask to request permission.` };
				}
			}
		}
	});
}
