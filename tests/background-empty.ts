import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "node:events";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Mock spawn to emit exit immediately with empty output
// Configurable per-test via setMockExitCode() and setMockDelayExit()
let mockExitCode = 0;
let mockDelayExitMs = 0; // 0 = immediate, >0 = delay (useful for timeout tests)

// Mock stream: EventEmitter that emits "finish" when end() is called
const mockStream = new EventEmitter() as EventEmitter & { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> };
mockStream.write = vi.fn();
mockStream.end = vi.fn(function (this: EventEmitter) {
	setImmediate(() => this.emit("finish"));
});
const mockProc = {
	pid: 99999,
	stdout: { pipe: vi.fn(), on: vi.fn(), unpipe: vi.fn() },
	stderr: { pipe: vi.fn(), on: vi.fn(), unpipe: vi.fn() },
	on: vi.fn((event: string, cb: (...args: any[]) => void) => {
		if (event === "exit") {
			if (mockDelayExitMs > 0) {
				setTimeout(() => cb(mockExitCode, null), mockDelayExitMs);
			} else {
				setImmediate(() => cb(mockExitCode, null));
			}
		}
		return mockProc;
	}),
	once: vi.fn((event: string, cb: (...args: any[]) => void) => {
		if (event === "exit") {
			if (mockDelayExitMs > 0) {
				setTimeout(() => cb(mockExitCode, null), mockDelayExitMs);
			} else {
				setImmediate(() => cb(mockExitCode, null));
			}
		}
		return mockProc;
	}),
};

function setMockExitCode(code: number) { mockExitCode = code; }
function setMockDelayExit(ms: number) { mockDelayExitMs = ms; }

vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	return { ...actual, spawn: vi.fn(() => mockProc) };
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

// Mock sandbox-runtime before importing extension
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

// Now import the extension (with mocks active)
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

function createMockContext() {
	return {
		ui: {
			notify: vi.fn(),
			setStatus: vi.fn(),
			select: vi.fn(),
			theme: { fg: vi.fn((_, t: string) => t), bold: vi.fn((t: string) => t) },
		},
		cwd: "/test/cwd",
		sessionManager: { getBranch: vi.fn() },
	};
}

describe("bash tool — background", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		setMockExitCode(0);
		setMockDelayExit(0);
	});

	it("returns non-empty text when background command completes with no output", async () => {
		const mock = createMockPi();
		extensionModule.default(mock as unknown as ExtensionAPI);
		const tool = getTool(mock, "bash");
		expect(tool).toBeDefined();

		const result = await tool!.execute("tc-1", { command: "true", timeout: 5 }, null, null, createMockContext());
		expect(result.content[0].text).not.toBe("");
	});

	it("shows exit code in text for non-zero exit (background inline completion)", async () => {
		setMockExitCode(42);
		const mock = createMockPi();
		extensionModule.default(mock as unknown as ExtensionAPI);
		const tool = getTool(mock, "bash");
		expect(tool).toBeDefined();

		const result = await tool!.execute("tc-1", { command: "exit 42", timeout: 5 }, null, null, createMockContext());
		expect(result.content[0].text).toContain("exit code: 42");
	});

	it("does not show exit code for zero exit (background inline completion)", async () => {
		setMockExitCode(0);
		const mock = createMockPi();
		extensionModule.default(mock as unknown as ExtensionAPI);
		const tool = getTool(mock, "bash");
		expect(tool).toBeDefined();

		const result = await tool!.execute("tc-1", { command: "true", timeout: 5 }, null, null, createMockContext());
		expect(result.content[0].text).not.toContain("exit code");
	});
});
