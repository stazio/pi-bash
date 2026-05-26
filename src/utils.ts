import { homedir } from "node:os";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const DEFAULT_LOG_FILE = join(homedir(), ".pi", "agent", "logs", "docker-proxy.log");

/** Best-effort debug logger shared across docker proxy, GC, and sandbox modules. */
export function log(msg: string, options?: { prefix?: string; file?: string }): void {
	try {
		const logFile = options?.file ?? DEFAULT_LOG_FILE;
		mkdirSync(dirname(logFile), { recursive: true });
		const tagged = options?.prefix ? `[${options.prefix}] ${msg}` : msg;
		appendFileSync(logFile, `[${new Date().toISOString()}] ${tagged}\n`);
	} catch { /* best effort */ }
}
import {
	tasks,
	lastLogPosition,
	dismissedIds,
	MAX_LINES,
	MAX_BYTES,
	type BackgroundTask,
} from "./state";

/** Truncate output to match built-in bash behavior */
export function truncateOutput(text: string): string {
	const lines = text.split("\n");
	let output = text;

	if (Buffer.byteLength(text, "utf-8") > MAX_BYTES) {
		const lastLines = lines.slice(-MAX_LINES).join("\n");
		// Binary search for the right truncation point
		let lo = 0;
		let hi = lastLines.length;
		while (lo < hi) {
			const mid = Math.floor((lo + hi + 1) / 2);
			if (Buffer.byteLength(lastLines.slice(0, mid), "utf-8") <= MAX_BYTES) {
				lo = mid;
			} else {
				hi = mid - 1;
			}
		}
		output = lastLines.slice(0, lo);
	} else if (lines.length > MAX_LINES) {
		output = lines.slice(-MAX_LINES).join("\n");
	}

	return output;
}

/** Persist task PIDs so we can re-attach on reload (debounced) */
let persistTimer: ReturnType<typeof setTimeout> | null = null;
export function persistTasks(pi: ExtensionAPI) {
	if (persistTimer) clearTimeout(persistTimer);
	persistTimer = setTimeout(() => {
		const data = Array.from(tasks.values()).map((t) => ({
			id: t.id,
			command: t.command,
			pid: t.pid,
			startedAt: t.startedAt,
			exitCode: t.exitCode,
			signal: t.signal,
			outputFile: t.outputFile,
		}));
		pi.appendEntry("bash-tasks", data);
		pi.appendEntry("bash-dismissed", Array.from(dismissedIds));
	}, 100);
}

/** Find a task by ID or return an error result */
export function findTaskOrError(task_id: string) {
	const task = tasks.get(task_id);
	if (!task) {
		return { error: { content: [{ type: "text" as const, text: `Task not found: ${task_id}` }], details: { error: true } } };
	}
	return { task };
}

/** Format a task as a status line */
export function formatTaskLine(task: BackgroundTask): string {
	const elapsed = ((Date.now() - task.startedAt) / 1000).toFixed(1);
	const status = task.exitCode !== null
		? `done (exit ${task.exitCode}${task.signal ? ", signal " + task.signal : ""})`
		: `running (PID ${task.pid})`;
	const cmdPreview = task.command.length > 60 ? task.command.slice(0, 60) + "…" : task.command;
	return `${task.id} | ${status} | ${elapsed}s | ${cmdPreview}`;
}

/** Create a BackgroundTask from saved data */
export function createTaskFromSaved(t: {
	id: string;
	command: string;
	pid: number;
	startedAt: number;
	exitCode: number | null;
	signal: string | null;
	outputFile: string;
}): BackgroundTask {
	return {
		id: t.id,
		command: t.command,
		pid: t.pid,
		startedAt: t.startedAt,
		exitCode: t.exitCode,
		signal: t.signal,
		outputFile: t.outputFile,
		notified: false,
		notifyTimer: null,
		process: null,
		stream: null,
	};
}

export function resolvePathForSandbox(p: string): string {
	// Same logic as sandbox-runtime's normalizePathForSandbox
	if (p === '~') return homedir();
	if (p.startsWith('~/')) return join(homedir(), p.slice(2));
	if (p === '.') return process.cwd();
	if (p.startsWith('/')) return resolve(p); // absolute: normalize .., ., //
	if (p.startsWith('./') || p.startsWith('../')) return join(process.cwd(), p); // relative: normalize
	return p; // bare relative paths (e.g. "src") passed through
}

/** Check if targetPath is under (or equal to) parent */
export function isPathUnder(targetPath: string, parent: string): boolean {
	const sep = parent === "/" ? "/" : parent + "/";
	return targetPath.startsWith(sep) || targetPath === parent;
}

// Re-export sandbox config helpers (tests import these from index)
export {
	loadSandboxConfig,
	getEffectiveConfig,
	getConfigPath,
	updateSandboxConfig,
} from "./sandbox-config";

// Re-export constants (tests import these from index)
export { MAX_LINES, MAX_BYTES, isProcessAlive } from "./state";
