import { homedir } from "node:os";
import { join } from "node:path";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import { SandboxManager } from "@anthropic-ai/sandbox-runtime";
import { app, sessionPermissions } from "./state";
import { resolvePathForSandbox } from "./utils";

const DEFAULT_SANDBOX_CONFIG: SandboxRuntimeConfig = {
	network: {
		allowedDomains: [
			"npmjs.org", "*.npmjs.org", "registry.npmjs.org", "registry.yarnpkg.com",
			"pypi.org", "*.pypi.org",
			"github.com", "*.github.com", "api.github.com", "raw.githubusercontent.com",
		],
		deniedDomains: [],
	},
	filesystem: {
		denyRead: ["~/.ssh", "~/.aws", "~/.gnupg"],
		allowWrite: [".", "/tmp"],
		denyWrite: [".env", ".env.*", "*.pem", "*.key"],
	},
};

export function loadSandboxConfig(cwd: string): SandboxRuntimeConfig | null {
	// Check project-local config first, then global
	const paths = [
		join(cwd, ".pi", "sandbox.json"),
		join(homedir(), ".pi", "agent", "sandbox.json"),
	];
	for (const configPath of paths) {
		if (!existsSync(configPath)) continue;
		try {
			const data = JSON.parse(readFileSync(configPath, "utf-8"));
			// Merge with defaults
			return {
				network: { ...DEFAULT_SANDBOX_CONFIG.network, ...data.network },
				filesystem: { ...DEFAULT_SANDBOX_CONFIG.filesystem, ...data.filesystem },
				...(data.ignoreViolations && { ignoreViolations: data.ignoreViolations }),
				...(data.enableWeakerNestedSandbox !== undefined && { enableWeakerNestedSandbox: data.enableWeakerNestedSandbox }),
			};
		} catch {
			continue;
		}
	}
	return null;
}

export function getEffectiveConfig(base: SandboxRuntimeConfig): SandboxRuntimeConfig {
	// Merge session-level permissions into the base config
	return {
		...base,
		filesystem: {
			...base.filesystem,
			allowRead: [...(base.filesystem.allowRead ?? []), ...sessionPermissions.allowRead],
			allowWrite: [...(base.filesystem.allowWrite ?? []), ...sessionPermissions.allowWrite],
		},
	};
}

export function getConfigPath(cwd: string): string {
	const local = join(cwd, ".pi", "sandbox.json");
	if (existsSync(local)) return local;
	return join(homedir(), ".pi", "agent", "sandbox.json");
}

export function updateSandboxConfig(configPath: string, operation: "read" | "write", path: string) {
	const data = JSON.parse(readFileSync(configPath, "utf-8"));
	const key = operation === "read" ? "allowRead" : "allowWrite";
	if (!data.filesystem) data.filesystem = {};
	if (!data.filesystem[key]) data.filesystem[key] = [];
	if (!data.filesystem[key].includes(path)) {
		data.filesystem[key].push(path);
	}
	writeFileSync(configPath, JSON.stringify(data, null, 2) + "\n");
}

type ReinitCtx = Parameters<Parameters<import("@earendil-works/pi-coding-agent").ExtensionAPI["on"]>[1]>[0];

export async function reinitializeSandbox(ctx: ReinitCtx): Promise<boolean> {
	const config = app.currentSandboxConfig;
	if (!config) return false;
	try {
		SandboxManager.updateConfig(getEffectiveConfig(config));
		const netCount = config.network.allowedDomains.length;
		const writeCount = getEffectiveConfig(config).filesystem.allowWrite.length;
		ctx.ui.setStatus(
			"sandbox",
			ctx.ui.theme.fg("accent", `🔒 Sandbox: ${netCount} domains, ${writeCount} write paths`),
		);
		return true;
	} catch (err) {
		ctx.ui.notify(`Sandbox reinit failed: ${err instanceof Error ? err.message : err}`, "error");
		return false;
	}
}
