import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { app } from "../state";

type CmdCtx = Parameters<Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>[1];

export function registerSandboxDisableCommand(pi: ExtensionAPI) {
	pi.registerCommand("sandbox-disable", {
		description: "Disable the sandbox (bash commands will run without restrictions)",
		async handler(_args, ctx: CmdCtx) {
			if (!app.sandboxBackend) {
				ctx.ui.notify("Sandbox is already disabled", "info");
				return;
			}
			try { await app.sandboxBackend.reset(); } catch {}
			app.sandboxBackend = null;
			ctx.ui.setStatus("sandbox", "");
			ctx.ui.notify("Sandbox disabled", "warning");
		},
	});
}
