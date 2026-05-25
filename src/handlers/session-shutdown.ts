import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { rm } from "node:fs/promises";
import { app, tasks, isProcessAlive } from "../state";

type SessionShutdownEvent = Parameters<Parameters<ExtensionAPI["on"]>[1]>[0];

export function registerSessionShutdown(pi: ExtensionAPI) {
	pi.on("session_shutdown", async (event: SessionShutdownEvent, _ctx) => {
		if (app.sandboxEnabled && app.sandboxBackend) {
			try { await app.sandboxBackend.reset(); } catch {}
			app.sandboxBackend = null;
			app.sandboxEnabled = false;
		}
		if (app.dockerFileProxy) {
			app.dockerFileProxy.dispose();
			app.dockerFileProxy = null;
		}
		app.dockerSyncFailures.clear();
		if (event.reason === "quit") {
			for (const task of tasks.values()) {
				if (task.exitCode === null && isProcessAlive(task.pid)) {
					try {
						process.kill(-task.pid, "SIGTERM"); // kill process group
					} catch {
						try {
							process.kill(task.pid, "SIGTERM");
						} catch {
							// already dead
						}
					}
				}
				// Clean up timers and output file
				if (task.notifyTimer) clearTimeout(task.notifyTimer);
				try { await rm(task.outputFile, { recursive: true, force: true }); } catch {}
			}
		}
	});
}
