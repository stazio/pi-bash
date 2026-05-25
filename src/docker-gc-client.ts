import { connect, type Socket } from "node:net";
import { spawn } from "node:child_process";
import { unlinkSync, mkdirSync, appendFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import os from "node:os";

const RUN_DIR = join(os.homedir(), ".pi", "agent", "run");
const SOCKET_PATH = join(RUN_DIR, "docker-gc.sock");
const LOG_FILE = join(os.homedir(), ".pi", "agent", "logs", "docker-gc.log");

const __dirname = dirname(fileURLToPath(import.meta.url));
const DAEMON_SCRIPT = join(__dirname, "docker-gc-daemon.ts");

function log(msg: string): void {
    try {
        mkdirSync(join(os.homedir(), ".pi", "agent", "logs"), { recursive: true });
        appendFileSync(LOG_FILE, `[gc-client] ${msg}\n`);
    } catch {}
}

let gcStartAttempted = false;
let gcSocket: Socket | null = null;

export function pingGarbageCollector(): boolean {
    try {
        const s = connect(SOCKET_PATH);
        s.on("error", () => {});
        s.destroy();
        return true;
    } catch {
        try { unlinkSync(SOCKET_PATH); } catch {}
        return false;
    }
}

export function ensureGarbageCollector(containerName: string): void {
    if (gcStartAttempted) return;
    gcStartAttempted = true;

    if (tryConnect(containerName)) return;

    log(`spawning daemon: ${DAEMON_SCRIPT}`);
    const gc = spawn("npx", ["tsx", DAEMON_SCRIPT], {
        stdio: ["ignore", "ignore", "pipe"],
        detached: true,
        uid: process.getuid?.(),
        gid: process.getgid?.(),
    });
    gc.stderr?.on("data", (d) => log(`spawn stderr: ${d.toString().trim()}`));
    gc.on("error", (e) => log(`spawn error: ${e.message}`));
    gc.on("exit", (code) => log(`spawn exited: ${code}`));
    gc.unref();

    setTimeout(() => {
        if (!tryConnect(containerName)) {
            log(`daemon failed to start, container ${containerName} unregistered`);
        }
    }, 500);
}

function tryConnect(containerName: string): boolean {
    try {
        const s = connect(SOCKET_PATH);
        s.on("error", () => {
            if (gcSocket === s) gcSocket = null;
        });
        gcSocket = s;
        s.write(containerName + "\n");
        log(`connected to daemon, registered ${containerName}`);
        return true;
    } catch (e) {
        log(`connect failed: ${e instanceof Error ? e.message : e}`);
        return false;
    }
}
