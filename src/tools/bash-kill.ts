import { Type } from "typebox";
import { Text } from "@earendil-works/pi-tui";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isProcessAlive, tasks } from "../state";
import { findTaskOrError, persistTasks } from "../utils";

export function registerBashKillTool(pi: ExtensionAPI) {
	pi.registerTool({
		name: "bash_kill",
		label: "Bash Kill",
		description: "Kill a background task by its task_id.",
		parameters: Type.Object({
			task_id: Type.String({ description: "Task ID to kill" }),
			signal: Type.Optional(
				Type.Union([
					Type.String({ description: "Signal name (e.g. SIGTERM, SIGHUP, SIGINT)" }),
					Type.Number({ description: "Signal number (e.g. 15, 1, 2)" }),
				]),
			),
		}),

		async execute(_toolCallId, params) {
			const { task_id, signal } = params;
			const sig = signal ?? "SIGKILL";
			const result = findTaskOrError(task_id);
			if (result.error) return result.error;
			const task = result.task;

			if (task.exitCode !== null) {
				return {
					content: [{ type: "text", text: `Task ${task_id} already finished (exit ${task.exitCode}).` }],
					details: {},
				};
			}

			if (!isProcessAlive(task.pid)) {
				task.exitCode = -1;
				task.signal = typeof sig === "number" ? sig.toString() : sig;
				tasks.delete(task_id);
				persistTasks(pi);
				return {
					content: [{ type: "text", text: `Task ${task_id} process (PID ${task.pid}) no longer exists.` }],
					details: {},
				};
			}

			try {
				process.kill(-task.pid, sig);
			} catch {
				try {
					process.kill(task.pid, sig);
				} catch {
					// already dead
				}
			}

			const sigLabel = typeof sig === "number" ? sig.toString() : sig;
			task.exitCode = -1;
			task.signal = sigLabel;
			task.process = null;
			task.stream?.end(); // flush output file
			task.stream = null;
			task.notified = true; // suppress deferred notification
			if (task.notifyTimer) clearTimeout(task.notifyTimer);
			tasks.delete(task_id);
			persistTasks(pi);

			return {
				content: [{ type: "text", text: `Task ${task_id} (PID ${task.pid}) sent ${sigLabel}.` }],
				details: { task_id, signal: sigLabel },
			};
		},

		renderCall(args, theme) {
			const sig = args.signal !== undefined ? (typeof args.signal === "number" ? args.signal.toString() : args.signal) : "";
			const sigText = sig ? theme.fg("dim", ` (${sig})`) : "";
			return new Text(theme.fg("toolTitle", theme.bold("kill ")) + theme.fg("accent", args.task_id) + sigText, 0, 0);
		},
	});
}
