import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { BackgroundTask } from "../src/state";
import { tasks } from "../src/state";

const mockStream = {
	write: vi.fn(),
	end: vi.fn(),
	on: vi.fn(),
};

vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	return { ...actual, spawn: vi.fn() };
});
vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		readFile: vi.fn().mockResolvedValue(""),
		mkdtemp: vi.fn().mockResolvedValue("/tmp/pi-bash-test"),
		rm: vi.fn().mockResolvedValue(undefined),
	};
});
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return { ...actual, createWriteStream: vi.fn(() => mockStream) };
});

vi.mock("@anthropic-ai/sandbox-runtime", () => ({
	SandboxManager: {
		initialized: false,
		allowAll: false,
		initialize: vi.fn(),
		updateConfig: vi.fn(),
		reset: vi.fn(),
		wrapWithSandbox: vi.fn().mockImplementation((cmd: string) => cmd),
	},
}));

const extensionModule = await import("../src/index.js");

interface MockTool {
	name: string;
	execute: (...args: any[]) => any;
}

interface MockPi {
	tools: MockTool[];
	commands: any[];
	eventHandlers: any[];
	flags: Map<string, any>;
	entries: Map<string, any>;
	exec: ReturnType<typeof vi.fn>;
	appendEntry: ReturnType<typeof vi.fn>;
	getFlag: ReturnType<typeof vi.fn>;
	registerTool: ReturnType<typeof vi.fn>;
	registerCommand: ReturnType<typeof vi.fn>;
	on: ReturnType<typeof vi.fn>;
	registerFlag: ReturnType<typeof vi.fn>;
}

function createMockPi(): MockPi {
	const mock: MockPi = {
		tools: [],
		commands: [],
		eventHandlers: [],
		flags: new Map(),
		entries: new Map(),
		exec: vi.fn(),
		appendEntry: vi.fn((type: string, data: any) => mock.entries.set(type, data)),
		getFlag: vi.fn((name: string) => mock.flags.get(name)),
		registerTool: vi.fn((tool: MockTool) => mock.tools.push(tool)),
		registerCommand: vi.fn(),
		on: vi.fn((event: string, handler: any) => mock.eventHandlers.push({ event, handler })),
		registerFlag: vi.fn((name: string, opts: any) => mock.flags.set(name, opts.default)),
	};
	return mock;
}

function getTool(mock: MockPi, name: string) {
	return mock.tools.find((t) => t.name === name);
}

describe("bash_wait", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		tasks.clear();
	});

	it('returns "Completed" when process already exited before bash_wait', async () => {
		const task: BackgroundTask = {
			id: "task-1",
			command: "exit 42",
			pid: 77777,
			startedAt: Date.now(),
			exitCode: 42,
			signal: null,
			outputFile: "/tmp/output.log",
			notified: false,
			notifyTimer: null,
			process: null,
			stream: null,
		};
		tasks.set("task-1", task);

		const mock = createMockPi();
		extensionModule.default(mock as unknown as ExtensionAPI);
		const tool = getTool(mock, "bash_wait");
		expect(tool).toBeDefined();

		const result = await tool!.execute("tc-1", { task_id: "task-1" }, null);
		expect(result.content[0].text).toContain("Completed");
		expect(result.content[0].text).toContain("exit 42");
	});

	it('returns "Still running" when aborted via signal (polling path, no process ref)', async () => {
		// Post-reload: no process ref, use current process PID (always alive)
		const task: BackgroundTask = {
			id: "task-3",
			command: "sleep 120",
			pid: process.pid, // always alive
			startedAt: Date.now(),
			exitCode: null,
			signal: null,
			outputFile: "/tmp/output.log",
			notified: false,
			notifyTimer: null,
			process: null,
			stream: null,
		};
		tasks.set("task-3", task);

		const mock = createMockPi();
		extensionModule.default(mock as unknown as ExtensionAPI);
		const tool = getTool(mock, "bash_wait");

		const abortController = new AbortController();
		setTimeout(() => abortController.abort(), 200);

		const result = await tool!.execute("tc-1", { task_id: "task-3" }, abortController.signal);
		expect(result.content[0].text).toContain("Still running");
		expect(result.content[0].text).not.toContain("Completed");
	});
});
