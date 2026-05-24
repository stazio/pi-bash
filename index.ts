/**
 * Bash Extension — bash with background task support.
 *
 * Tools:
 *   bash         — run a command (foreground or background)
 *   bash_tasks   — list all background tasks
 *   bash_logs    — get output from a background task
 *   bash_kill    — kill a background task
 *   bash_wait    — wait for a task to complete (max 15s)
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
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createWriteStream } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, dirname } from "node:path";
import { SandboxManager } from "@anthropic-ai/sandbox-runtime";
import type { SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";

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

let sandboxEnabled = false;
let currentSandboxConfig: SandboxRuntimeConfig | null = null;
// Temporary permissions for this session only (not persisted to config)
const sessionPermissions = { allowRead: new Set<string>(), allowWrite: new Set<string>() };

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
	outputFile: string; // path to output file
	notified: boolean; // true if completion notification was sent or suppressed
	notifyTimer: NodeJS.Timeout | null; // timer for deferred notification, cleared by bash_wait/kill
	process: ChildProcess | null; // not serialized, set on re-attach
	stream: ReturnType<typeof createWriteStream> | null; // write stream, ended on exit/kill
}

// Per-task cursor: character offset in output file for incremental reading
const lastLogPosition = new Map<string, number>();
// Task IDs dismissed by bash_tasks (survive reload)
const dismissedIds = new Set<string>();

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
function truncateOutput(text: string): string {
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
function persistTasks(pi: ExtensionAPI) {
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
function findTaskOrError(task_id: string) {
	const task = tasks.get(task_id);
	if (!task) {
		return { error: { content: [{ type: "text" as const, text: `Task not found: ${task_id}` }], details: { error: true } } };
	}
	return { task };
}

/** Format a task as a status line */
function formatTaskLine(task: BackgroundTask): string {
	const elapsed = ((Date.now() - task.startedAt) / 1000).toFixed(1);
	const status = task.exitCode !== null
		? `done (exit ${task.exitCode}${task.signal ? ", signal " + task.signal : ""})`
		: `running (PID ${task.pid})`;
	const cmdPreview = task.command.length > 60 ? task.command.slice(0, 60) + "…" : task.command;
	return `${task.id} | ${status} | ${elapsed}s | ${cmdPreview}`;
}

/** Create a BackgroundTask from saved data */
function createTaskFromSaved(t: { id: string; command: string; pid: number; startedAt: number; exitCode: number | null; signal: string | null; outputFile: string }): BackgroundTask {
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

function loadSandboxConfig(cwd: string): SandboxRuntimeConfig | null {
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

function getEffectiveConfig(base: SandboxRuntimeConfig): SandboxRuntimeConfig {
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

function resolvePathForSandbox(p: string): string {
	// Same logic as sandbox-runtime's normalizePathForSandbox
	if (p === '~') return homedir();
	if (p.startsWith('~/')) return homedir() + p.slice(1);
	if (p === ".") return process.cwd();
	if (p.startsWith('./') || p.startsWith('../')) return join(process.cwd(), p);
	return p;
}

/** Check if targetPath is under (or equal to) parent */
function isPathUnder(targetPath: string, parent: string): boolean {
	const sep = parent === "/" ? "/" : parent + "/";
	return targetPath.startsWith(sep) || targetPath === parent;
}

function getConfigPath(cwd: string): string {
	const local = join(cwd, ".pi", "sandbox.json");
	if (existsSync(local)) return local;
	return join(homedir(), ".pi", "agent", "sandbox.json");
}

function updateSandboxConfig(configPath: string, operation: "read" | "write", path: string) {
	const data = JSON.parse(readFileSync(configPath, "utf-8"));
	const key = operation === "read" ? "allowRead" : "allowWrite";
	if (!data.filesystem) data.filesystem = {};
	if (!data.filesystem[key]) data.filesystem[key] = [];
	if (!data.filesystem[key].includes(path)) {
		data.filesystem[key].push(path);
	}
	writeFileSync(configPath, JSON.stringify(data, null, 2) + "\n");
}

async function reinitializeSandbox(ctx: Parameters<Parameters<typeof pi.on>[1]>[0]): Promise<boolean> {
	if (!currentSandboxConfig) return false;
	try {
		SandboxManager.updateConfig(getEffectiveConfig(currentSandboxConfig));
		const netCount = currentSandboxConfig.network.allowedDomains.length;
		const writeCount = getEffectiveConfig(currentSandboxConfig).filesystem.allowWrite.length;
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


export default function (pi: ExtensionAPI) {
	pi.registerFlag("no-sandbox", {
		description: "Disable OS-level sandboxing for bash commands",
		type: "boolean",
		default: false,
	});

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
			outputFile: string;
		}> = [];

		for (const entry of branchEntries) {
			if (entry.type === "custom" && entry.customType === "bash-tasks" && entry.data) {
				const data = entry.data as typeof savedData;
				if (Array.isArray(data)) {
					savedData.push(...data);
				}
			}
		}

		tasks.clear();
		lastLogPosition.clear();
		dismissedIds.clear();

		// Restore dismissed IDs
		for (const entry of branchEntries) {
			if (entry.type === "custom" && entry.customType === "bash-dismissed" && entry.data) {
				const data = entry.data as string[];
				if (Array.isArray(data)) {
					for (const id of data) dismissedIds.add(id);
				}
			}
		}

		for (const t of savedData) {
			// Skip dismissed tasks
			if (dismissedIds.has(t.id)) continue;
			// Skip dead running tasks (exitCode null but PID gone)
			if (t.exitCode === null && !isProcessAlive(t.pid)) continue;

			const task = createTaskFromSaved(t);
			tasks.set(t.id, task);
			// Read file size for log cursor
			try {
				const content = await readFile(t.outputFile, "utf-8");
				lastLogPosition.set(t.id, content.length);
			} catch {
				lastLogPosition.set(t.id, 0);
			}
		}

		// Update counter
		const ids = savedData.filter((t) => /^\d+$/.test(t.id.replace("task-", "")));
		if (ids.length > 0) {
			taskIdCounter = Math.max(...ids.map((t) => parseInt(t.id.replace("task-", ""), 10)));
		}

		// Initialize sandbox
		const noSandbox = pi.getFlag("no-sandbox") as boolean;
		if (noSandbox) {
			sandboxEnabled = false;
			ctx.ui.notify("Sandbox disabled via --no-sandbox", "warning");
		} else {
			const config = loadSandboxConfig(ctx.cwd);
			if (config && (process.platform === "linux" || process.platform === "darwin")) {
				const deps = SandboxManager.checkDependencies();
				if (deps.errors.length === 0) {
					try {
						currentSandboxConfig = config;
						await SandboxManager.initialize(getEffectiveConfig(config));
						sandboxEnabled = true;
						const netCount = config.network.allowedDomains.length;
						const writeCount = config.filesystem.allowWrite.length;
						ctx.ui.setStatus(
							"sandbox",
							ctx.ui.theme.fg("accent", `🔒 Sandbox: ${netCount} domains, ${writeCount} write paths`),
						);
						pi.sendMessage({
							content: [
								{ type: "text", text: `All bash commands are sandboxed: ${netCount} allowed domains, ${writeCount} write paths. Network and filesystem access outside these restrictions will fail. When a command is blocked by the sandbox, use sandbox_ask to request permission for the specific path.` },
							],
							steering: true,
						});
					} catch (err) {
						ctx.ui.notify(`Sandbox init failed: ${err instanceof Error ? err.message : err}`, "error");
					}
				} else {
					ctx.ui.notify("Sandbox dependencies missing (bwrap, rg, socat)", "warning");
				}
			} else if (!config) {
				// No .pi/sandbox.json — sandbox off
			} else {
				ctx.ui.notify("Sandbox not supported on this platform", "warning");
			}
		}
	});

	// Kill all running tasks on quit
	pi.on("session_shutdown", async (event, _ctx) => {
		if (sandboxEnabled) {
			try { await SandboxManager.reset(); } catch {}
			sandboxEnabled = false;
		}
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
				// Clean up timers and output file
				if (task.notifyTimer) clearTimeout(task.notifyTimer);
				try { await rm(task.outputFile, { recursive: true, force: true }); } catch {}
			}
		}
	});

	// ---- sandbox gate for read/write/edit tools ----
	pi.on("tool_call", async (event, ctx) => {
		if (!sandboxEnabled || !currentSandboxConfig) return;
		if (!event.input) return;

		const tool = event.toolName;
		if (tool !== "read" && tool !== "write" && tool !== "edit") return;

		// Extract path(s) from input
		let paths: string[] = [];
		if (tool === "read" || tool === "write") {
			const p = (event.input as any).path as string;
			if (p) paths.push(resolvePathForSandbox(p));
		} else if (tool === "edit") {
			const p = (event.input as any).path as string;
			if (p) paths.push(resolvePathForSandbox(p));
		}
		if (paths.length === 0) return;

		const eff = getEffectiveConfig(currentSandboxConfig);
		const denyRead = (eff.filesystem.denyRead ?? []).map(p => resolvePathForSandbox(p));
		const allowRead = (eff.filesystem.allowRead ?? []).map(p => resolvePathForSandbox(p));
		const allowWrite = (eff.filesystem.allowWrite ?? []).map(p => resolvePathForSandbox(p));

		for (const targetPath of paths) {
			// Read: block if path is under a denyRead directory (unless under an allowRead exception)
			if (tool === "read") {
				for (const denied of denyRead) {
					if (isPathUnder(targetPath, denied)) {
						const excepted = allowRead.some(ar => isPathUnder(targetPath, ar));
						if (!excepted) {
							return { block: true, reason: `Blocked by sandbox: ${targetPath} is in denied read path ${denied}. Use sandbox_ask to request permission.` };
						}
					}
				}
			}

			// Write/edit: block if path is NOT under an allowed write directory
			if (tool === "write" || tool === "edit") {
				if (!allowWrite.some(aw => isPathUnder(targetPath, aw))) {
					return { block: true, reason: `Blocked by sandbox: ${targetPath} is not in allowed write paths. Use sandbox_ask to request permission.` };
				}
			}
		}
	});

	// ---- bash ----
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
				const clampedTimeout = Math.max(1, Math.min(15, timeout));
				// Spawn background task
				const id = nextId();
				const tmpDir = await mkdtemp(join(tmpdir(), "pi-bash-"));
				const outputFile = join(tmpDir, "output.log");
				const stream = createWriteStream(outputFile);

				// Wrap command with sandbox
				const wrappedCommand = sandboxEnabled
					? await SandboxManager.wrapWithSandbox(command)
					: command;

				const proc = spawn("bash", ["-c", wrappedCommand], {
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
					task.exitCode = code;
					task.signal = sig ?? null;
					task.process = null;
					stream.end();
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
					const output = truncateOutput(fullOutput);
					return {
						content: [{ type: "text", text: output }],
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

			// Foreground execution
			const wrappedCommand = sandboxEnabled
				? await SandboxManager.wrapWithSandbox(command)
				: command;
			const result = await pi.exec("bash", ["-c", wrappedCommand], {
				cwd: ctx.cwd,
				signal,
			});

			const stdout = result.stdout ?? "";
			const stderr = result.stderr ?? "";
			const fullOutput = stdout + stderr;
			const output = truncateOutput(fullOutput);

			let text = output;
			if (result.code !== 0) {
				text = `${output}\n\nexit code: ${result.code}`;
				if (sandboxEnabled && (output.includes("Read-only file system") || output.includes("Permission denied") || output.includes("No such file or directory"))) {
					text += "\n\n<sandbox_blocked>Use sandbox_ask to request permission for this path.</sandbox_blocked>";
				}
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

	// ---- bash_tasks ----
	pi.registerTool({
		name: "bash_tasks",
		label: "Bash Tasks",
		description: "List all background tasks and their status (running, completed, killed).",
		parameters: Type.Object({}),

		async execute() {
			// Collect and remove completed tasks (including dead PIDs)
			const completed: BackgroundTask[] = [];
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

	// ---- bash_logs ----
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

			const status = task.exitCode !== null ? `done (exit ${task.exitCode})` : "running";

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

	// ---- bash_kill ----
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

	// ---- bash_wait ----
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

			// Wait up to 15 seconds (skip if already done)
			if (task.exitCode === null) {
				const deadline = Date.now() + MAX_WAIT_MS;

				if (task.process) {
					// Event-driven: instant exit detection
					const onExit = new Promise(r => task.process!.once("exit", r));
					await Promise.race([
						onExit,
						new Promise(r => setTimeout(r, deadline - Date.now())),
					]);
				} else {
					// Post-reload fallback: poll PID (no process to listen on)
					const checkInterval = 500;
					while (Date.now() < deadline && !signal?.aborted) {
						if (!isProcessAlive(task.pid)) {
							await new Promise(r => setTimeout(r, 200));
							break;
						}
						if (task.exitCode !== null) break;
						await new Promise(r => setTimeout(r, checkInterval));
					}
				}
			}

			if (task.exitCode !== null) {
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
			if (!isProcessAlive(task.pid)) {
				task.exitCode = task.exitCode ?? -1;
				task.signal = task.signal ?? "gone";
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

	// ---- sandbox_ask ----
	pi.registerTool({
		name: "sandbox_ask",
		label: "Sandbox Permission",
		description: "Request permission to read or write a file or directory that is blocked by the sandbox. Use 'directory' scope for the parent directory — this is almost always what you need since the sandbox blocks entire mount points. Use 'file' only if you need to mask a single sensitive file.",
		parameters: Type.Object({
			path: Type.String({ description: "File or directory path to request access to" }),
			operation: Type.Enum({ read: "read", write: "write" }, { description: "Whether you need to read or write this path" }),
			scope: Type.Enum({ file: "file", directory: "directory" }, { description: "Request access to just this file, or the entire directory containing it" }),
		}),

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const { path, operation, scope } = params;
			const resolved = resolvePathForSandbox(path);
			// For file scope, the parent directory needs to be writable/readable
			// For directory scope, the directory itself
			const targetPath = scope === "file" ? dirname(resolved) : resolved;

			const opLabel = operation === "read" ? "Read" : "Write";
			const scopeLabel = scope === "file" ? "file" : "directory";
			const msg = `Allow ${opLabel.toLowerCase()} access to ${scopeLabel}:\n${targetPath}`;

			const choice = await ctx.ui.select(msg, [
				"Deny",
				"Allow (this session)",
				"Allow (project .pi/sandbox.json)",
				"Allow (global ~/.pi/agent/sandbox.json)",
			]);

			if (choice === "Deny" || choice === null) {
				return {
					content: [{ type: "text", text: `Permission denied for ${operation} access to ${targetPath}.` }],
				};
			}

			const configPath = getConfigPath(ctx.cwd);
			const globalPath = join(homedir(), ".pi", "agent", "sandbox.json");
			const persistPath = choice === "Allow (global ~/.pi/agent/sandbox.json)" ? globalPath : configPath;

			if (choice === "Allow (this session)") {
				if (operation === "read") {
					sessionPermissions.allowRead.add(targetPath);
				} else {
					sessionPermissions.allowWrite.add(targetPath);
				}
				await reinitializeSandbox(ctx);
			} else {
				// Persist to config file
				updateSandboxConfig(persistPath, operation, targetPath);
				// Reload config from disk
				const updatedConfig = loadSandboxConfig(ctx.cwd);
				if (updatedConfig) {
					currentSandboxConfig = updatedConfig;
					SandboxManager.updateConfig(getEffectiveConfig(currentSandboxConfig));
				}
			}

			const persistLabel = choice === "Allow (this session)" ? "(session only)" : ` (saved to ${persistPath})`;
			return {
				content: [{ type: "text", text: `Permission granted: ${operation} access to ${targetPath}${persistLabel}. You can now proceed.` }],
			};
		},

		renderCall(args, theme) {
			return new Text(theme.fg("toolTitle", theme.bold("ask ")) + theme.fg("accent", `${args.operation} ${args.scope}: ${args.path}`), 0, 0);
		},
	});

	// ---- /sandbox-status ----
	pi.registerCommand("sandbox-status", {
		description: "Show current sandbox state and session permissions",
		async handler(_args, ctx) {
			const lines: string[] = [];
			if (!sandboxEnabled) {
				lines.push("Sandbox: disabled");
			} else {
				const eff = getEffectiveConfig(currentSandboxConfig!);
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

	// ---- /sandbox-enable ----
	pi.registerCommand("sandbox-enable", {
		description: "Enable the sandbox (requires .pi/sandbox.json or ~/.pi/agent/sandbox.json)",
		async handler(_args, ctx) {
			if (sandboxEnabled) {
				ctx.ui.notify("Sandbox is already enabled", "info");
				return;
			}
			const config = loadSandboxConfig(ctx.cwd);
			if (!config) {
				ctx.ui.notify("No sandbox config found (create .pi/sandbox.json or ~/.pi/agent/sandbox.json)", "warning");
				return;
			}
			try {
				currentSandboxConfig = config;
				SandboxManager.updateConfig(getEffectiveConfig(currentSandboxConfig));
				sandboxEnabled = true;
				const netCount = currentSandboxConfig.network.allowedDomains.length;
				const writeCount = getEffectiveConfig(currentSandboxConfig).filesystem.allowWrite.length;
				ctx.ui.setStatus("sandbox", ctx.ui.theme.fg("accent", `🔒 Sandbox: ${netCount} domains, ${writeCount} write paths`));
				ctx.ui.notify("Sandbox enabled", "success");
			} catch (err) {
				ctx.ui.notify(`Sandbox init failed: ${err instanceof Error ? err.message : err}`, "error");
			}
		},
	});

	// ---- /sandbox-disable ----
	pi.registerCommand("sandbox-disable", {
		description: "Disable the sandbox (bash commands will run without restrictions)",
		async handler(_args, ctx) {
			if (!sandboxEnabled) {
				ctx.ui.notify("Sandbox is already disabled", "info");
				return;
			}
			sandboxEnabled = false;
			ctx.ui.setStatus("sandbox", "");
			ctx.ui.notify("Sandbox disabled", "warning");
		},
	});

	// ---- /sandbox-clear ----
	pi.registerCommand("sandbox-clear", {
		description: "Clear all session-level sandbox permissions (persisted rules in sandbox.json are unaffected)",
		async handler(_args, ctx) {
			const hadRead = sessionPermissions.allowRead.size;
			const hadWrite = sessionPermissions.allowWrite.size;
			sessionPermissions.allowRead.clear();
			sessionPermissions.allowWrite.clear();
			if (sandboxEnabled && currentSandboxConfig) {
				await reinitializeSandbox(ctx);
			}
			ctx.ui.notify(`Cleared ${hadRead} read + ${hadWrite} write session permissions`, "success");
		},
	});
}

// Exported for testing
export {
	nextId,
	findTaskOrError,
	loadSandboxConfig,
	getConfigPath,
	updateSandboxConfig,
	resolvePathForSandbox,
	truncateOutput,
	isProcessAlive,
	formatTaskLine,
	createTaskFromSaved,
	getEffectiveConfig,
	isPathUnder,
	MAX_LINES,
	MAX_BYTES,
};
