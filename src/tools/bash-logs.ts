import { Type } from "typebox";
import { Text } from "@earendil-works/pi-tui";
import { readFile } from "node:fs/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { lastLogPosition, isProcessAlive } from "../state";
import { findTaskOrError } from "../utils";

export function registerBashLogsTool(pi: ExtensionAPI) {
	pi.registerTool({
		name: "bash_logs",
		label: "Bash Logs",
		description:
			"Get new output from a background task since the last call. For reading specific line ranges, use the read tool on the output file.",
		parameters: Type.Object({
			task_id: Type.String({ description: "Task ID (from bash or bash_tasks)" }),
		}),

		async execute(_toolCallId, params) {
			const { task_id } = params;
			const result = findTaskOrError(task_id);
			if (result.error) return result.error;
			const task = result.task;

			const fullOutput = await readFile(task.outputFile, "utf-8");
			const pos = lastLogPosition.get(task_id) ?? 0;
			let output = fullOutput.slice(pos);
			lastLogPosition.set(task_id, fullOutput.length);

			if (!output) {
				output = "(no new output)";
			}

			const signalSuffix = task.signal ? ", signal " + task.signal : "";
			const status = task.exitCode !== null
				? `done (exit ${task.exitCode}${signalSuffix})`
				: isProcessAlive(task.pid)
					? "running"
					: `done (exit -1${task.signal ? signalSuffix : ", signal gone"})`;

			return {
				content: [
					{
						type: "text",
						text: `[${task_id}] (${status})\nOutput file: ${task.outputFile}\n${output}`,
					},
				],
				details: { task_id, status, hasMore: task.exitCode === null },
			};
		},

		renderCall(args, theme) {
			return new Text(theme.fg("toolTitle", theme.bold("logs ")) + theme.fg("accent", args.task_id), 0, 0);
		},
	});
}
