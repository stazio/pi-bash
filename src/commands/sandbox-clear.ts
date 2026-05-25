import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { app, sessionPermissions } from "../state";
import { reinitializeSandbox } from "../sandbox-config";

type CmdCtx = Parameters<Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>[1];

export function registerSandboxClearCommand(pi: ExtensionAPI) {
	pi.registerCommand("sandbox-clear", {
		description: "Clear all session-level sandbox permissions (persisted rules in sandbox.json are unaffected)",
		async handler(_args, ctx: CmdCtx) {
			const hadRead = sessionPermissions.allowRead.size;
			const hadWrite = sessionPermissions.allowWrite.size;
			sessionPermissions.allowRead.clear();
			sessionPermissions.allowWrite.clear();
			if (app.sandboxBackend && app.currentSandboxConfig) {
				if (!await reinitializeSandbox(ctx)) {
					ctx.ui.notify(`Sandbox reinit failed after clearing permissions`, "error");
					return;
				}
			}
			ctx.ui.notify(`Cleared ${hadRead} read + ${hadWrite} write session permissions`, "success");
		},
	});
}
