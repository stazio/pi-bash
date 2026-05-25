import type { ChildProcess } from "node:child_process";
import { createWriteStream } from "node:fs";
import type { SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import type { SandboxBackend } from "./sandbox-backend";
import type { DockerFileProxy } from "./handlers/docker-file-proxy";

export const MAX_LINES = 2000;
export const MAX_BYTES = 50 * 1024; // 50KB
export const MAX_WAIT_MS = 15_000;

export interface BackgroundTask {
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

// Mutable module-level state in a single object so cross-module mutation works.
// ES module `export let` bindings are read-only getters in importing modules,
// so we use a mutable container instead.
export const app = {
	sandboxEnabled: false as boolean,
	sandboxFailed: false as boolean, // true when sandbox was requested but init failed
	sandboxBackend: null as SandboxBackend | null,
	currentSandboxConfig: null as SandboxRuntimeConfig | null,
	dockerFileProxy: null as DockerFileProxy | null,
	dockerSyncFailures: new Set<string>(), // paths that failed to sync back to container
	taskIdCounter: 0,
};

// Collections (mutable by reference)
export const tasks = new Map<string, BackgroundTask>();
export const lastLogPosition = new Map<string, number>();
export const dismissedIds = new Set<string>();
export const sessionPermissions = {
	allowRead: new Set<string>(),
	allowWrite: new Set<string>(),
};

// Convenience accessors (read-only aliases for `app` scalar fields)
export function setSandboxEnabled(v: boolean) { app.sandboxEnabled = v; }
export function getSandboxEnabled() { return app.sandboxEnabled; }
export function setSandboxBackend(v: SandboxBackend | null) { app.sandboxBackend = v; }
export function getSandboxBackend() { return app.sandboxBackend; }
export function setCurrentSandboxConfig(v: SandboxRuntimeConfig | null) { app.currentSandboxConfig = v; }
export function getCurrentSandboxConfig() { return app.currentSandboxConfig; }
export function getTaskIdCounter() { return app.taskIdCounter; }
export function setTaskIdCounter(v: number) { app.taskIdCounter = v; }

export function nextId(): string {
	app.taskIdCounter++;
	return `task-${app.taskIdCounter}`;
}

export function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0); // signal 0 = check existence
		return true;
	} catch {
		return false;
	}
}
