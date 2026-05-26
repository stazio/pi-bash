import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { app, sessionPermissions } from "../state";
import { loadSandboxConfig, getEffectiveConfig, reinitializeSandbox } from "../sandbox-config";
import { SandboxRuntimeBackend, DockerSandboxBackend } from "../sandbox-backend";
import { DockerFileProxy } from "../handlers/docker-file-proxy";
import { resetGcState } from "../docker-gc-client";

type CmdCtx = Parameters<Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>[1];

export function registerSandboxCommands(pi: ExtensionAPI) {
	pi.registerCommand("sandbox-enable", {
		description: "Enable the sandbox (requires .pi/sandbox.json or ~/.pi/agent/sandbox.json)",
		async handler(_args, ctx: CmdCtx) {
			if (app.sandboxBackend) {
				ctx.ui.notify("Sandbox is already enabled", "info");
				return;
			}
			const config = loadSandboxConfig(ctx.cwd);
			if (!config) {
				ctx.ui.notify("No sandbox config found (create .pi/sandbox.json or ~/.pi/agent/sandbox.json)", "warning");
				return;
			}
			const backendKind = pi.getFlag("sandbox-backend") as string;
			const backend = backendKind === "docker"
				? new DockerSandboxBackend()
				: new SandboxRuntimeBackend();

			const deps = backend.checkDependencies();
			if (deps.errors.length > 0) {
				ctx.ui.notify(`Sandbox dependencies missing: ${deps.errors.join(", ")}`, "error");
				return;
			}

			try {
				app.currentSandboxConfig = config;
				app.sandboxBackend = backend;
				app.sandboxFailed = false;
				await backend.setConfig(getEffectiveConfig(config));

				// Create file proxy for docker backend
				if (backend.kind === "docker") {
					app.dockerFileProxy = new DockerFileProxy();
				} else {
					app.dockerFileProxy = null;
				}

				const netCount = app.currentSandboxConfig.network.allowedDomains.length;
				const writeCount = getEffectiveConfig(app.currentSandboxConfig).filesystem.allowWrite.length;
				ctx.ui.setStatus("sandbox", ctx.ui.theme.fg("accent", `🔒 Sandbox: ${netCount} domains, ${writeCount} write paths`));
				ctx.ui.notify("Sandbox enabled", "success");
			} catch (err) {
				app.sandboxFailed = true;
				app.sandboxBackend = null;
				app.dockerFileProxy = null;
				ctx.ui.notify(`Sandbox init failed: ${err instanceof Error ? err.message : err}`, "error");
			}
		},
	});

	pi.registerCommand("sandbox-disable", {
		description: "Disable the sandbox (bash commands will run without restrictions)",
		async handler(_args, ctx: CmdCtx) {
			if (!app.sandboxBackend) {
				ctx.ui.notify("Sandbox is already disabled", "info");
				return;
			}
			try { await app.sandboxBackend.reset(); } catch {}
			if (app.dockerFileProxy) {
				app.dockerFileProxy.dispose();
				app.dockerFileProxy = null;
			}
			app.sandboxBackend = null;
			app.currentSandboxConfig = null;
			app.sandboxFailed = false;
			resetGcState();
			ctx.ui.setStatus("sandbox", "");
			ctx.ui.notify("Sandbox disabled", "warning");
		},
	});

	pi.registerCommand("sandbox-status", {
		description: "Show current sandbox state and session permissions",
		async handler(_args, ctx: CmdCtx) {
			const lines: string[] = [];
			if (!app.sandboxBackend) {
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
