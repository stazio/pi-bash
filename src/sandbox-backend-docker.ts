import type { SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import { spawn, type ChildProcess, execSync } from "node:child_process";
import { join } from "node:path";
import os from "node:os";
import type { SandboxBackend } from "./sandbox-backend";
import { ensureGarbageCollector } from "./docker-gc-client";
import { log } from "./utils";

const DOCKER_LOG = join(os.homedir(), ".pi", "agent", "logs", "docker-sandbox.log");

function dockerLog(msg: string): void {
	log(msg, { file: DOCKER_LOG });
}

function run(cmd: string, opts?: Parameters<typeof execSync>[1]): void {
	dockerLog(`docker> ${cmd}`);
	try {
		execSync(cmd, opts);
	} catch (e: any) {
		const out = e.stdout?.toString().trim();
		const err = e.stderr?.toString().trim();
		const msg = e.message?.split("\n")[0] || String(e);
		dockerLog(`docker> FAILED [${e.status || "?"}]: ${err || out || msg}`);
		throw e;
	}
}

export class DockerSandboxBackend implements SandboxBackend {
	public readonly kind = "docker";

	private dockerAvailable = false;
	private _activeContainerId: string | null = null;

	// Exposed for file proxy
	get containerId(): string | null { return this._activeContainerId; }
	private orphanedContainerIds = new Set<string>();
	private containerTaskCounts = new Map<string, number>();
	private currentConfig: SandboxRuntimeConfig | null = null;
	private containerName = `pi-sandbox-${process.pid}-${Math.random().toString(36).slice(2, 6)}`;

	checkDependencies(): { errors: string[]; warnings: string[] } {
		const errors: string[] = [];
		const warnings: string[] = [];

		try {
			run("docker info", { stdio: "pipe", timeout: 5000 });
			this.dockerAvailable = true;
		} catch (e: any) {
			const msg = e.stderr?.toString().trim() || e.stdout?.toString().trim() || e.message || String(e);
			errors.push(`docker not available: ${msg}`);
			dockerLog(`docker> checkDependencies failed: ${msg}`);
		}

		return { errors, warnings };
	}

	async setConfig(config: SandboxRuntimeConfig): Promise<void> {
		if (!this.dockerAvailable) return;

		// Clean up stale containers from crashed pi instances
		await this._cleanupStaleContainers();

		// If already initialized, do updateConfig flow (recreate container)
		if (this._activeContainerId && this.currentConfig) {
			const oldMounts = buildMountArgs(this.currentConfig);
			const newMounts = buildMountArgs(config);
			if (JSON.stringify(oldMounts) === JSON.stringify(newMounts)) return;
			await this._recreateContainer(config);
			this.currentConfig = config;
			return;
		}

		// First-time initialization
		const image = this.getImage();

		// Clean stale container from crashed sessions
		try {
			run(`docker rm -f ${this.containerName}`, { stdio: "pipe", timeout: 5000 });
		} catch {
			// ignore — container may not exist
		}

		// Pull image if not present locally
		try {
			run(`docker image inspect ${image} > /dev/null 2>&1`, {
				stdio: "pipe",
				timeout: 5000,
			});
		} catch {
			run(`docker pull ${image}`, { stdio: "pipe", timeout: 60000 });
		}

		// Build volume mounts
		const mountArgs = buildMountArgs(config);

		// Start detached container
		this._startContainer(this.containerName, image, mountArgs);

		// Wait for container to be healthy
		await this.waitForHealthy(this.containerName, 10000);

		this._activeContainerId = this.containerName;
		this.containerTaskCounts.set(this.containerName, 0);
		this.currentConfig = config;

		// Register with GC daemon
		ensureGarbageCollector(this.containerName);
	}

	private async _cleanupStaleContainers(): Promise<void> {
		try {
			const output = execSync(
				"docker ps -a --filter 'name=pi-sandbox-' --format '{{.Names}} {{.Status}}'",
				{ stdio: "pipe", encoding: "utf-8", timeout: 10000 },
			).trim();
			if (!output) return;

			for (const line of output.split("\n")) {
				const match = line.match(/pi-sandbox-(\d+)-/);
				if (!match) continue;
				const pid = parseInt(match[1], 10);
				const name = line.split(" ")[0];
				const status = line.slice(name.length + 1).trim();

				// Skip our own active container and orphans we're tracking
				if (name === this._activeContainerId || this.orphanedContainerIds.has(name)) {
					continue;
				}

				// Check if the PID still exists on the host
				try {
					process.kill(pid, 0); // sends no signal, just checks existence
				} catch {
					// PID is dead — stop (if running) and remove the container
					dockerLog(`docker> removing stale container ${name} (PID ${pid} dead, status: ${status})`);
					if (status.includes("Up")) {
						try {
							run(`docker stop -t 5 ${name}`, { stdio: "pipe", timeout: 15000 });
						} catch {}
					}
					try {
						run(`docker rm -f ${name}`, { stdio: "pipe", timeout: 10000 });
					} catch {
						// already gone
					}
				}
			}
		} catch {
			// docker ps failed, skip cleanup
		}
	}

	private _startContainer(name: string, image: string, mountArgs: string[]): void {
		const uid = process.getuid?.() ?? 0;
		const gid = process.getgid?.() ?? 0;
		const username = os.userInfo().username;
		const cmd = [
			`docker run -d`,
			`--name ${name}`,
			`--label pi-sandbox-pid=${process.pid}`,
			`--user ${uid}:${gid}`,
			...mountArgs,
			`--env HOME=/home/${username}`,
			`--env USER=${username}`,
			`--env USER_NAME=${username}`,
			`--env USER_ID=${uid}`,
			`--env GROUP_ID=${gid}`,
			`--env CARGO_HOME=/home/staz/.pi/agent/cargo`,
			`--env RUSTUP_HOME=/home/staz/.pi/agent/rustup`,
			`--env PATH=/home/staz/.pi/agent/cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
			`--env LANG=en_US.UTF-8`,
			`--env TERM=xterm`,
			`--workdir ${process.cwd()}`,
			`${image}`,
			`tail -f /dev/null`,
		].join(" ");
		run(cmd, { stdio: "pipe", timeout: 30000 });
	}

	/** Recreate container with new config (public for sandbox_ask reinit). */
	async recreateContainer(config: SandboxRuntimeConfig): Promise<void> {
		await this._recreateContainer(config);
		this.currentConfig = config;
	}

	private async _recreateContainer(config: SandboxRuntimeConfig): Promise<void> {
		const oldName = this._activeContainerId!;
		const orphanName = `${this.containerName}-old-${Date.now()}`;
		const tempName = `${this.containerName}-new`;
		const image = this.getImage();

		// Start new container under temp name
		const mountArgs = buildMountArgs(config);
		this._startContainer(tempName, image, mountArgs);
		await this.waitForHealthy(tempName, 10000);

		// Atomic rename swap with rollback on failure
		const oldTaskCount = this.containerTaskCounts.get(oldName) ?? 0;
		try {
			run(`docker rename ${oldName} ${orphanName}`, { stdio: "pipe", timeout: 5000 });
			run(`docker rename ${tempName} ${this.containerName}`, { stdio: "pipe", timeout: 5000 });
		} catch (e) {
			// Rollback: remove temp container, keep old one active
			dockerLog(`docker> recreate failed, rolling back (removing ${tempName})`);
			try { run(`docker rm -f ${tempName}`, { stdio: "pipe", timeout: 5000 }); } catch {}
			throw e;
		}

		// Update tracking
		this.orphanedContainerIds.add(orphanName);
		this.containerTaskCounts.set(orphanName, oldTaskCount);
		this.containerTaskCounts.delete(oldName);
		this.containerTaskCounts.set(this.containerName, 0);
		this._activeContainerId = this.containerName;
	}

	runCommand(command: string, cwd: string): ChildProcess {
		const containerId = this._activeContainerId;
		if (!containerId) {
			throw new Error("Docker sandbox not initialized");
		}

		const args = ["exec", "-i", containerId, "sh", "-c", command];
		dockerLog(`docker> ${args.join(" ")}`);

		const proc = spawn("docker", args, {
			cwd,
			stdio: ["ignore", "pipe", "pipe"],
			detached: true,
		});

		// Track task count internally
		this.containerTaskCounts.set(
			containerId,
			(this.containerTaskCounts.get(containerId) ?? 0) + 1,
		);

		proc.on("exit", () => {
			const count = (this.containerTaskCounts.get(containerId) ?? 1) - 1;
			this.containerTaskCounts.set(containerId, Math.max(0, count));

			if (this.orphanedContainerIds.has(containerId) && count <= 0) {
				this.removeContainer(containerId);
				this.orphanedContainerIds.delete(containerId);
				this.containerTaskCounts.delete(containerId);
			}
		});

		return proc;
	}

	async reset(): Promise<void> {
		if (!this.dockerAvailable) return;

		const allIds = [
			...this.orphanedContainerIds,
			this._activeContainerId,
		].filter((id): id is string => id != null);

		for (const id of allIds) {
			this.removeContainer(id);
		}

		this._activeContainerId = null;
		this.orphanedContainerIds.clear();
		this.containerTaskCounts.clear();
		this.currentConfig = null;
	}

	private removeContainer(id: string): void {
		try {
			run(`docker stop -t 5 ${id}`, { stdio: "pipe", timeout: 15000 });
		} catch {
			// may already be stopped
		}
		try {
			run(`docker rm -f ${id}`, { stdio: "pipe", timeout: 5000 });
		} catch {
			// may already be removed
		}
	}

	private async waitForHealthy(name: string, timeoutMs: number): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			const cmd = `docker inspect ${name} --format '{{.State.Running}}'`;
			dockerLog(`docker> ${cmd}`);
			try {
				const output = execSync(cmd, {
					stdio: "pipe",
					encoding: "utf-8",
					timeout: 5000,
				}).trim();
				if (output === "true") return;
			} catch (e: any) {
				dockerLog(`docker> inspect failed: ${e.stderr?.toString().trim() || e.message}`);
			}
			await new Promise((r) => setTimeout(r, 200));
		}
		throw new Error(`Container ${name} did not become healthy within ${timeoutMs}ms`);
	}

	private getImage(): string {
		return process.env.PI_SANDBOX_DOCKER_IMAGE ?? "pi-sandbox:latest";
	}
}

/** Build --volume args from config. rw paths take precedence over ro. */
function buildMountArgs(config: SandboxRuntimeConfig): string[] {
	const args: string[] = [];
	const sortByDepth = (a: string, b: string) => a.split("/").length - b.split("/").length;

	const rwSet = new Set(config.filesystem.allowWrite);

	// ro mounts first (shallow → deep), then rw mounts (shallow → deep).
	// Later mounts override earlier ones for their specific path,
	// so rw children override ro parents.
	for (const p of (config.filesystem.allowRead ?? []).filter(isMountablePath).sort(sortByDepth)) {
		if (!rwSet.has(p)) {
			args.push(`--volume ${p}:${p}:ro`);
		}
	}
	for (const p of config.filesystem.allowWrite.filter(isMountablePath).sort(sortByDepth)) {
		args.push(`--volume ${p}:${p}:rw`);
	}
	return args;
}

// Check if child is under parent (both must be normalized absolute paths).

// Docker can't mount to / or to a path that's a prefix of another mount.
// Skip root and let the container's default filesystem handle it.
function isMountablePath(p: string): boolean {
	const normalized = p.endsWith("/") ? p.slice(0, -1) : p;
	return normalized !== "/";
}
