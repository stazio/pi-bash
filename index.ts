/**
 * Bash2 Extension — bash with background task support.
 *
 * Tools:
 *   bash2         — run a command (foreground or background)
 *   bash2_tasks   — list all background tasks
 *   bash2_logs    — get output from a background task
 *   bash2_kill    — kill a background task
 *   bash2_wait    — wait for a task to complete (max 15s)
 *
 * Background tasks:
 *   - Persisted via session entries (survive /reload)
 *   - Re-attached to live PIDs on reload
 *   - Killed on session quit
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Text } from "@earendil-works/pi-tui";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MAX_LINES = 2000;
const MAX_BYTES = 50 * 1024; // 50KB
const MAX_WAIT_MS = 15_000;

interface BackgroundTask {
	id: string;
	command: string;
	pid: number;
	startedAt: number;
	exitCode: number | null;
	signal: string | null;
	stdout: string;
	stderr: string;
	process: ChildProcess | null; // not serialized, set on re-attach
}

// Per-task cursor: last number of bytes returned to the caller
const lastLogPosition = new Map<string, number>();

let tasks = new Map<string, BackgroundTask>();
let taskIdCounter = 0;

function nextId(): string {
	taskIdCounter++;
	return `task-${taskIdCounter}`;
}

function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0); // signal 0 = check existence
		return true;
	} catch {
		return false;
	}
}

/** Truncate output to match built-in bash behavior */
function truncateOutput(text: string): { output: string; tmpFile?: string } {
	const lines = text.split("\n");
	let output = text;

	if (Buffer.byteLength(text, "utf-8") > MAX_BYTES) {
		const lastLines = lines.slice(-MAX_LINES).join("\n");
		let truncated = lastLines;
		while (Buffer.byteLength(truncated, "utf-8") > MAX_BYTES && truncated.length > 0) {
			truncated = truncated.slice(0, -100);
		}
		output = truncated;
	} else if (lines.length > MAX_LINES) {
		output = lines.slice(-MAX_LINES).join("\n");
	}

	return { output };
}

/** Persist task PIDs so we can re-attach on reload */
function persistTasks(pi: ExtensionAPI) {
	const data = Array.from(tasks.values()).map((t) => ({
		id: t.id,
		command: t.command,
		pid: t.pid,
		startedAt: t.startedAt,
		exitCode: t.exitCode,
		signal: t.signal,
		stdout: t.stdout,
		stderr: t.stderr,
	}));
	pi.appendEntry("bash2-tasks", data);
}

/** Restore tasks from session entries, re-attach to live PIDs */
function restoreTasks(pi: ExtensionAPI, ctxCwd: string) {
	const entries = [];
	// Read from session if available (passed via closure)
	return entries;
}

export default function (pi: ExtensionAPI) {
	// Restore state on session start
	pi.on("session_start", async (_event, ctx) => {
		const branchEntries = ctx.sessionManager.getBranch();
		const savedData: Array<{
			id: string;
			command: string;
			pid: number;
			startedAt: number;
			exitCode: number | null;
			signal: string | null;
			stdout: string;
			stderr: string;
		}> = [];

		for (const entry of branchEntries) {
			if (entry.type === "custom" && entry.customType === "bash2-tasks" && entry.data) {
				const data = entry.data as typeof savedData;
				if (Array.isArray(data)) {
					savedData.push(...data);
				}
			}
		}

		tasks.clear();
		lastLogPosition.clear();

		for (const t of savedData) {
			// Only re-attach if process is still alive
			if (t.exitCode === null && isProcessAlive(t.pid)) {
				// Re-attach by spawning a new reference to the PID
				// We can't re-attach streams, so we continue capturing from now
				const proc = spawn("cat", [], {
					stdio: ["ignore", "pipe", "pipe"],
					pid: t.pid,
				});
				// Actually we can't re-attach to an existing process's streams.
				// Kill the dummy cat and track the real process by PID only.
				proc.kill();

				const task: BackgroundTask = {
					id: t.id,
					command: t.command,
					pid: t.pid,
					startedAt: t.startedAt,
					exitCode: t.exitCode,
					signal: t.signal,
					stdout: t.stdout,
					stderr: t.stderr,
					process: null,
				};
				tasks.set(t.id, task);
				lastLogPosition.set(t.id, t.stdout.length + t.stderr.length);
			} else if (t.exitCode !== null) {
				// Completed task — restore for reference
				const task: BackgroundTask = {
					id: t.id,
					command: t.command,
					pid: t.pid,
					startedAt: t.startedAt,
					exitCode: t.exitCode,
					signal: t.signal,
					stdout: t.stdout,
					stderr: t.stderr,
					process: null,
				};
				tasks.set(t.id, task);
				lastLogPosition.set(t.id, t.stdout.length + t.stderr.length);
			}
			// Dead running task (exitCode null but PID gone) — discard
		}

		// Update counter
		const ids = savedData.filter((t) => /^\d+$/.test(t.id.replace("task-", "")));
		if (ids.length > 0) {
			taskIdCounter = Math.max(...ids.map((t) => parseInt(t.id.replace("task-", ""), 10)));
		}
	});

	// Kill all running tasks on quit
	pi.on("session_shutdown", async (event, _ctx) => {
		if (event.reason === "quit") {
			for (const task of tasks.values()) {
				if (task.exitCode === null && isProcessAlive(task.pid)) {
					try {
						process.kill(-task.pid, "SIGTERM"); // kill process group
					} catch {
						try {
							process.kill(task.pid, "SIGTERM");
						} catch {
							// already dead
						}
					}
				}
			}
		}
	});

	// ---- bash2 ----
	pi.registerTool({
		name: "bash2",
		label: "Bash2",
		description:
			"Execute a bash command. Omit timeout for foreground (blocking) execution. Provide timeout to run in the background — returns task_id immediately. Manage background tasks with bash2_tasks, bash2_logs, bash2_kill, bash2_wait.",
		parameters: Type.Object({
			command: Type.String({ description: "Bash command to execute" }),
			timeout: Type.Optional(
				Type.Number({ minimum: 1, maximum: 15, description: "When provided, runs the command in the background instead. Min 1s, max 15s. Returns task_id immediately. Manage with bash2_tasks, bash2_logs, bash2_kill, bash2_wait." }),
			),
		}),

		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const { command, timeout } = params;

			if (timeout !== undefined) {
				const clampedTimeout = Math.max(1, Math.min(15, timeout));
				// Spawn background task
				const id = nextId();
				const proc = spawn("bash", ["-c", command], {
					cwd: ctx.cwd,
					stdio: ["ignore", "pipe", "pipe"],
					detached: false,
					shell: false,
					signal,
				});

				const task: BackgroundTask = {
					id,
					command,
					pid: proc.pid ?? 0,
					startedAt: Date.now(),
					exitCode: null,
					signal: null,
					stdout: "",
					stderr: "",
					process: proc,
				};

				// Capture output
				proc.stdout?.on("data", (chunk: Buffer) => {
					task.stdout += chunk.toString();
				});
				proc.stderr?.on("data", (chunk: Buffer) => {
					task.stderr += chunk.toString();
				});
				proc.on("exit", (code, sig) => {
					task.exitCode = code;
					task.signal = sig ?? null;
					task.process = null;
					persistTasks(pi);

					// Notify agent
					pi.sendMessage(
						{
							customType: "bash2-notification",
							content: `Background task ${id} ("${command.slice(0, 80)}") finished with exit code ${code ?? "signal " + sig}.`,
							display: false,
						},
						{ deliverAs: "steer", triggerTurn: false },
					);
				});

				tasks.set(id, task);
				lastLogPosition.set(id, 0);
				persistTasks(pi);

				return {
					content: [
						{
							type: "text",
							text: `Background task started: ${id}\nCommand: ${command}\nPID: ${proc.pid}\n\nUse bash2_logs to check output, bash2_wait to wait for completion, bash2_kill to stop it.`,
						},
					],
					details: { task_id: id, pid: proc.pid },
				};
			}

			// Foreground execution
			const result = await pi.exec("bash", ["-c", command], {
				cwd: ctx.cwd,
				signal,
			});

			const stdout = result.stdout ?? "";
			const stderr = result.stderr ?? "";
			const fullOutput = stdout + stderr;
			const { output } = truncateOutput(fullOutput);

			return {
				content: [{ type: "text", text: output }],
				details: { exitCode: result.code },
			};
		},

		renderCall(args, theme) {
			let text = theme.fg("toolTitle", theme.bold("$ "));
			const cmd = args.command.length > 80 ? args.command.slice(0, 77) + "..." : args.command;
			text += theme.fg("accent", cmd);
			if (args.timeout !== undefined) {
				text += theme.fg("dim", ` (bg)`);
			}
			return new Text(text, 0, 0);
		},

		renderResult(result, { isPartial }, theme) {
			if (isPartial) return new Text(theme.fg("warning", "Running..."), 0, 0);

			const details = result.details as { exitCode?: number; task_id?: string; stillRunning?: boolean } | undefined;
			const content = result.content?.[0];
			const output = content?.type === "text" ? content.text : "";

			if (details?.task_id) {
				return new Text(theme.fg("success", `Background: ${details.task_id}`), 0, 0);
			}

			if (details?.stillRunning) {
				return new Text(theme.fg("warning", "Still running"), 0, 0);
			}

			const exitCode = details?.exitCode;
			const lineCount = output.split("\n").filter((l) => l.trim()).length;
			let text = exitCode === 0 ? theme.fg("success", "done") : theme.fg("error", `exit ${exitCode}`);
			text += theme.fg("dim", ` (${lineCount} lines)`);
			return new Text(text, 0, 0);
		},
	});

	// ---- bash2_tasks ----
	pi.registerTool({
		name: "bash2_tasks",
		label: "Bash2 Tasks",
		description: "List all background tasks and their status (running, completed, killed).",
		parameters: Type.Object({}),

		async execute() {
			// Collect and remove completed tasks
			const completed: BackgroundTask[] = [];
			for (const [id, task] of tasks) {
				if (task.exitCode !== null) {
					completed.push(task);
					tasks.delete(id);
					lastLogPosition.delete(id);
				}
			}

			if (tasks.size === 0 && completed.length === 0) {
				return {
					content: [{ type: "text", text: "No background tasks." }],
					details: {},
				};
			}

			const lines: string[] = ["Background tasks:"];
			for (const task of completed) {
				const elapsed = ((Date.now() - task.startedAt) / 1000).toFixed(1);
				const status = `done (exit ${task.exitCode}${task.signal ? ", signal " + task.signal : ""})`;
				const cmdPreview = task.command.length > 60 ? task.command.slice(0, 60) + "…" : task.command;
				lines.push(`${task.id} | ${status} | ${elapsed}s | ${cmdPreview}`);
			}
			for (const task of tasks.values()) {
				const elapsed = ((Date.now() - task.startedAt) / 1000).toFixed(1);
				const status = task.exitCode !== null ? `done (exit ${task.exitCode}${task.signal ? ", signal " + task.signal : ""})` : `running (PID ${task.pid})`;
				const cmdPreview = task.command.length > 60 ? task.command.slice(0, 60) + "…" : task.command;
				lines.push(`${task.id} | ${status} | ${elapsed}s | ${cmdPreview}`);
			}

			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { count: tasks.size },
			};
		},

		renderCall(_args, theme) {
			return new Text(theme.fg("toolTitle", theme.bold("tasks")), 0, 0);
		},

		renderResult(result, { isPartial }, theme) {
			if (isPartial) return new Text(theme.fg("warning", "Loading..."), 0, 0);
			const content = result.content?.[0];
			const text = content?.type === "text" ? content.text : "";
			const lines = text.split("\n").length - 1; // minus header
			return new Text(theme.fg("success", `${lines} task(s)`), 0, 0);
		},
	});

	// ---- bash2_logs ----
	pi.registerTool({
		name: "bash2_logs",
		label: "Bash2 Logs",
		description:
			"Get output from a background task. By default returns only new output since the last call (sinceLast=true). Use sinceLast=false to get all output.",
		parameters: Type.Object({
			task_id: Type.String({ description: "Task ID (from bash2 or bash2_tasks)" }),
			sinceLast: Type.Optional(
				Type.Boolean({ description: "Only return output since last call. Default: true" }),
			),
		}),

		async execute(_toolCallId, params) {
			const { task_id, sinceLast = true } = params;
			const task = tasks.get(task_id);

			if (!task) {
				return {
					content: [{ type: "text", text: `Task not found: ${task_id}` }],
					details: { error: true },
				};
			}

			const fullOutput = task.stdout + task.stderr;
			const pos = lastLogPosition.get(task_id) ?? 0;

			let output: string;
			if (sinceLast) {
				output = fullOutput.slice(pos);
			} else {
				output = fullOutput;
			}

			// Update cursor to current position
			lastLogPosition.set(task_id, fullOutput.length);

			if (!output) {
				output = sinceLast ? "(no new output)" : "(no output yet)";
			}

			const status = task.exitCode !== null ? `done (exit ${task.exitCode})` : "running";

			return {
				content: [
					{
						type: "text",
						text: `[${task_id}] (${status})\n${output}`,
					},
				],
				details: { task_id, status, hasMore: task.exitCode === null },
			};
		},

		renderCall(args, theme) {
			return new Text(theme.fg("toolTitle", theme.bold("logs ")) + theme.fg("accent", args.task_id), 0, 0);
		},

		renderResult(result, { isPartial }, theme) {
			if (isPartial) return new Text(theme.fg("warning", "Loading..."), 0, 0);
			const content = result.content?.[0];
			const text = content?.type === "text" ? content.text : "";
			const lines = text.split("\n").length - 1;
			return new Text(theme.fg("success", `${lines} lines`), 0, 0);
		},
	});

	// ---- bash2_kill ----
	pi.registerTool({
		name: "bash2_kill",
		label: "Bash2 Kill",
		description: "Kill a background task by its task_id.",
		parameters: Type.Object({
			task_id: Type.String({ description: "Task ID to kill" }),
		}),

		async execute(_toolCallId, params) {
			const { task_id } = params;
			const task = tasks.get(task_id);

			if (!task) {
				return {
					content: [{ type: "text", text: `Task not found: ${task_id}` }],
					details: { error: true },
				};
			}

			if (task.exitCode !== null) {
				return {
					content: [{ type: "text", text: `Task ${task_id} already finished (exit ${task.exitCode}).` }],
					details: {},
				};
			}

			if (!isProcessAlive(task.pid)) {
				task.exitCode = -1;
				task.signal = "killed (not found)";
				return {
					content: [{ type: "text", text: `Task ${task_id} process (PID ${task.pid}) no longer exists.` }],
					details: {},
				};
			}

			try {
				process.kill(-task.pid, "SIGKILL");
			} catch {
				try {
					process.kill(task.pid, "SIGKILL");
				} catch {
					// already dead
				}
			}

			task.exitCode = -1;
			task.signal = "SIGKILL";
			task.process = null;
			persistTasks(pi);

			return {
				content: [{ type: "text", text: `Task ${task_id} (PID ${task.pid}) killed.` }],
				details: { task_id },
			};
		},

		renderCall(args, theme) {
			return new Text(theme.fg("toolTitle", theme.bold("kill ")) + theme.fg("accent", args.task_id), 0, 0);
		},

		renderResult(result, { isPartial }, theme) {
			if (isPartial) return new Text(theme.fg("warning", "Killing..."), 0, 0);
			const content = result.content?.[0];
			const text = content?.type === "text" ? content.text : "";
			return new Text(theme.fg("error", text.split("\n")[0]), 0, 0);
		},
	});

	// ---- bash2_wait ----
	pi.registerTool({
		name: "bash2_wait",
		label: "Bash2 Wait",
		description:
			"Wait for a background task to complete and return its full output. Blocks for up to 15 seconds. If the task is still running after 15s, returns output so far with a note.",
		parameters: Type.Object({
			task_id: Type.String({ description: "Task ID to wait for" }),
		}),

		async execute(_toolCallId, params, signal) {
			const { task_id } = params;
			const task = tasks.get(task_id);

			if (!task) {
				return {
					content: [{ type: "text", text: `Task not found: ${task_id}` }],
					details: { error: true },
				};
			}

			if (task.exitCode !== null) {
				// Already done
				const { output } = truncateOutput(task.stdout + task.stderr);
				return {
					content: [
						{
							type: "text",
							text: `[${task_id}] Completed (exit ${task.exitCode})\n${output}`,
						},
					],
					details: { task_id, exitCode: task.exitCode },
				};
			}

			// Wait up to 15 seconds
			const deadline = Date.now() + MAX_WAIT_MS;
			const checkInterval = 500;

			while (Date.now() < deadline) {
				if (signal?.aborted) break;

				// Check if process is still alive
				if (!isProcessAlive(task.pid)) {
					// Process exited — give it a moment for the exit handler
					await new Promise((r) => setTimeout(r, 200));
					break;
				}

				if (task.exitCode !== null) break;

				await new Promise((r) => setTimeout(r, checkInterval));
			}

			if (task.exitCode !== null) {
				const { output } = truncateOutput(task.stdout + task.stderr);
				return {
					content: [
						{
							type: "text",
							text: `[${task_id}] Completed (exit ${task.exitCode})\n${output}`,
						},
					],
					details: { task_id, exitCode: task.exitCode },
				};
			}

			// Still running after 15s — return what we have
			const currentOutput = task.stdout + task.stderr;
			const { output } = truncateOutput(currentOutput);

			return {
				content: [
					{
						type: "text",
						text: `[${task_id}] Still running after 15s (PID ${task.pid})\n\nOutput so far:\n${output}\n\nCall bash2_wait again later or use bash2_logs to check progress.`,
					},
				],
				details: { task_id, stillRunning: true },
			};
		},

		renderCall(args, theme) {
			return new Text(theme.fg("toolTitle", theme.bold("wait ")) + theme.fg("accent", args.task_id), 0, 0);
		},

		renderResult(result, { isPartial }, theme) {
			if (isPartial) return new Text(theme.fg("warning", "Waiting..."), 0, 0);
			const details = result.details as { stillRunning?: boolean; exitCode?: number } | undefined;
			if (details?.stillRunning) {
				return new Text(theme.fg("warning", "Still running"), 0, 0);
			}
			return new Text(theme.fg("success", `done (exit ${details?.exitCode})`), 0, 0);
		},
	});
}
