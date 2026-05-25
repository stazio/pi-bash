import { execSync } from "node:child_process";
import { appendFileSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir, homedir } from "node:os";

const LOG_FILE = join(homedir(), ".pi", "agent", "logs", "docker-proxy.log");

function log(msg: string): void {
	try {
		mkdirSync(join(homedir(), ".pi", "agent", "logs"), { recursive: true });
		appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${msg}\n`);
	} catch { /* best effort */ }
}

/**
 * Proxies file operations between a Docker container and the host.
 *
 * For reads: copies container file → temp host file, returns temp path.
 * For edits: copies container file → temp host file, returns temp path.
 *   After core tool modifies temp, call `syncBack` to copy it back.
 * Temp files are cleaned up on disposal.
 */
export class DockerFileProxy {
	private tempFiles = new Map<string, string>(); // containerPath → tempPath
	private containerId: string;
	private tempCounter = 0;

	constructor(containerId: string) {
		this.containerId = containerId;
	}

	/**
	 * If the file exists in the container, copy it to a temp host file
	 * and return the temp path. Otherwise return null (use original path).
	 */
	copyToTemp(containerPath: string): string | null {
		if (!this.existsInContainer(containerPath)) {
			log(`${containerPath} not in container, skipping`);
			return null;
		}

		const tempPath = join(tmpdir(), `pi-docker-proxy-${Date.now()}-${this.tempCounter++}`);

		// Try docker cp first (handles directories, preserves metadata)
		try {
			execSync(`docker cp ${this.containerId}:${containerPath} "${tempPath}"`, {
				stdio: "pipe",
				timeout: 30000,
			});
			this.tempFiles.set(containerPath, tempPath);
			log(`copied ${containerPath} → ${tempPath} (docker cp)`);
			return tempPath;
		} catch {
			// Fall back to docker exec cat (handles symlinks, text files)
			try {
				const content = execSync(
					`docker exec -i ${this.containerId} cat "${containerPath}"`,
					{ stdio: ["ignore", "pipe", "pipe"], maxBuffer: 50 * 1024 * 1024 },
				);
				writeFileSync(tempPath, content);
				this.tempFiles.set(containerPath, tempPath);
				log(`copied ${containerPath} → ${tempPath} (docker exec cat, ${content.length}b)`);
				return tempPath;
			} catch (e: any) {
				log(`copy failed for ${containerPath}: ${e.stderr?.toString() || e.message}`);
				return null;
			}
		}
	}

	/**
	 * After the core tool has written to a file, copy it to the container.
	 * If a temp file was created (for edits), uses that. Otherwise uses the
	 * original host path (for writes to volume-mounted paths).
	 */
	syncBack(containerPath: string): void {
		const tempPath = this.tempFiles.get(containerPath);
		const sourcePath = tempPath || containerPath;

		try {
			const parentDir = containerPath.includes("/")
				? containerPath.slice(0, containerPath.lastIndexOf("/"))
				: ".";
			if (parentDir) {
				execSync(`docker exec -i ${this.containerId} mkdir -p "${parentDir}"`, {
					stdio: "ignore",
					timeout: 10000,
				});
			}
			execSync(`docker cp "${sourcePath}" ${this.containerId}:${containerPath}`, {
				stdio: "ignore",
				timeout: 30000,
			});
		} catch {
			// best-effort
		}
	}

	/** Remove all temp files. */
	dispose(): void {
		for (const tempPath of this.tempFiles.values()) {
			try { unlinkSync(tempPath); } catch { /* ignore */ }
		}
		this.tempFiles.clear();
	}

	private existsInContainer(path: string): boolean {
		try {
			execSync(`docker exec -i ${this.containerId} test -f "${path}"`, {
				stdio: "ignore",
				timeout: 5000,
			});
			return true;
		} catch {
			return false;
		}
	}
}
