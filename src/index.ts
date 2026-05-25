/**
 * Bash Extension — bash with background task support.
 *
 * Tools:
 *   bash         — run a command (foreground or background)
 *   bash_tasks   — list all background tasks
 *   bash_logs    — get output from a background task
 *   bash_kill    — kill a background task
 *   bash_wait    — wait for a task to complete (max 15s)
 *   sandbox_ask  — request sandbox permission for a path
 *
 * Background tasks:
 *   - Persisted via session entries (survive /reload)
 *   - Re-attached to live PIDs on reload
 *   - Killed on session quit
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Tools
import { registerBashTool } from "./tools/bash";
import { registerBashTasksTool } from "./tools/bash-tasks";
import { registerBashLogsTool } from "./tools/bash-logs";
import { registerBashKillTool } from "./tools/bash-kill";
import { registerBashWaitTool } from "./tools/bash-wait";
import { registerSandboxAskTool } from "./tools/sandbox-ask";

// Event handlers
import { registerSessionStart } from "./handlers/session-start";
import { registerSessionShutdown } from "./handlers/session-shutdown";
import { registerToolCallInterceptor } from "./handlers/tool-call";

// Commands
import { registerSandboxStatusCommand } from "./commands/sandbox-status";
import { registerSandboxEnableCommand } from "./commands/sandbox-enable";
import { registerSandboxDisableCommand } from "./commands/sandbox-disable";
import { registerSandboxClearCommand } from "./commands/sandbox-clear";

export default function (pi: ExtensionAPI) {
	pi.registerFlag("no-sandbox", {
		description: "Disable OS-level sandboxing for bash commands",
		type: "boolean",
		default: false,
	});

	pi.registerFlag("sandbox-backend", {
		description: "Sandbox backend to use: runtime (bwrap/seatbelt) or docker",
		type: "string",
		default: "runtime",
	});

	// Event handlers
	registerSessionStart(pi);
	registerSessionShutdown(pi);
	registerToolCallInterceptor(pi);

	// Tools
	registerBashTool(pi);
	registerBashTasksTool(pi);
	registerBashLogsTool(pi);
	registerBashKillTool(pi);
	registerBashWaitTool(pi);
	registerSandboxAskTool(pi);

	// Commands
	registerSandboxStatusCommand(pi);
	registerSandboxEnableCommand(pi);
	registerSandboxDisableCommand(pi);
	registerSandboxClearCommand(pi);
}

// Re-exported for testing — matches original index.ts exports exactly
export {
	nextId,
	isProcessAlive,
} from "./state";

export {
	findTaskOrError,
	loadSandboxConfig,
	getConfigPath,
	updateSandboxConfig,
	resolvePathForSandbox,
	truncateOutput,
	formatTaskLine,
	createTaskFromSaved,
	getEffectiveConfig,
	isPathUnder,
	MAX_LINES,
	MAX_BYTES,
} from "./utils";
