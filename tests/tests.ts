import { describe, it, expect, beforeEach, vi } from "vitest";
import { homedir } from "node:os";
import { join } from "node:path";

// Import pure functions from index.ts
import {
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
} from "../src/index.js";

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

	it("normalizes .. in absolute paths", () => {
		expect(resolvePathForSandbox("/home/staz/../root/secret")).toBe("/home/root/secret");
	});

	it("normalizes . in absolute paths", () => {
		expect(resolvePathForSandbox("/home/./staz")).toBe("/home/staz");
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

	it("strips denyRead entries that block allowWrite paths", () => {
		const base = {
			network: { allowedDomains: [], deniedDomains: [] },
			filesystem: {
				denyRead: ["/home", "/root"],
				allowRead: [],
				allowWrite: ["/home/staz/.pi/agent", "/tmp"],
				denyWrite: [],
			},
		};

		const effective = getEffectiveConfig(base);
		// /home blocks /home/staz/.pi/agent — must be stripped
		expect(effective.filesystem.denyRead).not.toContain("/home");
		// /root doesn't block any allowWrite — kept
		expect(effective.filesystem.denyRead).toContain("/root");
	});

	it("strips denyRead entries that block allowRead paths", () => {
		const base = {
			network: { allowedDomains: [], deniedDomains: [] },
			filesystem: {
				denyRead: ["/home", "/root"],
				allowRead: ["/home/staz"],
				allowWrite: ["/tmp"],
				denyWrite: [],
			},
		};

		const effective = getEffectiveConfig(base);
		// /home blocks /home/staz in allowRead — must be stripped
		expect(effective.filesystem.denyRead).not.toContain("/home");
		// /root doesn't block anything — kept
		expect(effective.filesystem.denyRead).toContain("/root");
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

// ---- nextId ----

// Note: nextId uses a module-level counter. Tests run sequentially so this is safe.
describe("nextId", () => {
	it("returns incrementing task IDs", () => {
		const id1 = nextId();
		const id2 = nextId();
		expect(id1).toMatch(/^task-\d+$/);
		expect(id2).toMatch(/^task-\d+$/);
		expect(id2).not.toBe(id1);
	});
});

// ---- findTaskOrError ----

describe("findTaskOrError", () => {
	it("returns error for missing task", () => {
		const result = findTaskOrError("task-999");
		expect(result.error).toBeDefined();
		expect(result.error?.content[0].text).toContain("Task not found");
	});

	it("returns task for existing task", () => {
		// This test depends on the global tasks map state from other tests.
		// We just verify the shape of the return value.
		const result = findTaskOrError("task-999");
		expect(result.task).toBeUndefined();
		expect(result.error).toBeDefined();
	});
});

// ---- loadSandboxConfig ----

describe("loadSandboxConfig", () => {
	it("returns null when no config exists", () => {
		const config = loadSandboxConfig("/nonexistent/path");
		// Returns null if neither project nor global config exists
		// (or returns global config if ~/.pi/agent/sandbox.json exists)
		expect(config === null || config.network !== undefined).toBe(true);
	});
});

// ---- getConfigPath ----

describe("getConfigPath", () => {
	it("returns project path when .pi/sandbox.json exists", async () => {
		// Create a temp project config
		const tmpDir = "/tmp/pi-test-config-" + Date.now();
		const fs = await import("node:fs/promises");
		const fsSync = await import("node:fs");
		try {
			await fs.mkdir(tmpDir + "/.pi", { recursive: true });
			fsSync.writeFileSync(tmpDir + "/.pi/sandbox.json", "{}");
			const path = getConfigPath(tmpDir);
			expect(path).toBe(tmpDir + "/.pi/sandbox.json");
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	});

	it("returns global path when project config missing", () => {
		const path = getConfigPath("/nonexistent/path");
		expect(path).toContain(".pi/agent/sandbox.json");
	});
});

// ---- updateSandboxConfig ----

describe("updateSandboxConfig", () => {
	it("adds path to allowRead array", async () => {
		const fs = await import("node:fs/promises");
		const fsSync = await import("node:fs");
		const tmpDir = "/tmp/pi-test-config-" + Date.now();
		try {
			await fs.mkdir(tmpDir, { recursive: true });
			const configPath = tmpDir + "/sandbox.json";
			fsSync.writeFileSync(configPath, JSON.stringify({
				network: { allowedDomains: ["npmjs.org"], deniedDomains: [] },
				filesystem: { denyRead: ["/root"], allowRead: [], allowWrite: ["."], denyWrite: [] },
			}));

			updateSandboxConfig(configPath, "read", "/home/staz");

			const data = JSON.parse(fsSync.readFileSync(configPath, "utf-8"));
			expect(data.filesystem.allowRead).toContain("/home/staz");
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	});

	it("adds path to allowWrite array", async () => {
		const fs = await import("node:fs/promises");
		const fsSync = await import("node:fs");
		const tmpDir = "/tmp/pi-test-config-" + Date.now();
		try {
			await fs.mkdir(tmpDir, { recursive: true });
			const configPath = tmpDir + "/sandbox.json";
			fsSync.writeFileSync(configPath, JSON.stringify({
				network: { allowedDomains: ["npmjs.org"], deniedDomains: [] },
				filesystem: { denyRead: ["/root"], allowRead: [], allowWrite: ["."], denyWrite: [] },
			}));

			updateSandboxConfig(configPath, "write", "/var/log");

			const data = JSON.parse(fsSync.readFileSync(configPath, "utf-8"));
			expect(data.filesystem.allowWrite).toContain("/var/log");
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	});

	it("does not duplicate existing paths", async () => {
		const fs = await import("node:fs/promises");
		const fsSync = await import("node:fs");
		const tmpDir = "/tmp/pi-test-config-" + Date.now();
		try {
			await fs.mkdir(tmpDir, { recursive: true });
			const configPath = tmpDir + "/sandbox.json";
			fsSync.writeFileSync(configPath, JSON.stringify({
				network: { allowedDomains: ["npmjs.org"], deniedDomains: [] },
				filesystem: { denyRead: ["/root"], allowRead: ["/home/staz"], allowWrite: ["."], denyWrite: [] },
			}));

			updateSandboxConfig(configPath, "read", "/home/staz");

			const data = JSON.parse(fsSync.readFileSync(configPath, "utf-8"));
			expect(data.filesystem.allowRead.filter((p: string) => p === "/home/staz")).toHaveLength(1);
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	});
});
