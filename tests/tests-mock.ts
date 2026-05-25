import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Text } from "@earendil-works/pi-tui";
import * as fs from "node:fs/promises";
import * as fsSync from "node:fs";
import { join } from "node:path";

// Mock spawn for foreground bash execution (non-sandboxed path)
vi.mock("node:child_process", async () => {
	const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
	const { EventEmitter } = await import("node:events");
	return {
		...actual,
		spawn: vi.fn(() => {
			const proc = new EventEmitter() as any;
			proc.pid = 1234;
			proc.stdout = null;
			proc.stderr = null;
			setImmediate(() => proc.emit("exit", 0, null));
			return proc;
		}),
	};
});

// ---- Mock types ----

interface MockTool {
	name: string;
	execute: (...args: any[]) => any;
	renderCall?: (args: any, theme: any) => Text;
}

interface MockCommand {
	name: string;
	handler: (args: any, ctx: any) => any;
}

interface MockEventHandler {
	event: string;
	handler: (...args: any[]) => any;
}

interface MockUI {
	notify: ReturnType<typeof vi.fn>;
	setStatus: ReturnType<typeof vi.fn>;
	select: ReturnType<typeof vi.fn>;
	theme: {
		fg: ReturnType<typeof vi.fn>;
		bold: ReturnType<typeof vi.fn>;
	};
}

interface MockSessionManager {
	getBranch: ReturnType<typeof vi.fn>;
}

interface MockContext {
	ui: MockUI;
	cwd: string;
	sessionManager: MockSessionManager;
}

interface MockPi {
	tools: MockTool[];
	commands: MockCommand[]
	eventHandlers: MockEventHandler[];
	flags: Map<string, any>;
	entries: Map<string, any>;
	messages: any[];
	registerTool: ReturnType<typeof vi.fn>;
	registerCommand: ReturnType<typeof vi.fn>;
	on: ReturnType<typeof vi.fn>;
	registerFlag: ReturnType<typeof vi.fn>;
	getFlag: ReturnType<typeof vi.fn>;
	appendEntry: ReturnType<typeof vi.fn>;
	sendMessage: ReturnType<typeof vi.fn>;
	exec: ReturnType<typeof vi.fn>;
}

function createMockPi(): MockPi {
	const mock: MockPi = {
		tools: [],
		commands: [],
		eventHandlers: [],
		flags: new Map(),
		entries: new Map(),
		messages: [],
		registerTool: vi.fn((tool: MockTool) => mock.tools.push(tool)),
		registerCommand: vi.fn((name: string, cmd: { description: string; handler: any }) =>
			mock.commands.push({ name, handler: cmd.handler }),
		),
		on: vi.fn((event: string, handler: any) => mock.eventHandlers.push({ event, handler })),
		registerFlag: vi.fn((name: string, opts: any) => mock.flags.set(name, opts.default)),
		getFlag: vi.fn((name: string) => mock.flags.get(name)),
		appendEntry: vi.fn((type: string, data: any) => mock.entries.set(type, data)),
		sendMessage: vi.fn((msg: any) => mock.messages.push(msg)),
		exec: vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" })),
	};
	return mock;
}

function createMockContext(opts?: { cwd?: string; selectChoice?: string }): MockContext {
	return {
		ui: {
			notify: vi.fn(),
			setStatus: vi.fn(),
			select: vi.fn().mockResolvedValue(opts?.selectChoice ?? "Deny"),
			theme: {
				fg: vi.fn((color, text) => text ?? ""),
				bold: vi.fn((text) => text ?? ""),
			},
		},
		cwd: opts?.cwd ?? "/workspace/project",
		sessionManager: {
			getBranch: vi.fn().mockReturnValue([]),
		},
	};
}

function getTool(mock: MockPi, name: string): MockTool | undefined {
	return mock.tools.find(t => t.name === name);
}

function getCommand(mock: MockPi, name: string): MockCommand | undefined {
	return mock.commands.find(c => c.name === name);
}

function getEventHandler(mock: MockPi, event: string): MockEventHandler | undefined {
	return mock.eventHandlers.find(h => h.event === event);
}

// ---- Import the extension ----

// We need to import the extension and call it with our mock.
// Mock sandbox-backend so SandboxRuntimeBackend delegates to mocked methods.
vi.mock("../src/sandbox-backend", async () => {
	const { EventEmitter } = await import("node:events");
	function createMockProc() {
		const proc = new EventEmitter() as any;
		proc.pid = 1234;
		proc.stdout = null;
		proc.stderr = null;
		setImmediate(() => proc.emit("exit", 0, null));
		return proc;
	}
	return {
		SandboxRuntimeBackend: class {
			kind = "runtime";
			checkDependencies = vi.fn().mockReturnValue({ errors: [], warnings: [] });
			setConfig = vi.fn().mockResolvedValue(undefined);
			runCommand = vi.fn().mockImplementation(() => createMockProc());
			reset = vi.fn().mockResolvedValue(undefined);
		},
		DockerSandboxBackend: class {
			kind = "docker";
			checkDependencies = vi.fn().mockReturnValue({ errors: [], warnings: [] });
			setConfig = vi.fn().mockResolvedValue(undefined);
			runCommand = vi.fn().mockImplementation(() => createMockProc());
			reset = vi.fn().mockResolvedValue(undefined);
		},
	};
});

// Dynamic import after mock is set up
const extensionModule = await import("../src/index.js");
const extensionFactory = extensionModule.default;

// ---- Tests ----

describe("extension registration", () => {
	it("registers all expected tools", () => {
		const mock = createMockPi();
		extensionFactory(mock);

		const toolNames = mock.tools.map(t => t.name);
		expect(toolNames).toContain("bash");
		expect(toolNames).toContain("bash_tasks");
		expect(toolNames).toContain("bash_logs");
		expect(toolNames).toContain("bash_kill");
		expect(toolNames).toContain("bash_wait");
		expect(toolNames).toContain("sandbox_ask");
	});

	it("registers all expected commands", () => {
		const mock = createMockPi();
		extensionFactory(mock);

		const cmdNames = mock.commands.map(c => c.name);
		expect(cmdNames).toContain("sandbox-status");
		expect(cmdNames).toContain("sandbox-enable");
		expect(cmdNames).toContain("sandbox-disable");
		expect(cmdNames).toContain("sandbox-clear");
	});

	it("registers session_start handler", () => {
		const mock = createMockPi();
		extensionFactory(mock);
		expect(getEventHandler(mock, "session_start")).toBeDefined();
	});

	it("registers session_shutdown handler", () => {
		const mock = createMockPi();
		extensionFactory(mock);
		expect(getEventHandler(mock, "session_shutdown")).toBeDefined();
	});

	it("registers tool_call interceptor", () => {
		const mock = createMockPi();
		extensionFactory(mock);
		expect(getEventHandler(mock, "tool_call")).toBeDefined();
	});
});

describe("bash_tasks tool", () => {
	it("returns 'No background tasks' when empty", async () => {
		const mock = createMockPi();
		extensionFactory(mock);
		const tool = getTool(mock, "bash_tasks");
		expect(tool).toBeDefined();

		const result = await tool!.execute();
		expect(result.content[0].text).toBe("No background tasks.");
	});
});

describe("bash_logs tool", () => {
	it("returns error for unknown task_id", async () => {
		const mock = createMockPi();
		extensionFactory(mock);
		const tool = getTool(mock, "bash_logs");
		expect(tool).toBeDefined();

		const result = await tool!.execute("tc-1", { task_id: "task-999" });
		// findTaskOrError returns result.error directly: { content: [...], details: { error: true } }
		expect(result.details?.error).toBe(true);
		expect(result.content[0].text).toContain("Task not found");
	});
});

describe("bash_kill tool", () => {
	it("returns error for unknown task_id", async () => {
		const mock = createMockPi();
		extensionFactory(mock);
		const tool = getTool(mock, "bash_kill");
		expect(tool).toBeDefined();

		const result = await tool!.execute("tc-1", { task_id: "task-999" });
		expect(result.details?.error).toBe(true);
	});
});

describe("bash_wait tool", () => {
	it("returns error for unknown task_id", async () => {
		const mock = createMockPi();
		extensionFactory(mock);
		const tool = getTool(mock, "bash_wait");
		expect(tool).toBeDefined();

		const result = await tool!.execute("tc-1", { task_id: "task-999" });
		expect(result.details?.error).toBe(true);
	});
});

describe("sandbox_ask tool", () => {
	it("returns permission denied when user selects Deny", async () => {
		const mock = createMockPi();
		const ctx = createMockContext({ selectChoice: "Deny" });
		extensionFactory(mock);
		const tool = getTool(mock, "sandbox_ask");
		expect(tool).toBeDefined();

		const result = await tool!.execute("tc-1", {
			path: "/home/staz/secret",
			operation: "read",
			scope: "directory",
		}, null, null, ctx);

		expect(result.content[0].text).toContain("Permission denied");
	});

	it("returns permission denied when user presses escape (null)", async () => {
		const mock = createMockPi();
		const ctx = createMockContext({ selectChoice: null });
		extensionFactory(mock);
		const tool = getTool(mock, "sandbox_ask");

		const result = await tool!.execute("tc-1", {
			path: "/home/staz/secret",
			operation: "read",
			scope: "directory",
		}, null, null, ctx);

		expect(result.content[0].text).toContain("Permission denied");
	});

	it("grants session permission on Allow (this session)", async () => {
		const mock = createMockPi();
		const ctx = createMockContext({ selectChoice: "Allow (this session)" });
		extensionFactory(mock);
		const tool = getTool(mock, "sandbox_ask");

		const result = await tool!.execute("tc-1", {
			path: "/home/staz",
			operation: "read",
			scope: "directory",
		}, null, null, ctx);

		expect(result.content[0].text).toContain("Permission granted");
		expect(result.content[0].text).toContain("session only");
	});

	it("uses parent directory for file scope", async () => {
		const mock = createMockPi();
		const ctx = createMockContext({ selectChoice: "Allow (this session)" });
		extensionFactory(mock);
		const tool = getTool(mock, "sandbox_ask");

		const result = await tool!.execute("tc-1", {
			path: "/home/staz/test.txt",
			operation: "write",
			scope: "file",
		}, null, null, ctx);

		// Should show parent dir in the response
		expect(result.content[0].text).toContain("/home/staz");
	});
});

describe("sandbox commands", () => {
	it("/sandbox-status shows disabled state", async () => {
		const mock = createMockPi();
		const ctx = createMockContext();
		extensionFactory(mock);
		const cmd = getCommand(mock, "sandbox-status");
		expect(cmd).toBeDefined();

		await cmd!.handler({}, ctx);
		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Sandbox: disabled"), "info");
	});

	it("/sandbox-disable notifies already disabled", async () => {
		const mock = createMockPi();
		const ctx = createMockContext();
		extensionFactory(mock);
		const cmd = getCommand(mock, "sandbox-disable");

		await cmd!.handler({}, ctx);
		expect(ctx.ui.notify).toHaveBeenCalledWith("Sandbox is already disabled", "info");
	});

	it("/sandbox-clear clears session permissions", async () => {
		const mock = createMockPi();
		const ctx = createMockContext();
		extensionFactory(mock);
		const cmd = getCommand(mock, "sandbox-clear");

		await cmd!.handler({}, ctx);
		// Session perms may have state from previous tests (module-level Sets)
		// Just verify notify was called with "Cleared" message
		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Cleared"), "success");
	});
});

describe("tool_call interceptor", () => {
	it("does not block when sandbox is disabled", async () => {
		const mock = createMockPi();
		const ctx = createMockContext();
		extensionFactory(mock);
		const handler = getEventHandler(mock, "tool_call");

		// Sandbox not initialized (session_start not called)
		const result = await handler!.handler({
			toolName: "read",
			input: { path: "/root/secret" },
		}, ctx);

		expect(result).toBeUndefined();
	});

	it("blocks read to denied path", async () => {
		const mock = createMockPi();
		const ctx = createMockContext();
		extensionFactory(mock);

		// Simulate sandbox being enabled by calling session_start with a config
		const tmpDir = "/tmp/pi-test-interceptor-" + Date.now();
		try {
			await fs.mkdir(tmpDir + "/.pi", { recursive: true });
			fsSync.writeFileSync(tmpDir + "/.pi/sandbox.json", JSON.stringify({
				network: { allowedDomains: ["npmjs.org"], deniedDomains: [] },
				filesystem: { denyRead: ["/root"], allowRead: [], allowWrite: [".", "/tmp"], denyWrite: [] },
			}));

			// Update cwd to temp dir so config is found
			ctx.cwd = tmpDir;

			// Call session_start to initialize sandbox
			const startHandler = getEventHandler(mock, "session_start");
			await startHandler!.handler({}, ctx);

			// Now test the interceptor
			const interceptor = getEventHandler(mock, "tool_call");
			const result = await interceptor!.handler({
				toolName: "read",
				input: { path: "/root/secret" },
			}, ctx);

			expect(result).toMatchObject({ block: true });
			expect((result as any).reason).toContain("denied read path");
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	});

	it("allows read outside denied paths", async () => {
		const mock = createMockPi();
		const ctx = createMockContext();
		extensionFactory(mock);
		mock.flags.set("sandbox-backend", "runtime"); // use runtime backend for path policy tests

		const tmpDir = "/tmp/pi-test-interceptor-" + Date.now();
		try {
			await fs.mkdir(tmpDir + "/.pi", { recursive: true });
			fsSync.writeFileSync(tmpDir + "/.pi/sandbox.json", JSON.stringify({
				network: { allowedDomains: ["npmjs.org"], deniedDomains: [] },
				filesystem: { denyRead: ["/root"], allowRead: [], allowWrite: [".", "/tmp"], denyWrite: [] },
			}));
			ctx.cwd = tmpDir;

			const startHandler = getEventHandler(mock, "session_start");
			await startHandler!.handler({}, ctx);

			const interceptor = getEventHandler(mock, "tool_call");
			const result = await interceptor!.handler({
				toolName: "read",
				input: { path: "/tmp/test.txt" },
			}, ctx);

			expect(result).toBeUndefined(); // not blocked
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	});

	it("blocks write to non-allowed path", async () => {
		const mock = createMockPi();
		const ctx = createMockContext();
		extensionFactory(mock);

		const tmpDir = "/tmp/pi-test-interceptor-" + Date.now();
		try {
			await fs.mkdir(tmpDir + "/.pi", { recursive: true });
			fsSync.writeFileSync(tmpDir + "/.pi/sandbox.json", JSON.stringify({
				network: { allowedDomains: ["npmjs.org"], deniedDomains: [] },
				filesystem: { denyRead: ["/root"], allowRead: [], allowWrite: [".", "/tmp"], denyWrite: [] },
			}));
			ctx.cwd = tmpDir;

			const startHandler = getEventHandler(mock, "session_start");
			await startHandler!.handler({}, ctx);

			const interceptor = getEventHandler(mock, "tool_call");
			const result = await interceptor!.handler({
				toolName: "write",
				input: { path: "/home/staz/test.txt" },
			}, ctx);

			expect(result).toMatchObject({ block: true });
			expect((result as any).reason).toContain("not in allowed write paths");
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	});

	it("allows write to cwd", async () => {
		const mock = createMockPi();
		const ctx = createMockContext();
		extensionFactory(mock);
		mock.flags.set("sandbox-backend", "runtime"); // use runtime backend for path policy tests

		const tmpDir = "/tmp/pi-test-interceptor-" + Date.now();
		try {
			await fs.mkdir(tmpDir + "/.pi", { recursive: true });
			fsSync.writeFileSync(tmpDir + "/.pi/sandbox.json", JSON.stringify({
				network: { allowedDomains: ["npmjs.org"], deniedDomains: [] },
				filesystem: { denyRead: ["/root"], allowRead: [], allowWrite: [".", "/tmp"], denyWrite: [] },
			}));
			ctx.cwd = tmpDir;

			const startHandler = getEventHandler(mock, "session_start");
			await startHandler!.handler({}, ctx);

			const interceptor = getEventHandler(mock, "tool_call");
			const result = await interceptor!.handler({
				toolName: "write",
				input: { path: join(tmpDir, "test.txt") },
			}, ctx);

			expect(result).toBeUndefined(); // not blocked
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	});
});

describe("session_start", () => {
	it("initializes sandbox when config exists", async () => {
		const mock = createMockPi();
		const ctx = createMockContext();
		extensionFactory(mock);

		const tmpDir = "/tmp/pi-test-start-" + Date.now();
		try {
			await fs.mkdir(tmpDir + "/.pi", { recursive: true });
			fsSync.writeFileSync(tmpDir + "/.pi/sandbox.json", JSON.stringify({
				network: { allowedDomains: ["npmjs.org"], deniedDomains: [] },
				filesystem: { denyRead: ["/root"], allowRead: [], allowWrite: [".", "/tmp"], denyWrite: [] },
			}));
			ctx.cwd = tmpDir;

			const handler = getEventHandler(mock, "session_start");
			await handler!.handler({}, ctx);

			expect(ctx.ui.setStatus).toHaveBeenCalledWith(
				"sandbox",
				expect.stringContaining("Sandbox"),
			);
			expect(mock.sendMessage).toHaveBeenCalledWith(
				expect.objectContaining({ steering: true }),
			);
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	});

	it("skips sandbox with --no-sandbox flag", async () => {
		const mock = createMockPi();
		const ctx = createMockContext();
		extensionFactory(mock);

		// Set flag AFTER factory (registerFlag sets default: false)
		mock.flags.set("no-sandbox", true);

		const handler = getEventHandler(mock, "session_start");
		await handler!.handler({}, ctx);

		expect(ctx.ui.notify).toHaveBeenCalledWith("Sandbox disabled via --no-sandbox", "warning");
	});
});

describe("bash tool — empty output", () => {
	it("returns non-empty text when foreground command produces no output", async () => {
		const mock = createMockPi();
		mock.exec = vi.fn().mockResolvedValue({ code: 0, stdout: "", stderr: "" });
		extensionFactory(mock);
		const tool = getTool(mock, "bash");
		expect(tool).toBeDefined();

		const result = await tool!.execute("tc-1", { command: "true" }, null, null, createMockContext());
		expect(result.content[0].text).not.toBe("");
	});
});

describe("bash_logs — status", () => {
	it("shows 'done (exit -1, signal gone)' when exitCode is null but PID is dead", async () => {
		const mock = createMockPi();
		extensionFactory(mock);
		const tool = getTool(mock, "bash_logs");
		expect(tool).toBeDefined();

		const outputFile = join(process.cwd(), ".test-output.log");
		await fs.writeFile(outputFile, "");

		const { tasks, lastLogPosition } = await import("../src/state");
		tasks.set("task-999", {
			id: "task-999",
			command: "sleep 120",
			pid: 999999,
			startedAt: Date.now(),
			exitCode: null,
			signal: null,
			outputFile,
			notified: false,
			notifyTimer: null,
			process: null,
			stream: null,
		});
		lastLogPosition.set("task-999", 0);

		const result = await tool!.execute("tc-1", { task_id: "task-999" }, null);
		expect(result.content[0].text).toContain("done (exit -1, signal gone)");
		expect(result.content[0].text).not.toContain("running");

		tasks.delete("task-999");
		lastLogPosition.delete("task-999");
		await fs.rm(outputFile, { force: true });
	});
});
