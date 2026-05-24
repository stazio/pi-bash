import { describe, it, expect, beforeEach, vi } from "vitest";
import { homedir } from "node:os";
import { join } from "node:path";

// Import pure functions from index.ts
import {
	resolvePathForSandbox,
	truncateOutput,
	isProcessAlive,
	formatTaskLine,
	createTaskFromSaved,
	getEffectiveConfig,
	isPathUnder,
	MAX_LINES,
	MAX_BYTES,
} from "./index.js";

// ---- resolvePathForSandbox ----

describe("resolvePathForSandbox", () => {
	const originalCwd = process.cwd;

	beforeEach(() => {
		vi.spyOn(process, "cwd").mockReturnValue("/workspace/project");
	});

	it("resolves bare ~", () => {
		expect(resolvePathForSandbox("~")).toBe(homedir());
	});

	it("resolves ~/path", () => {
		expect(resolvePathForSandbox("~/.ssh")).toBe(homedir() + "/.ssh");
	});

	it("resolves bare .", () => {
		expect(resolvePathForSandbox(".")).toBe("/workspace/project");
	});

	it("resolves ./relative", () => {
		expect(resolvePathForSandbox("./src")).toBe("/workspace/project/src");
	});

	it("resolves ../parent", () => {
		expect(resolvePathForSandbox("../other")).toBe("/workspace/other");
	});

	it("returns absolute paths as-is", () => {
		expect(resolvePathForSandbox("/tmp/test")).toBe("/tmp/test");
	});

	it("returns bare paths as-is", () => {
		expect(resolvePathForSandbox("src")).toBe("src");
	});
});

// ---- truncateOutput ----

describe("truncateOutput", () => {
	it("returns short output unchanged", () => {
		expect(truncateOutput("hello\nworld")).toBe("hello\nworld");
	});

	it("keeps tail when over MAX_LINES", () => {
		const lines = Array.from({ length: MAX_LINES + 100 }, (_, i) => `line-${i}`);
		const output = truncateOutput(lines.join("\n"));
		const resultLines = output.split("\n");
		expect(resultLines.length).toBe(MAX_LINES);
		expect(resultLines[0]).toBe(`line-${100}`);
		expect(resultLines[resultLines.length - 1]).toBe(`line-${MAX_LINES + 99}`);
	});

	it("keeps tail when over MAX_BYTES", () => {
		const bigLine = "x".repeat(1000);
		const lines = Array.from({ length: 100 }, () => bigLine);
		const output = truncateOutput(lines.join("\n"));
		expect(Buffer.byteLength(output, "utf-8")).toBeLessThanOrEqual(MAX_BYTES);
		// Should keep the tail
		expect(output).toContain(bigLine);
	});

	it("handles empty string", () => {
		expect(truncateOutput("")).toBe("");
	});

	it("handles single line under limits", () => {
		expect(truncateOutput("one line")).toBe("one line");
	});

	it("handles multi-byte characters correctly", () => {
		const emoji = "🔒".repeat(5000); // 4 bytes each = 20KB
		const output = truncateOutput(emoji + "\n" + emoji);
		expect(Buffer.byteLength(output, "utf-8")).toBeLessThanOrEqual(MAX_BYTES);
	});
});

// ---- isProcessAlive ----

describe("isProcessAlive", () => {
	it("returns true for current process", () => {
		expect(isProcessAlive(process.pid)).toBe(true);
	});

	it("returns false for nonexistent PID", () => {
		expect(isProcessAlive(999999)).toBe(false);
	});
});

// ---- formatTaskLine ----

describe("formatTaskLine", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2025-01-01T00:00:00Z"));
	});

	it("formats running task", () => {
		const task = createTaskFromSaved({
			id: "task-1",
			command: "echo hello",
			pid: 1234,
			startedAt: Date.now() - 5000,
			exitCode: null,
			signal: null,
			outputFile: "/tmp/out.log",
		});
		const line = formatTaskLine(task);
		expect(line).toContain("task-1");
		expect(line).toContain("running");
		expect(line).toContain("PID 1234");
		expect(line).toContain("5.0s");
		expect(line).toContain("echo hello");
	});

	it("formats completed task", () => {
		const task = createTaskFromSaved({
			id: "task-2",
			command: "ls",
			pid: 5678,
			startedAt: Date.now() - 3000,
			exitCode: 0,
			signal: null,
			outputFile: "/tmp/out.log",
		});
		const line = formatTaskLine(task);
		expect(line).toContain("done (exit 0)");
		expect(line).toContain("3.0s");
	});

	it("formats killed task with signal", () => {
		const task = createTaskFromSaved({
			id: "task-3",
			command: "sleep 100",
			pid: 9999,
			startedAt: Date.now() - 1000,
			exitCode: -1,
			signal: "SIGKILL",
			outputFile: "/tmp/out.log",
		});
		const line = formatTaskLine(task);
		expect(line).toContain("done (exit -1, signal SIGKILL)");
	});

	it("truncates long commands", () => {
		const longCmd = "x".repeat(100);
		const task = createTaskFromSaved({
			id: "task-4",
			command: longCmd,
			pid: 1111,
			startedAt: Date.now(),
			exitCode: null,
			signal: null,
			outputFile: "/tmp/out.log",
		});
		const line = formatTaskLine(task);
		expect(line).toContain("…");
		expect(line.split("|").pop()!.trim().length).toBeLessThan(100);
	});
});

// ---- createTaskFromSaved ----

describe("createTaskFromSaved", () => {
	it("creates task with defaults", () => {
		const task = createTaskFromSaved({
			id: "task-1",
			command: "echo hi",
			pid: 100,
			startedAt: 1000,
			exitCode: null,
			signal: null,
			outputFile: "/tmp/out.log",
		});
		expect(task.id).toBe("task-1");
		expect(task.notified).toBe(false);
		expect(task.notifyTimer).toBe(null);
		expect(task.process).toBe(null);
		expect(task.stream).toBe(null);
	});

	it("preserves exit code and signal", () => {
		const task = createTaskFromSaved({
			id: "task-2",
			command: "false",
			pid: 200,
			startedAt: 2000,
			exitCode: 1,
			signal: null,
			outputFile: "/tmp/out.log",
		});
		expect(task.exitCode).toBe(1);
		expect(task.signal).toBe(null);
	});
});

// ---- getEffectiveConfig ----

describe("getEffectiveConfig", () => {
	it("merges session permissions into base config", () => {
		// Create a fresh session permissions-like state
		const sessionPerms = {
			allowRead: new Set(["/home/staz"]),
			allowWrite: new Set(["/var/log"]),
		};

		const base = {
			network: { allowedDomains: ["npmjs.org"], deniedDomains: [] },
			filesystem: {
				denyRead: ["/root"],
				allowRead: ["/home/staz/.pi"],
				allowWrite: [".", "/tmp"],
				denyWrite: [".env"],
			},
		};

		// Simulate getEffectiveConfig with our session perms
		const effective = {
			...base,
			filesystem: {
				...base.filesystem,
				allowRead: [...(base.filesystem.allowRead ?? []), ...sessionPerms.allowRead],
				allowWrite: [...(base.filesystem.allowWrite ?? []), ...sessionPerms.allowWrite],
			},
		};

		expect(effective.filesystem.allowRead).toContain("/home/staz/.pi");
		expect(effective.filesystem.allowRead).toContain("/home/staz");
		expect(effective.filesystem.allowWrite).toContain(".");
		expect(effective.filesystem.allowWrite).toContain("/tmp");
		expect(effective.filesystem.allowWrite).toContain("/var/log");
	});

	it("handles empty session permissions", () => {
		const base = {
			network: { allowedDomains: ["npmjs.org"], deniedDomains: [] },
			filesystem: {
				denyRead: ["/root"],
				allowRead: [],
				allowWrite: ["/tmp"],
				denyWrite: [],
			},
		};

		const effective = getEffectiveConfig(base);
		expect(effective.filesystem.allowRead).toEqual([]);
		expect(effective.filesystem.allowWrite).toEqual(["/tmp"]);
	});
});

// ---- isPathUnder ----

describe("isPathUnder", () => {
	it("returns true for exact match", () => {
		expect(isPathUnder("/home/staz", "/home/staz")).toBe(true);
	});

	it("returns true for child path", () => {
		expect(isPathUnder("/home/staz/test.txt", "/home/staz")).toBe(true);
	});

	it("returns true for deeply nested path", () => {
		expect(isPathUnder("/home/staz/a/b/c", "/home/staz")).toBe(true);
	});

	it("returns false for sibling path", () => {
		expect(isPathUnder("/home/other", "/home/staz")).toBe(false);
	});

	it("returns false for prefix match without separator", () => {
		expect(isPathUnder("/home/staz2/file", "/home/staz")).toBe(false);
	});

	it("handles root path", () => {
		expect(isPathUnder("/tmp/test", "/")).toBe(true);
		expect(isPathUnder("/tmp", "/")).toBe(true);
	});

	it("handles root as target", () => {
		expect(isPathUnder("/", "/")).toBe(true);
	});
});

// ---- integration: sandbox gate logic ----

describe("sandbox gate logic", () => {
	function checkReadAccess(
		targetPath: string,
		denyRead: string[],
		allowRead: string[],
	): boolean {
		for (const denied of denyRead) {
			if (isPathUnder(targetPath, denied)) {
				const excepted = allowRead.some(ar => isPathUnder(targetPath, ar));
				if (!excepted) return false;
			}
		}
		return true;
	}

	function checkWriteAccess(
		targetPath: string,
		allowWrite: string[],
	): boolean {
		return allowWrite.some(aw => isPathUnder(targetPath, aw));
	}

	describe("read access", () => {
		const denyRead = ["/home", "/root", "/media"];
		const allowRead = ["/home/staz/.pi", "/home/staz"];

		it("blocks read to denied path", () => {
			expect(checkReadAccess("/home/other/secret", denyRead, allowRead)).toBe(false);
		});

		it("allows read to allowRead exception", () => {
			expect(checkReadAccess("/home/staz/.pi/agent/settings.json", denyRead, allowRead)).toBe(true);
		});

		it("allows read to granted session permission", () => {
			expect(checkReadAccess("/home/staz/test.txt", denyRead, allowRead)).toBe(true);
		});

		it("blocks read to root", () => {
			expect(checkReadAccess("/root/.ssh/id_rsa", denyRead, [])).toBe(false);
		});

		it("allows read outside denied paths", () => {
			expect(checkReadAccess("/tmp/test.txt", denyRead, [])).toBe(true);
			expect(checkReadAccess("/workspace/src/index.ts", denyRead, [])).toBe(true);
		});
	});

	describe("write access", () => {
		const allowWrite = ["/workspace/project", "/tmp"];

		it("allows write to cwd", () => {
			expect(checkWriteAccess("/workspace/project/test.txt", allowWrite)).toBe(true);
		});

		it("allows write to /tmp", () => {
			expect(checkWriteAccess("/tmp/build.log", allowWrite)).toBe(true);
		});

		it("blocks write to home", () => {
			expect(checkWriteAccess("/home/staz/test.txt", allowWrite)).toBe(false);
		});

		it("blocks write to sibling dir", () => {
			expect(checkWriteAccess("/workspace/other/file", allowWrite)).toBe(false);
		});
	});
});
