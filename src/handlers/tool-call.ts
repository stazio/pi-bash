import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { app } from "../state";
import { log, resolvePathForSandbox, isPathUnder } from "../utils";
import { getEffectiveConfig } from "../sandbox-config";

/**
 * Per-tool-call metadata bridging tool_call → tool_result.
 *
 * ExtensionContext is recreated for each event by ExtensionRunner.createContext(),
 * so storing data on `ctx` in tool_call is lost by tool_result.
 * We use a Map keyed by toolCallId instead, cleaned up in tool_result.
 */
const pendingProxies = new Map<string, { originalPath: string; tempPath: string | null }>();

type ToolCallEvent = Parameters<Parameters<ExtensionAPI["on"]>[1]>[0];
type ToolCallCtx = Parameters<Parameters<ExtensionAPI["on"]>[1]>[1];

export function registerToolCallInterceptor(pi: ExtensionAPI) {
	// Before tool execution: enforce path policy + proxy files for docker
	pi.on("tool_call", async (event: ToolCallEvent, _ctx: ToolCallCtx) => {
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
		if (app.sandboxBackend && app.currentSandboxConfig) {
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
				log("proxy not initialized, blocking");
				return { block: true, reason: "Docker file proxy not ready. Retry in a moment." };
			}
			return;
		}

		const toolCallId = event.toolCallId;

		if (tool === "read") {
			const result = proxy.copyToTemp(path);
			if (result.kind === "temp") {
				log(`read: redirecting ${path} → ${result.path}`);
				input.path = result.path;
				pendingProxies.set(toolCallId, { originalPath: path, tempPath: null });
			} else {
				return { block: true, reason: result.message };
			}
		}

		if (tool === "edit") {
			const result = proxy.copyToTemp(path);
			if (result.kind === "temp") {
				input.path = result.path;
				pendingProxies.set(toolCallId, { originalPath: path, tempPath: null });
			} else {
				return { block: true, reason: result.message };
			}
		}

		if (tool === "write") {
			// Write to a temp file, then sync to container after.
			// This ensures the write never touches the host at the target path.
			const tempPath = join(require("node:os").tmpdir(), `pi-docker-write-${Date.now()}`);
			log(`write: redirecting ${path} → ${tempPath}`);
			input.path = tempPath;
			pendingProxies.set(toolCallId, { originalPath: path, tempPath });
		}
	});

	// After tool execution: sync modified files back + restore path transparency
	pi.on("tool_result", async (event: any, _ctx: any) => {
		const tool = event.toolName;
		if (tool !== "read" && tool !== "write" && tool !== "edit") return;

		const toolCallId = event.toolCallId;
		const proxyInfo = pendingProxies.get(toolCallId);
		pendingProxies.delete(toolCallId); // always clean up

		if (!proxyInfo) return;

		const { originalPath, tempPath } = proxyInfo;

		// Clean up explicit temp file (writes only) even on error
		if (tempPath) {
			try { require("node:fs").unlinkSync(tempPath); } catch {}
		}

		// For sync-back (writes and edits only, skip on error)
		if (tool !== "read" && !event.isError && app.dockerFileProxy) {
			app.dockerFileProxy.syncBack(originalPath, tempPath || null);
		}

		// Restore path transparency: replace proxy temp path with original in result text.
		// This ensures the agent never sees /tmp/pi-docker-* paths in tool results.
		// Safe because proxy paths follow a predictable pattern that won't appear in normal file content.
		const proxyTemp = tempPath ?? event.input?.path;
		if (proxyTemp && proxyTemp !== originalPath) {
			return {
				content: event.content.map((part: any) => {
					if (part.type === "text" && part.text.includes(proxyTemp)) {
						return { ...part, text: part.text.replace(proxyTemp, originalPath) };
					}
					return part;
				}),
			};
		}
	});
}
