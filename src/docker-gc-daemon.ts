#!/usr/bin/env node
// Docker garbage collector daemon.
// Listens on a Unix socket; pi instances connect to keep it alive.
// Cleans up stale pi-sandbox-* containers periodically.
// Exits when no clients connected for 60s.

import { createServer, type Socket } from "node:net";
import { execSync } from "node:child_process";
import { mkdirSync, unlinkSync, existsSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import os from "node:os";

const RUN_DIR = join(os.homedir(), ".pi", "agent", "run");
const SOCKET_PATH = join(RUN_DIR, "docker-gc.sock");
const LOG_FILE = join(os.homedir(), ".pi", "agent", "logs", "docker-gc.log");
const CLEANUP_INTERVAL_MS = 10_000;
const SHUTDOWN_GRACE_MS = 5_000;

function log(msg: string): void {
	try {
		mkdirSync(join(os.homedir(), ".pi", "agent", "logs"), { recursive: true });
		appendFileSync(LOG_FILE, `[${new Date().toISOString()}] gc> ${msg}\n`);
	} catch {}
}

function cleanupStaleContainers(): void {
	try {
		const output = execSync(
			"docker ps -a --filter 'name=pi-sandbox-' --format '{{.Names}} {{.Labels}}'",
			{ stdio: "pipe", encoding: "utf-8", timeout: 10000 },
		).trim();
		if (!output) return;

		for (const line of output.split("\n")) {
			const match = line.match(/pi-sandbox-(\d+)-/);
			if (!match) continue;
			const pid = parseInt(match[1], 10);
			const name = line.split(" ")[0];
			try {
				process.kill(pid, 0);
			} catch {
				log(`removing stale container ${name} (PID ${pid} dead)`);
				try {
					execSync(`docker rm -f ${name}`, { stdio: "pipe", timeout: 10000 });
				} catch {}
			}
		}
	} catch {}
}

function main(): void {
	mkdirSync(RUN_DIR, { recursive: true });
	if (existsSync(SOCKET_PATH)) {
		try { unlinkSync(SOCKET_PATH); } catch {}
	}

	let clientCount = 0;
	let shutdownTimer: ReturnType<typeof setTimeout> | null = null;
	let cleanupTimer: ReturnType<typeof setInterval> | null = null;

	const scheduleShutdown = () => {
		if (shutdownTimer) return; // already scheduled
		shutdownTimer = setTimeout(() => {
			shutdownTimer = null;
			log("last client gone, shutting down in grace period");
			shutdown();
		}, SHUTDOWN_GRACE_MS);
	};

	const cancelShutdown = () => {
		if (shutdownTimer) {
			clearTimeout(shutdownTimer);
			shutdownTimer = null;
		}
	};

	const shutdown = () => {
		if (cleanupTimer) clearInterval(cleanupTimer);
		if (shutdownTimer) { clearTimeout(shutdownTimer); shutdownTimer = null; }
		server.close(() => {
			try { unlinkSync(SOCKET_PATH); } catch {}
			process.exit(0);
		});
	};

	const server = createServer((socket: Socket) => {
		cancelShutdown();
		clientCount++;
		log(`client connected (${clientCount} total)`);

		socket.on("end", () => {
			clientCount = Math.max(0, clientCount - 1);
			log(`client disconnected (${clientCount} remaining)`);
			if (clientCount <= 0) scheduleShutdown();
		});
		socket.on("error", () => {});
	});

	server.on("listening", () => {
		log(`listening on ${SOCKET_PATH}`);
		cleanupStaleContainers();
		cleanupTimer = setInterval(cleanupStaleContainers, CLEANUP_INTERVAL_MS);
	});

	server.on("error", (err) => {
		log(`server error: ${err.message}`);
	});

	server.listen(SOCKET_PATH);
}

main();
