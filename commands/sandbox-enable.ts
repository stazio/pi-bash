import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { SandboxManager } from "@anthropic-ai/sandbox-runtime";
import { app } from "../state";
import { loadSandboxConfig, getEffectiveConfig } from "../sandbox-config";

type CmdCtx = Parameters<Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>[1];

export function registerSandboxEnableCommand(pi: ExtensionAPI) {
	pi.registerCommand("sandbox-enable", {
		description: "Enable the sandbox (requires .pi/sandbox.json or ~/.pi/agent/sandbox.json)",
		async handler(_args, ctx: CmdCtx) {
			if (app.sandboxEnabled) {
				ctx.ui.notify("Sandbox is already enabled", "info");
				return;
			}
			const config = loadSandboxConfig(ctx.cwd);
			if (!config) {
				ctx.ui.notify("No sandbox config found (create .pi/sandbox.json or ~/.pi/agent/sandbox.json)", "warning");
				return;
			}
			try {
				app.currentSandboxConfig = config;
				SandboxManager.updateConfig(getEffectiveConfig(app.currentSandboxConfig));
				app.sandboxEnabled = true;
				const netCount = app.currentSandboxConfig.network.allowedDomains.length;
				const writeCount = getEffectiveConfig(app.currentSandboxConfig).filesystem.allowWrite.length;
				ctx.ui.setStatus("sandbox", ctx.ui.theme.fg("accent", `🔒 Sandbox: ${netCount} domains, ${writeCount} write paths`));
				ctx.ui.notify("Sandbox enabled", "success");
			} catch (err) {
				ctx.ui.notify(`Sandbox init failed: ${err instanceof Error ? err.message : err}`, "error");
			}
		},
	});
}
