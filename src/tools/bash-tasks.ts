import { Type } from "typebox";
import { Text } from "@earendil-works/pi-tui";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { tasks, lastLogPosition, dismissedIds } from "../state";
import { isProcessAlive, formatTaskLine, persistTasks } from "../utils";

export function registerBashTasksTool(pi: ExtensionAPI) {
	pi.registerTool({
		name: "bash_tasks",
		label: "Bash Tasks",
		description: "List all background tasks and their status (running, completed, killed).",
		parameters: Type.Object({}),

		async execute() {
			// Collect and remove completed tasks (including dead PIDs)
			const completed: import("../state").BackgroundTask[] = [];
			for (const [id, task] of tasks) {
				if (task.exitCode !== null || !isProcessAlive(task.pid)) {
					// PID gone but exit handler hasn't fired yet — mark it
					if (task.exitCode === null) {
						task.exitCode = -1;
						if (!task.signal) task.signal = "gone";
					}
					// Clear pending notification timer to prevent leak
					if (task.notifyTimer) clearTimeout(task.notifyTimer);
					completed.push(task);
					dismissedIds.add(id);
					tasks.delete(id);
					lastLogPosition.delete(id);
				}
			}
			persistTasks(pi);

			if (tasks.size === 0 && completed.length === 0) {
				return {
					content: [{ type: "text", text: "No background tasks." }],
					details: {},
				};
			}

			const lines: string[] = ["Background tasks:"];
			for (const task of completed) lines.push(formatTaskLine(task));
			for (const task of tasks.values()) lines.push(formatTaskLine(task));

			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { count: tasks.size },
			};
		},

		renderCall(_args, theme) {
			return new Text(theme.fg("toolTitle", theme.bold("tasks")), 0, 0);
		},
	});
}
