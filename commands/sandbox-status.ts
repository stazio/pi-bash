import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { app, sessionPermissions } from "../state";
import { getEffectiveConfig } from "../sandbox-config";

type CmdCtx = Parameters<Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>[1];

export function registerSandboxStatusCommand(pi: ExtensionAPI) {
	pi.registerCommand("sandbox-status", {
		description: "Show current sandbox state and session permissions",
		async handler(_args, ctx: CmdCtx) {
			const lines: string[] = [];
			if (!app.sandboxEnabled) {
				lines.push("Sandbox: disabled");
			} else {
				const eff = getEffectiveConfig(app.currentSandboxConfig!);
				lines.push("Sandbox: enabled");
				lines.push(`  Domains: ${eff.network.allowedDomains.length} allowed`);
				lines.push(`  Write: ${eff.filesystem.allowWrite.length} paths`);
				lines.push(`  Read deny: ${eff.filesystem.denyRead?.length ?? 0} paths`);
			}
			lines.push("");
			lines.push("Session permissions:");
			if (sessionPermissions.allowRead.size === 0 && sessionPermissions.allowWrite.size === 0) {
				lines.push("  (none)");
			} else {
				if (sessionPermissions.allowRead.size > 0) {
					lines.push(`  Read (${sessionPermissions.allowRead.size}):`);
					for (const p of sessionPermissions.allowRead) lines.push(`    ${p}`);
				}
				if (sessionPermissions.allowWrite.size > 0) {
					lines.push(`  Write (${sessionPermissions.allowWrite.size}):`);
					for (const p of sessionPermissions.allowWrite) lines.push(`    ${p}`);
				}
			}
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}
