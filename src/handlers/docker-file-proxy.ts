import { execSync } from "node:child_process";
import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { log } from "../utils";
import { app } from "../state";

/**
 * Result of copyToTemp — two states:
 * - "temp": file copied to temp host path, use this path
 * - "error": file not accessible in container, block the operation
 */
export type CopyResult =
	| { kind: "temp"; path: string }
	| { kind: "error"; message: string };

/**
 * Proxies file operations between a Docker container and the host.
 *
 * For reads: copies container file → temp host file, returns temp path.
 * For edits: copies container file → temp host file, returns temp path.
 *   After core tool modifies temp, call `syncBack` to copy it back.
 * Temp files are cleaned up on disposal.
 *
 * Container ID is resolved dynamically from the active sandbox backend,
 * so it stays valid across reloads and sandbox disable/enable cycles.
 */
export class DockerFileProxy {
	private tempFiles = new Map<string, string>(); // containerPath → tempPath
	private tempCounter = 0;

	private getContainerId(): string | null {
		const backend = app.sandboxBackend;
		if (backend?.kind === "docker" && "containerId" in backend) {
			return (backend as any).containerId;
		}
		return null;
	}

	/** Check if the active container exists and is running. */
	private isContainerAlive(id: string): boolean {
		try {
			const result = execSync(`docker inspect ${id} --format '{{.State.Running}}'`, {
				stdio: "pipe",
				timeout: 5000,
			}).toString().trim();
			return result === "true";
		} catch {
			return false;
		}
	}

	/**
	 * If the file exists in the container, copy it to a temp host file.
	 * Returns { kind: "temp", path } on success.
	 * Returns { kind: "error" } if file doesn't exist or copy failed.
	 */
	copyToTemp(containerPath: string): CopyResult {
		const id = this.getContainerId();
		if (!id || !this.isContainerAlive(id)) {
			log(`copyToTemp: no active container for ${containerPath}`);
			return { kind: "error", message: `Docker sandbox not active` };
		}

		const tempPath = join(tmpdir(), `pi-docker-proxy-${Date.now()}-${this.tempCounter++}`);

		// Try docker cp first (handles directories, preserves metadata).
		// If file doesn't exist, docker cp fails — no separate exists check needed.
		try {
			execSync(`docker cp ${id}:"${containerPath}" "${tempPath}"`, {
				stdio: "pipe",
				timeout: 30000,
			});
			this.tempFiles.set(containerPath, tempPath);
			log(`copied ${containerPath} → ${tempPath} (docker cp)`);
			return { kind: "temp", path: tempPath };
		} catch (e: any) {
			const msg = e.stderr?.toString() || e.message || "unknown error";
			if (!msg.includes("could not find the file") && !msg.includes("No such file or directory")) {
				// Not a "file not found" error — fall back to docker exec cat
				try {
					const content = execSync(
						`docker exec -i ${id} cat "${containerPath}"`,
						{ stdio: ["ignore", "pipe", "pipe"], maxBuffer: 50 * 1024 * 1024 },
					);
					writeFileSync(tempPath, content);
					this.tempFiles.set(containerPath, tempPath);
					log(`copied ${containerPath} → ${tempPath} (docker exec cat, ${content.length}b)`);
					return { kind: "temp", path: tempPath };
				} catch (innerE: any) {
					const innerMsg = innerE.stderr?.toString() || innerE.message || "unknown error";
					log(`copy FAILED for ${containerPath}: ${innerMsg}`);
					return { kind: "error", message: `Failed to copy ${containerPath} from container: ${innerMsg}` };
				}
			}
			log(`${containerPath} not in container, blocking`);
			return { kind: "error", message: `${containerPath} does not exist in sandbox` };
		}
	}

	/**
	 * After the core tool has written to a file, copy it to the container.
	 * @param containerPath - target path inside container
	 * @param sourcePath - optional explicit source path (for writes redirected to temp)
	 * Returns true on success, false on failure (logged).
	 */
	syncBack(containerPath: string, sourcePath?: string | null): boolean {
		const id = this.getContainerId();
		if (!id || !this.isContainerAlive(id)) {
			log(`syncBack: no active container for ${containerPath}`);
			return false;
		}

		const tempPath = this.tempFiles.get(containerPath);
		const resolvedSource = sourcePath || tempPath;
		if (!resolvedSource) {
			log(`syncBack: no source file for ${containerPath}`);
			return false;
		}

		try {
			// Batch mkdir + cp into single docker exec to reduce round-trips
			const parentDir = containerPath.includes("/")
				? containerPath.slice(0, containerPath.lastIndexOf("/"))
				: ".";
			if (parentDir) {
				execSync(`docker exec -i ${id} mkdir -p "${parentDir}"`, {
					stdio: "ignore",
					timeout: 10000,
				});
			}
			execSync(`docker cp "${resolvedSource}" ${id}:"${containerPath}"`, {
				stdio: "ignore",
				timeout: 30000,
			});
			return true;
		} catch (e: any) {
			const msg = e.stderr?.toString() || e.message || "unknown error";
			log(`syncBack FAILED for ${containerPath}: ${msg}`);
			return false;
		}
	}

	/** Remove all temp files. */
	dispose(): void {
		for (const tempPath of this.tempFiles.values()) {
			try { unlinkSync(tempPath); } catch { /* ignore */ }
		}
		this.tempFiles.clear();
	}
}
