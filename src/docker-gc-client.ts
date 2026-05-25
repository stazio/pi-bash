import { connect, type Socket } from "node:net";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import os from "node:os";

const RUN_DIR = join(os.homedir(), ".pi", "agent", "run");
const SOCKET_PATH = join(RUN_DIR, "docker-gc.sock");

// Path to the daemon script (same directory as this file)
const __dirname = dirname(fileURLToPath(import.meta.url));
const DAEMON_SCRIPT = join(__dirname, "docker-gc-daemon.ts");

let gcStartAttempted = false;
let gcSocket: Socket | null = null;

/**
 * Check if the GC daemon is alive by connecting to its socket.
 */
export function pingGarbageCollector(): boolean {
	if (!existsSync(SOCKET_PATH)) return false;
	try {
		const s = connect(SOCKET_PATH);
		s.on("error", () => {});
		s.destroy();
		return true;
	} catch {
		return false;
	}
}

/**
 * Ensure the GC daemon is running. Spawns it if not.
 *
 * Race safety: two pi instances may both try to spawn. Only one succeeds
 * in binding the socket; the other's daemon exits on bind error. The loser
 * then connects as a client to the winner's daemon.
 */
export function ensureGarbageCollector(): void {
	if (gcStartAttempted) return;
	gcStartAttempted = true;

	// Try to connect to existing daemon
	if (tryConnect()) return;

	// No daemon running — spawn one
	const gc = spawn("npx", ["tsx", DAEMON_SCRIPT], {
		stdio: "ignore",
		detached: true,
		uid: process.getuid?.(),
		gid: process.getgid?.(),
	});
	gc.unref();

	// Give the daemon time to bind the socket, then connect as a client
	setTimeout(() => {
		if (!tryConnect()) {
			// Daemon didn't start (tsx missing, bind race, etc.)
			// Next pi instance will retry.
		}
	}, 1500);
}

/**
 * Try to connect to the GC daemon. Returns true on success (socket kept alive).
 */
function tryConnect(): boolean {
	if (!existsSync(SOCKET_PATH)) return false;
	try {
		const s = connect(SOCKET_PATH);
		s.on("error", () => {
			if (gcSocket === s) gcSocket = null;
		});
		gcSocket = s;
		return true;
	} catch {
		return false;
	}
}
