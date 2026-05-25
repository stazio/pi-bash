import { connect, type Socket } from "node:net";
import { spawn } from "node:child_process";
import { unlinkSync, mkdirSync, appendFileSync, existsSync } from "node:fs";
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
        appendFileSync(LOG_FILE, `[${new Date().toISOString()}] [gc-client] ${msg}\n`);
    } catch {}
}

let gcStartAttempted = false;
let gcSocket: Socket | null = null;

export function pingGarbageCollector(): boolean {
    try {
        const s = connect(SOCKET_PATH);
        s.on("error", () => {});
        s.destroy();
        log("ping: daemon is alive");
        return true;
    } catch {
        log("ping: daemon not alive");
        try { unlinkSync(SOCKET_PATH); log("ping: removed stale socket"); } catch {}
        return false;
    }
}

export function ensureGarbageCollector(containerName: string): void {
    if (gcStartAttempted) {
        log(`ensureGarbageCollector: already attempted, skipping`);
        return;
    }
    gcStartAttempted = true;
    log(`ensureGarbageCollector: container=${containerName}`);

    if (tryConnect(containerName)) return;

    log(`spawning daemon: npx tsx ${DAEMON_SCRIPT}`);
    const gc = spawn("npx", ["tsx", DAEMON_SCRIPT], {
        stdio: ["ignore", "ignore", "pipe"],
        detached: true,
        uid: process.getuid?.(),
        gid: process.getgid?.(),
    });
    log(`spawned PID ${gc.pid}`);
    gc.stderr?.on("data", (d) => log(`spawn stderr: ${d.toString().trim()}`));
    gc.on("error", (e) => log(`spawn error: ${e.message}`));
    gc.on("exit", (code, sig) => log(`spawn exited: code=${code} sig=${sig}`));
    gc.unref();

    // npx tsx is slow to start (~3s). Retry connecting for up to 10s.
    let attempts = 0;
    const maxAttempts = 20;
    const retryInterval = 500;
    const retryTimer = setInterval(() => {
        attempts++;
        log(`connect attempt ${attempts}/${maxAttempts}`);
        if (tryConnect(containerName)) {
            clearInterval(retryTimer);
            return;
        }
        if (attempts >= maxAttempts) {
            clearInterval(retryTimer);
            log(`daemon failed to start after ${maxAttempts} attempts, container ${containerName} unregistered`);
        }
    }, retryInterval);
}

function tryConnect(containerName: string): boolean {
    if (!existsSync(SOCKET_PATH)) {
        log(`tryConnect: socket file does not exist`);
        return false;
    }

    try {
        log(`tryConnect: connecting to ${SOCKET_PATH}`);
        const s = connect(SOCKET_PATH);

        const cleanup = () => {
            if (gcSocket === s) gcSocket = null;
        };

        s.on("error", (err) => {
            log(`tryConnect: socket error: ${err.message}`);
            cleanup();
        });

        s.on("connect", () => {
            log(`tryConnect: connection established`);
            const payload = containerName + "\n";
            log(`tryConnect: writing ${JSON.stringify(payload)}`);
            s.write(payload);
            log(`tryConnect: registered ${containerName}`);
        });

        gcSocket = s;
        return true;
    } catch (e) {
        log(`tryConnect: failed: ${e instanceof Error ? e.message : e}`);
        return false;
    }
}
