#!/usr/bin/env node
// Docker garbage collector daemon.
// Protocol: client connects, sends container name on first line.
// Daemon tracks active containers; cleanup only removes untracked ones.
// Exits 5s after last client disconnects.

import { createServer, type Socket } from "node:net";
import { execSync } from "node:child_process";
import { mkdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import os from "node:os";
import { log } from "./utils";

const RUN_DIR = join(os.homedir(), ".pi", "agent", "run");
const SOCKET_PATH = join(RUN_DIR, "docker-gc.sock");
const GC_LOG = join(os.homedir(), ".pi", "agent", "logs", "docker-gc.log");
const CLEANUP_INTERVAL_MS = 10_000;
const SHUTDOWN_GRACE_MS = 5_000;

function gcLog(msg: string): void {
	log(msg, { prefix: "gc-daemon", file: GC_LOG });
}

// Containers registered by connected clients — never removed.
const activeContainers = new Set<string>();

function cleanupStaleContainers(): void {
    gcLog(`cleanup: scanning containers (active: ${JSON.stringify([...activeContainers])})`);
    try {
        const output = execSync(
            "docker ps -a --filter 'name=pi-sandbox-' --format '{{.Names}} {{.Status}}'",
            { stdio: "pipe", encoding: "utf-8", timeout: 10000 },
        ).trim();
        if (!output) {
            gcLog("cleanup: no containers found");
            return;
        }

        for (const line of output.split("\n")) {
            const parts = line.trim().split(/\s+/);
            const name = parts[0];
            const status = parts.slice(1).join(" ");
            if (!name) continue;
            if (activeContainers.has(name)) {
                gcLog(`cleanup: keeping ${name} (active)`);
                continue;
            }
            if (status.includes("Up")) {
                gcLog(`cleanup: stopping orphaned container ${name} (${status})`);
                try {
                    execSync(`docker stop -t 5 ${name}`, { stdio: "pipe", timeout: 15000 });
                } catch {}
            }
            gcLog(`cleanup: removing stale container ${name}`);
            try {
                execSync(`docker rm -f ${name}`, { stdio: "pipe", timeout: 10000 });
            } catch {}
        }
    } catch (e) {
        gcLog(`cleanup: error: ${e instanceof Error ? e.message : e}`);
    }
}

function main(): void {
    gcLog(`starting (PID ${process.pid})`);

    mkdirSync(RUN_DIR, { recursive: true });

    // Remove stale socket
    try {
        unlinkSync(SOCKET_PATH);
        gcLog(`removed stale socket ${SOCKET_PATH}`);
    } catch {
        gcLog("no stale socket to remove");
    }

    // Check if another daemon is already listening
    try {
        const { connect } = require("node:net");
        const s = connect(SOCKET_PATH);
        s.on("error", () => {});
        s.destroy();
        gcLog("another daemon is already running, exiting");
        process.exit(0);
    } catch {
        gcLog("no existing daemon found, proceeding");
    }

    let clientCount = 0;
    let shutdownTimer: ReturnType<typeof setTimeout> | null = null;
    let cleanupTimer: ReturnType<typeof setInterval> | null = null;

    const scheduleShutdown = () => {
        if (shutdownTimer) return;
        gcLog(`scheduling shutdown in ${SHUTDOWN_GRACE_MS}ms`);
        shutdownTimer = setTimeout(() => {
            shutdownTimer = null;
            gcLog("grace period expired, shutting down");
            shutdown();
        }, SHUTDOWN_GRACE_MS);
    };

    const cancelShutdown = () => {
        if (shutdownTimer) {
            clearTimeout(shutdownTimer);
            shutdownTimer = null;
            gcLog("cancelled shutdown timer");
        }
    };

    const shutdown = () => {
        gcLog("shutdown: stopping timers");
        if (cleanupTimer) clearInterval(cleanupTimer);
        if (shutdownTimer) { clearTimeout(shutdownTimer); shutdownTimer = null; }
        try { unlinkSync(SOCKET_PATH); gcLog("shutdown: removed socket"); } catch { gcLog("shutdown: socket already gone"); }
        server.close(() => {
            gcLog("shutdown: server closed, exiting");
            process.exit(0);
        });
        setTimeout(() => { gcLog("shutdown: force exit"); process.exit(0); }, 1000);
    };

    const server = createServer((socket: Socket) => {
        gcLog(`new connection from ${socket.remoteAddress}`);
        cancelShutdown();
        clientCount++;
        gcLog(`client connected (${clientCount} total)`);

        let registeredName: string | null = null;

        socket.setEncoding("utf8");
        socket.on("data", (chunk: string) => {
            gcLog(`data received (${chunk.length} bytes): ${JSON.stringify(chunk)}`);
            if (registeredName) return;
            const name = chunk.replace(/\s+/g, "").trim();
            if (name) {
                registeredName = name;
                activeContainers.add(name);
                gcLog(`registered container ${name} (${activeContainers.size} active, set: ${JSON.stringify([...activeContainers])})`);
            } else {
                gcLog(`data: empty name, skipping`);
            }
        });

        socket.on("end", () => {
            gcLog(`connection ended, registeredName=${registeredName}`);
            if (registeredName) {
                activeContainers.delete(registeredName);
                gcLog(`unregistered container ${registeredName} (${activeContainers.size} active)`);
            }
            clientCount = Math.max(0, clientCount - 1);
            gcLog(`client disconnected (${clientCount} remaining)`);
            if (clientCount <= 0) scheduleShutdown();
        });
        socket.on("error", (err) => {
            gcLog(`socket error: ${err.message}`);
        });
    });

    server.on("listening", () => {
        gcLog(`listening on ${SOCKET_PATH}`);
        // Don't clean on startup — clients haven't registered yet.
        cleanupTimer = setInterval(cleanupStaleContainers, CLEANUP_INTERVAL_MS);
        gcLog(`cleanup timer set (${CLEANUP_INTERVAL_MS}ms interval)`);
    });

    server.on("error", (err) => {
        gcLog(`server error: ${err.message}`);
    });

    server.listen(SOCKET_PATH);
    gcLog(`listen() called on ${SOCKET_PATH}`);
}

main();
