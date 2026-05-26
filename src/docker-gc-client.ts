import { connect, type Socket } from "node:net";
import { spawn } from "node:child_process";
import { unlinkSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import os from "node:os";
import { log } from "./utils";

const RUN_DIR = join(os.homedir(), ".pi", "agent", "run");
const SOCKET_PATH = join(RUN_DIR, "docker-gc.sock");
const GC_LOG = join(os.homedir(), ".pi", "agent", "logs", "docker-gc.log");

const __dirname = dirname(fileURLToPath(import.meta.url));
const DAEMON_SCRIPT = join(__dirname, "docker-gc-daemon.ts");

function gcLog(msg: string): void {
	log(msg, { prefix: "gc-client", file: GC_LOG });
}

let gcStartAttempted = false;
let gcSocket: Socket | null = null;

/** Reset state after sandbox disable, so re-enable can re-register. */
export function resetGcState(): void {
	gcStartAttempted = false;
	if (gcSocket) {
		gcSocket.destroy();
		gcSocket = null;
	}
}

export function pingGarbageCollector(): boolean {
    try {
        const s = connect(SOCKET_PATH);
        s.on("error", () => {});
        s.destroy();
        gcLog("ping: daemon is alive");
        return true;
    } catch {
        gcLog("ping: daemon not alive");
        try { unlinkSync(SOCKET_PATH); gcLog("ping: removed stale socket"); } catch {}
        return false;
    }
}

export function ensureGarbageCollector(containerName: string): void {
    if (gcStartAttempted) {
        gcLog(`ensureGarbageCollector: already attempted, skipping`);
        return;
    }
    gcStartAttempted = true;
    gcLog(`ensureGarbageCollector: container=${containerName}`);

    if (tryConnect(containerName)) return;

    gcLog(`spawning daemon: npx tsx ${DAEMON_SCRIPT}`);
    const gc = spawn("npx", ["tsx", DAEMON_SCRIPT], {
        stdio: ["ignore", "ignore", "pipe"],
        detached: true,
        uid: process.getuid?.(),
        gid: process.getgid?.(),
    });
    gcLog(`spawned PID ${gc.pid}`);
    gc.stderr?.on("data", (d) => gcLog(`spawn stderr: ${d.toString().trim()}`));
    gc.on("error", (e) => gcLog(`spawn error: ${e.message}`));
    gc.on("exit", (code, sig) => gcLog(`spawn exited: code=${code} sig=${sig}`));
    gc.unref();

    // npx tsx is slow to start (~3s). Retry connecting for up to 10s.
    let attempts = 0;
    const maxAttempts = 20;
    const retryInterval = 500;
    const retryTimer = setInterval(() => {
        attempts++;
        gcLog(`connect attempt ${attempts}/${maxAttempts}`);
        if (tryConnect(containerName)) {
            clearInterval(retryTimer);
            return;
        }
        if (attempts >= maxAttempts) {
            clearInterval(retryTimer);
            gcLog(`daemon failed to start after ${maxAttempts} attempts, container ${containerName} unregistered`);
        }
    }, retryInterval);
}

function tryConnect(containerName: string): boolean {
    if (!existsSync(SOCKET_PATH)) {
        gcLog(`tryConnect: socket file does not exist`);
        return false;
    }

    try {
        gcLog(`tryConnect: connecting to ${SOCKET_PATH}`);
        const s = connect(SOCKET_PATH);

        const cleanup = () => {
            if (gcSocket === s) gcSocket = null;
        };

        s.on("error", (err) => {
            gcLog(`tryConnect: socket error: ${err.message}`);
            cleanup();
        });

        s.on("connect", () => {
            gcLog(`tryConnect: connection established`);
            const payload = containerName + "\n";
            gcLog(`tryConnect: writing ${JSON.stringify(payload)}`);
            s.write(payload);
            gcLog(`tryConnect: registered ${containerName}`);
        });

        gcSocket = s;
        return true;
    } catch (e) {
        gcLog(`tryConnect: failed: ${e instanceof Error ? e.message : e}`);
        return false;
    }
}
