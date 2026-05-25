#!/usr/bin/env node
// Docker garbage collector daemon.
// Protocol: client connects, sends container name on first line.
// Daemon tracks active containers; cleanup only removes untracked ones.
// Exits 5s after last client disconnects.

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

// Containers registered by connected clients — never removed.
const activeContainers = new Set<string>();

function cleanupStaleContainers(): void {
	try {
		const output = execSync(
			"docker ps -a --filter 'name=pi-sandbox-' --format '{{.Names}}'",
			{ stdio: "pipe", encoding: "utf-8", timeout: 10000 },
		).trim();
		if (!output) return;

		for (const name of output.split("\n")) {
			const trimmed = name.trim();
			if (!trimmed) continue;
			if (activeContainers.has(trimmed)) {
				log(`keeping active container ${trimmed}`);
				continue;
			}
			log(`removing stale container ${trimmed} (active: ${JSON.stringify([...activeContainers])})`);
			try {
				execSync(`docker rm -f ${trimmed}`, { stdio: "pipe", timeout: 10000 });
			} catch {}
		}
	} catch {}
}

function main(): void {
	mkdirSync(RUN_DIR, { recursive: true });
	// Remove stale socket (previous daemon may not have cleaned up)
	try {
		unlinkSync(SOCKET_PATH);
	} catch {
		// doesn't exist yet, that's fine
	}
	// Also try connecting to see if another daemon is already listening
	try {
		const { connect } = require("node:net");
		const s = connect(SOCKET_PATH);
		s.on("error", () => {});
		s.destroy();
		// Another daemon is running — exit
		process.exit(0);
	} catch {
		// No existing daemon, proceed
	}

	let clientCount = 0;
	let shutdownTimer: ReturnType<typeof setTimeout> | null = null;
	let cleanupTimer: ReturnType<typeof setInterval> | null = null;

	const scheduleShutdown = () => {
		if (shutdownTimer) return;
		shutdownTimer = setTimeout(() => {
			shutdownTimer = null;
			log("last client gone, shutting down after grace");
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
		try { unlinkSync(SOCKET_PATH); } catch {}
		server.close(() => {
			process.exit(0);
		});
		// Force exit if close hangs
		setTimeout(() => process.exit(0), 1000);
	};

	const server = createServer((socket: Socket) => {
		cancelShutdown();
		clientCount++;
		log(`client connected (${clientCount} total)`);

		// Per-socket: track which container name this client registered
		let registeredName: string | null = null;

		socket.setEncoding("utf8");
		socket.on("data", (chunk: string) => {
			log(`data received: ${JSON.stringify(chunk)}`);
			if (registeredName) return;
			const name = chunk.replace(/\s+/g, "").trim();
			if (name) {
				registeredName = name;
				activeContainers.add(name);
				log(`registered container ${name} (${activeContainers.size} active)`);
			}
		});

		socket.on("end", () => {
			if (registeredName) {
				activeContainers.delete(registeredName);
				log(`unregistered container ${registeredName} (${activeContainers.size} active)`);
			}
			clientCount = Math.max(0, clientCount - 1);
			log(`client disconnected (${clientCount} remaining)`);
			if (clientCount <= 0) scheduleShutdown();
		});
		socket.on("error", () => {});
	});

	server.on("listening", () => {
		log(`listening on ${SOCKET_PATH}`);
		// Don't clean on startup — clients haven't registered yet.
		// First cleanup runs after CLEANUP_INTERVAL_MS.
		cleanupTimer = setInterval(cleanupStaleContainers, CLEANUP_INTERVAL_MS);
	});

	server.on("error", (err) => {
		log(`server error: ${err.message}`);
	});

	server.listen(SOCKET_PATH);
}

main();
