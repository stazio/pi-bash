import { Type } from "typebox";
import { Text } from "@earendil-works/pi-tui";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	app,
	tasks,
	lastLogPosition,
	nextId,
	isProcessAlive,
	type BackgroundTask,
} from "../state";
import { truncateOutput, persistTasks } from "../utils";

export function registerBashTool(pi: ExtensionAPI) {
	pi.registerTool({
		name: "bash",
		label: "Bash (sandboxed)",
		description:
			"Execute a bash command. You are responsible for actively managing long-running tasks: use bash_wait to block for completion, bash_logs to read output incrementally, bash_tasks to list running jobs, and bash_kill to stop them.",

		parameters: Type.Object({
			command: Type.String({ description: "Bash command to execute" }),
			timeout: Type.Optional(
				Type.Number({ minimum: 1, maximum: 15, description: "When provided, runs the command in the background instead. Min 1s, max 15s. Returns task_id immediately. Manage with bash_tasks, bash_logs, bash_kill, bash_wait." }),
			),
		}),

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const { command, timeout } = params;

			if (timeout !== undefined) {
				return executeBackground(pi, command, timeout, signal, onUpdate, ctx);
			}

			// Foreground execution
			const proc = app.sandboxEnabled && app.sandboxBackend
				? app.sandboxBackend.runCommand(command, ctx.cwd)
				: spawn("bash", ["-c", command], { cwd: ctx.cwd, stdio: ["ignore", "pipe", "pipe"] });

			const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
				let stdout = "";
				let stderr = "";
				proc.stdout?.on("data", (c: Buffer) => { stdout += c.toString(); });
				proc.stderr?.on("data", (c: Buffer) => { stderr += c.toString(); });
				proc.on("exit", (code) => resolve({ code, stdout, stderr }));
				signal?.addEventListener("abort", () => {
					try { process.kill(proc.pid, "SIGTERM"); } catch {}
				}, { once: true });
			});

			const stdout = result.stdout ?? "";
			const stderr = result.stderr ?? "";
			const fullOutput = stdout + stderr;
			const output = truncateOutput(fullOutput);

			let text = output || "(no output)";
			if (result.code !== 0) {
				text = `${output}\n\nexit code: ${result.code}`;
			}

			return {
				content: [{ type: "text", text }],
				details: { exitCode: result.code },
			};
		},

		renderCall(args, theme) {
			let text = theme.fg("toolTitle", theme.bold("bash$ "));
			text += theme.fg("accent", args.command);
			if (args.timeout !== undefined) {
				text += theme.fg("dim", ` (timeout: ${args.timeout}s)`);
			}
			return new Text(text, 0, 0);
		},
	});
}

async function executeBackground(
	pi: ExtensionAPI,
	command: string,
	timeout: number,
	signal: AbortSignal | undefined,
	onUpdate: ((update: { content: { type: string; text: string }[] }) => void) | undefined,
	ctx: { cwd: string },
) {
	const clampedTimeout = Math.max(1, Math.min(15, timeout));
	// Spawn background task
	const id = nextId();
	const tmpDir = await mkdtemp(join(tmpdir(), "pi-bash-"));
	const outputFile = join(tmpDir, "output.log");
	const stream = createWriteStream(outputFile);

	// Run command through sandbox backend
	const proc = app.sandboxEnabled && app.sandboxBackend
		? app.sandboxBackend.runCommand(command, ctx.cwd)
		: spawn("bash", ["-c", command], { cwd: ctx.cwd, stdio: ["ignore", "pipe", "pipe"] });

	const task: BackgroundTask = {
		id,
		command,
		pid: proc.pid ?? 0,
		startedAt: Date.now(),
		exitCode: null,
		signal: null,
		outputFile,
		notified: false,
		notifyTimer: null,
		process: proc,
		stream,
	};

	// Stream output to file and update UI in real-time
	proc.stdout?.pipe(stream);
	proc.stderr?.pipe(stream);

	let bufferedOutput = "";
	let uiTimer: ReturnType<typeof setTimeout> | null = null;
	const updateUI = () => {
		if (uiTimer) return; // throttle: one update per 500ms
		uiTimer = setTimeout(() => {
			uiTimer = null;
		}, 500);
		onUpdate?.({ content: [{ type: "text", text: bufferedOutput }] });
	};
	proc.stdout?.on("data", (chunk: Buffer) => { bufferedOutput += chunk.toString(); updateUI(); });
	proc.stderr?.on("data", (chunk: Buffer) => { bufferedOutput += chunk.toString(); updateUI(); });

	proc.on("exit", (code, sig) => {
		// Don't overwrite state if bash_kill already marked it
		if (task.exitCode === null) {
			task.exitCode = code;
			task.signal = sig ?? null;
		}
		task.process = null;
		stream.end();
		// Don't delete from map here — inline completion or bash_tasks handles cleanup.
		// Keeping the task allows bash_logs/bash_wait to read final output.
		persistTasks(pi);
	});

	tasks.set(id, task);
	lastLogPosition.set(id, 0);
	persistTasks(pi);

	// Wait up to timeout seconds, but return early if task completes
	const onExit = new Promise<void>((resolve) => {
		proc.once("exit", () => resolve());
	});
	await Promise.race([
		onExit,
		new Promise((r) => setTimeout(r, clampedTimeout * 1000)),
	]);

	// If already done, return like a foreground command (no notification)
	if (task.exitCode !== null) {
		const fullOutput = await readFile(outputFile, "utf-8");
		try { await rm(tmpDir, { recursive: true, force: true }); } catch {}
		// Clean up task from map (inline completion, not a background task)
		tasks.delete(id);
		lastLogPosition.delete(id);
		if (task.notifyTimer) clearTimeout(task.notifyTimer);
		let text = truncateOutput(fullOutput) || "(no output)";
		if (task.exitCode !== 0) {
			text += `\n\nexit code: ${task.exitCode}`;
		}
		return {
			content: [{ type: "text", text }],
			details: { exitCode: task.exitCode },
		};
	}

	// Read output so far from file
	const fileContent = await readFile(outputFile, "utf-8");
	const initialOutput = fileContent.trim();

	// Advance log cursor past initial output so bash_logs doesn't repeat it
	lastLogPosition.set(id, fileContent.length);

	// Task is running in background — notify when it completes
	proc.once("exit", () => {
		if (task.notified) return; // killed by bash_kill, skip notification
		const timer = setTimeout(() => {
			if (task.notified) return;
			task.notified = true;
			task.notifyTimer = null;
			pi.sendMessage(
				{
					customType: "bash-notification",
					content: `Background task ${id} ("${command.slice(0, 80)}") finished with exit code ${task.exitCode ?? "signal " + task.signal}. Output: ${outputFile}`,
					display: true,
				},
				{ deliverAs: "steer", triggerTurn: false },
			);
		}, 1000);
		task.notifyTimer = timer;
	});

	let responseText = `Background task started: ${id}\nPID: ${proc.pid}\nOutput file: ${outputFile}\n\nStill running`;
	if (initialOutput) {
		responseText += `\n\nOutput so far:\n${initialOutput}`;
	}
	responseText += `\n\nUse bash_logs to check output, bash_wait to wait for completion, bash_kill to stop it.`;

	return {
		content: [{ type: "text", text: responseText }],
		details: { task_id: id, pid: proc.pid, outputFile },
	};
}
