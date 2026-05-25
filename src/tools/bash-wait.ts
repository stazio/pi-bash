import { Type } from "typebox";
import { Text } from "@earendil-works/pi-tui";
import { readFile } from "node:fs/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { tasks, MAX_WAIT_MS, isProcessAlive } from "../state";
import { findTaskOrError, truncateOutput } from "../utils";

export function registerBashWaitTool(pi: ExtensionAPI) {
	pi.registerTool({
		name: "bash_wait",
		label: "Bash Wait",
		description:
			"Wait for a background task to complete and return its full output. Blocks for up to 15 seconds. If the task is still running after 15s, returns output so far with a note.",
		parameters: Type.Object({
			task_id: Type.String({ description: "Task ID to wait for" }),
		}),

		async execute(_toolCallId, params, signal) {
			const { task_id } = params;
			const result = findTaskOrError(task_id);
			if (result.error) return result.error;
			const task = result.task;

			// Mark as waited-on immediately to suppress the deferred "Background task finished" notification.
			// The notification handler's once("exit") fires synchronously on process exit (before our
			// await resolves as a microtask), so we must set this flag before any exit can occur.
			task.notified = true;
			if (task.notifyTimer) clearTimeout(task.notifyTimer);

			// Wait up to 15 seconds (skip if already done)
			let exitedBeforeTimeout = false;
			let timedOut = false;
			if (task.exitCode === null) {
				const deadline = Date.now() + MAX_WAIT_MS;

				if (task.process) {
					// Event-driven: instant exit detection
					const onExit = new Promise<void>((r) => {
						task.process!.once("exit", () => {
							exitedBeforeTimeout = true;
							r();
						});
					});
					await Promise.race([
						onExit,
						new Promise(r => {
							timedOut = true;
							setTimeout(r, deadline - Date.now());
						}),
					]);
				} else {
					// Post-reload fallback: poll PID (no process to listen on)
					const checkInterval = 500;
					while (Date.now() < deadline && !signal?.aborted) {
						if (!isProcessAlive(task.pid)) {
							await new Promise(r => setTimeout(r, 200));
							break;
						}
						if (task.exitCode !== null) {
							exitedBeforeTimeout = true;
							break;
						}
						await new Promise(r => setTimeout(r, checkInterval));
					}
					if (!exitedBeforeTimeout && Date.now() >= deadline) {
						timedOut = true;
					}
				}
			}

			if (task.exitCode !== null && !timedOut) {
				// Suppress deferred notification
				task.notified = true;
				if (task.notifyTimer) clearTimeout(task.notifyTimer);
				const fullOutput = await readFile(task.outputFile, "utf-8");
				const output = truncateOutput(fullOutput);
				return {
					content: [
						{
							type: "text",
							text: `[${task_id}] Completed (exit ${task.exitCode})\nOutput file: ${task.outputFile}\n${output}`,
						},
					],
					details: { task_id, exitCode: task.exitCode, outputFile: task.outputFile },
				};
			}

			// Final liveness check: process may have died but exit handler hasn't fired
			// Skip after timeout — process is considered still running.
			if (!timedOut && !isProcessAlive(task.pid)) {
				task.exitCode = task.exitCode ?? -1;
				task.signal = task.signal ?? "gone";

				const fullOutput = await readFile(task.outputFile, "utf-8");
				const output = truncateOutput(fullOutput);
				return {
					content: [
						{
							type: "text",
							text: `[${task_id}] Completed (exit ${task.exitCode})\nOutput file: ${task.outputFile}\n${output}`,
						},
					],
					details: { task_id, exitCode: task.exitCode, outputFile: task.outputFile },
				};
			}

			// Still running after 15s — return what we have
			const currentOutput = await readFile(task.outputFile, "utf-8");
			const output = truncateOutput(currentOutput);

			return {
				content: [
					{
						type: "text",
						text: `[${task_id}] Still running (PID ${task.pid})\nOutput file: ${task.outputFile}\n\nOutput so far:\n${output}\n\nCall bash_wait again later or use bash_logs to check progress.`,
					},
				],
				details: { task_id, stillRunning: true, outputFile: task.outputFile },
			};
		},

		renderCall(args, theme) {
			const task = tasks.get(args.task_id);
			const cmd = task ? ` — ${task.command}` : "";
			return new Text(theme.fg("toolTitle", theme.bold("wait ")) + theme.fg("accent", args.task_id) + theme.fg("dim", cmd), 0, 0);
		},
	});
}
