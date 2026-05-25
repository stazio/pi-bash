import { Type } from "typebox";
import { Text } from "@earendil-works/pi-tui";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { app, sessionPermissions } from "../state";
import { resolvePathForSandbox } from "../utils";
import { getEffectiveConfig, getConfigPath, updateSandboxConfig, loadSandboxConfig, reinitializeSandbox } from "../sandbox-config";

export function registerSandboxAskTool(pi: ExtensionAPI) {
	pi.registerTool({
		name: "sandbox_ask",
		label: "Sandbox Permission",
		description: "Request permission to read or write a file or directory that is blocked by the sandbox. Use 'directory' scope for the parent directory — this is almost always what you need since the sandbox blocks entire mount points. Use 'file' only if you need to mask a single sensitive file.",
		parameters: Type.Object({
			path: Type.String({ description: "File or directory path to request access to" }),
			operation: Type.Enum({ read: "read", write: "write" }, { description: "Whether you need to read or write this path" }),
			scope: Type.Enum({ file: "file", directory: "directory" }, { description: "Request access to just this file, or the entire directory containing it" }),
		}),

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const { path, operation, scope } = params;
			const resolved = resolvePathForSandbox(path);
			// For file scope, the parent directory needs to be writable/readable
			// For directory scope, the directory itself
			const targetPath = scope === "file" ? dirname(resolved) : resolved;

			const opLabel = operation === "read" ? "Read" : "Write";
			const scopeLabel = scope === "file" ? "file" : "directory";
			const msg = `Allow ${opLabel.toLowerCase()} access to ${scopeLabel}:\n${targetPath}`;

			const choice = await ctx.ui.select(msg, [
				"Deny",
				"Allow (this session)",
				"Allow (project .pi/sandbox.json)",
				"Allow (global ~/.pi/agent/sandbox.json)",
			]);

			if (choice === "Deny" || choice === null) {
				return {
					content: [{ type: "text", text: `Permission denied for ${operation} access to ${targetPath}.` }],
				};
			}

			const configPath = getConfigPath(ctx.cwd);
			const globalPath = join(homedir(), ".pi", "agent", "sandbox.json");
			const persistPath = choice === "Allow (global ~/.pi/agent/sandbox.json)" ? globalPath : configPath;

			if (choice === "Allow (this session)") {
				if (operation === "read") {
					sessionPermissions.allowRead.add(targetPath);
				} else {
					sessionPermissions.allowWrite.add(targetPath);
				}
				if (!await reinitializeSandbox(ctx)) {
					// Rollback: remove the permission we just added
					if (operation === "read") {
						sessionPermissions.allowRead.delete(targetPath);
					} else {
						sessionPermissions.allowWrite.delete(targetPath);
					}
					return {
						content: [{ type: "text", text: `Error: sandbox reinit failed. Permission not granted.` }],
						details: { error: true },
					};
				}
			} else {
				// Persist to config file
				updateSandboxConfig(persistPath, operation, targetPath);
				// Reload config from disk
				const updatedConfig = loadSandboxConfig(ctx.cwd);
				if (updatedConfig && app.sandboxBackend) {
					app.currentSandboxConfig = updatedConfig;
					try {
						await app.sandboxBackend.setConfig(getEffectiveConfig(app.currentSandboxConfig));
					} catch (err) {
						return {
							content: [{ type: "text", text: `Error: sandbox reinit failed: ${err instanceof Error ? err.message : err}` }],
							details: { error: true },
						};
					}
				}
			}

			const persistLabel = choice === "Allow (this session)" ? "(session only)" : ` (saved to ${persistPath})`;
			return {
				content: [{ type: "text", text: `Permission granted: ${operation} access to ${targetPath}${persistLabel}. You can now proceed.` }],
			};
		},

		renderCall(args, theme) {
			return new Text(theme.fg("toolTitle", theme.bold("ask ")) + theme.fg("accent", `${args.operation} ${args.scope}: ${args.path}`), 0, 0);
		},
	});
}
