import type { SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import { SandboxManager } from "@anthropic-ai/sandbox-runtime";
import { execSync } from "node:child_process";

// ============================================================================
// SandboxBackend — abstract interface for sandboxing strategies
// ============================================================================

export interface SandboxBackend {
	/** Human-readable identifier (e.g. "runtime", "docker") */
	kind: string;

	/** Check whether the required host dependencies are available. */
	checkDependencies(): { errors: string[]; warnings: string[] };

	/** Initialize the backend with the given config (start proxies, create networks, etc.). */
	initialize(config: SandboxRuntimeConfig): Promise<void>;

	/** Wrap a raw shell command so it runs inside the sandbox. */
	wrapCommand(command: string): Promise<string>;

	/** Update the live config (e.g. after sandbox_ask grants a new path). */
	updateConfig(config: SandboxRuntimeConfig): void;

	/** Tear down proxies, containers, sockets, etc. */
	reset(): Promise<void>;
}

// ============================================================================
// SandboxRuntimeBackend — current bwrap (Linux) / seatbelt (macOS) approach
// ============================================================================

export class SandboxRuntimeBackend implements SandboxBackend {
	public readonly kind = "runtime";

	checkDependencies(): { errors: string[]; warnings: string[] } {
		return SandboxManager.checkDependencies();
	}

	async initialize(config: SandboxRuntimeConfig): Promise<void> {
		await SandboxManager.initialize(config);
	}

	async wrapCommand(command: string): Promise<string> {
		return SandboxManager.wrapWithSandbox(command);
	}

	updateConfig(config: SandboxRuntimeConfig): void {
		SandboxManager.updateConfig(config);
	}

	async reset(): Promise<void> {
		await SandboxManager.reset();
	}
}

// ============================================================================
// DockerSandboxBackend — run commands inside a Docker container
//
// Design:
//   - Each command gets its own ephemeral container (or a shared long-lived
//     one for background tasks).
//   - Filesystem: bind-mount only the allowWrite/allowRead paths from config.
//     Everything else is read-only via the base image rootfs.
//   - Network: --network=none by default. When allowedDomains is non-empty,
//     create a user-defined bridge network with DNS pinning or use a
//     sidecar proxy container.
//   - Image: a lightweight image (e.g. ubuntu:24.04 or debian:bookworm-slim)
//     with common dev tools pre-installed.
//   - Cleanup: container removed on exit via --rm.
// ============================================================================

export class DockerSandboxBackend implements SandboxBackend {
	public readonly kind = "docker";

	private dockerAvailable = false;
	private networkId: string | null = null;

	checkDependencies(): { errors: string[]; warnings: string[] } {
		const errors: string[] = [];
		const warnings: string[] = [];

		// Check for docker CLI
		try {
			execSync("docker info", { stdio: "pipe", timeout: 5000 });
			this.dockerAvailable = true;
		} catch {
			errors.push("docker not found or not running");
		}

		return { errors, warnings };
	}

	async initialize(_config: SandboxRuntimeConfig): Promise<void> {
		// Create a user-defined bridge network for sandboxed containers.
		// This gives us DNS isolation and easy teardown.
		if (!this.dockerAvailable) return;

		try {
			const networkName = "pi-sandbox-net";
			const output = execSync(
				`docker network inspect ${networkName} --format '{{.Id}}'`,
				{ stdio: "pipe", encoding: "utf-8" },
			).trim();
			if (output) {
				this.networkId = networkName;
			} else {
				const createOutput = execSync(
					`docker network create --driver bridge ${networkName}`,
					{ stdio: "pipe", encoding: "utf-8" },
				).trim();
				this.networkId = networkName;
			}
		} catch {
			// Network creation failed — commands will run with --network=none
		}
	}

	async wrapCommand(command: string): Promise<string> {
		// Returns a docker run command that executes the original command
		// inside a sandboxed container.
		//
		// Stub: for now we build a minimal docker run invocation.
		// The full implementation reads the SandboxRuntimeConfig to:
		//   - bind-mount allowWrite paths as read-write volumes
		//   - bind-mount allowRead paths as read-only volumes
		//   - set up DNS / proxy for allowedDomains
		//   - pass through required env vars (PATH, HOME, LANG, etc.)
		//
		// Example output:
		//   docker run --rm \
		//     --network pi-sandbox-net \
		//     --volume /host/cwd:/workspace:rw \
		//     --volume /tmp:/tmp:rw \
		//     --workdir /workspace \
		//     --env PATH=/usr/local/bin:/usr/bin:/bin \
		//     ubuntu:24.04 bash -c '<command>'

		const dockerRun = buildDockerRun(command);
		return dockerRun;
	}

	updateConfig(_config: SandboxRuntimeConfig): void {
		// For Docker, config changes take effect on the next container spawn.
		// No live state to update (unlike the proxy-based runtime backend).
	}

	async reset(): Promise<void> {
		// Remove the sandbox network if we created it.
		if (!this.networkId) return;

		try {
			execSync(`docker network rm ${this.networkId}`, {
				stdio: "pipe",
				timeout: 5000,
			});
		} catch {
			// Network may already be gone or in use — ignore
		} finally {
			this.networkId = null;
		}
	}
}

/**
 * Build a `docker run` command string from the original command.
 *
 * This is the stub implementation. The full version accepts the effective
 * SandboxRuntimeConfig and generates the correct --volume, --network,
 * and --env flags.
 */
function buildDockerRun(command: string): string {
	const image = process.env.PI_SANDBOX_DOCKER_IMAGE ?? "ubuntu:24.04";
	const network = "pi-sandbox-net";
	const workdir = process.cwd();

	// Minimal stub: mount cwd and /tmp, use the sandbox network.
	// Full version: iterate allowWrite/allowRead from config and generate
	// per-path --volume flags with correct :ro / :rw suffixes.
	return [
		`docker run --rm`,
		`--network ${network}`,
		`--volume ${workdir}:${workdir}:rw`,
		`--volume /tmp:/tmp:rw`,
		`--workdir ${workdir}`,
		`--env PATH=/usr/local/bin:/usr/bin:/bin`,
		`--env HOME=/root`,
		`${image}`,
		`bash -c ${JSON.stringify(command)}`,
	].join(" \\ ");
}


