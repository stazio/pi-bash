# pi-bash — Agent Guide

## What This Is

A pi extension that provides sandboxed bash execution with background task management. Package name: `pi-bash2`.

## Project Layout

```
pi-bash/
├── sandbox.json              # Default sandbox config for this project
├── src/
│   ├── index.ts              # Extension entry point — registers all tools/handlers/commands
│   ├── state.ts              # Module-level mutable state (app, tasks, permissions)
│   ├── sandbox-backend.ts    # SandboxBackend interface + SandboxRuntimeBackend impl
│   ├── sandbox-backend-docker.ts  # DockerSandboxBackend impl (fully wired in)
│   ├── sandbox-config.ts     # Config loading, merging, reinitialization
│   ├── docker-gc-client.ts   # Docker GC client (registers containers with daemon)
│   ├── docker-gc-daemon.ts   # Docker GC daemon (socket-based, lazy cleanup)
│   ├── utils.ts              # Shared logger, path resolution, output truncation, task formatting
│   ├── tools/
│   │   ├── bash.ts           # Core bash tool (foreground + background execution)
│   │   ├── bash-tasks.ts     # List background tasks
│   │   ├── bash-logs.ts      # Incremental log reading
│   │   ├── bash-kill.ts      # Kill background tasks
│   │   ├── bash-wait.ts      # Wait for task completion (max 15s)
│   │   └── sandbox-ask.ts    # Request sandbox permission for a path
│   ├── handlers/
│   │   ├── session-start.ts  # Restore tasks, initialize sandbox on session start
│   │   ├── session-shutdown.ts # Kill background tasks, dispose proxy on quit
│   │   ├── tool-call.ts      # Intercept tool calls: path policy + docker file proxy + transparency
│   │   └── docker-file-proxy.ts  # Proxies file read/edit/write through temp files
│   └── commands/
│       └── sandbox-commands.ts  # sandbox-enable, sandbox-disable, sandbox-status, sandbox-clear
├── tests/
└── vitest.config.ts
```

## Sandboxing Architecture

### Overview

Commands are sandboxed via a **SandboxBackend** interface (`src/sandbox-backend.ts`). The active backend is stored in `app.sandboxBackend` in `state.ts`. All sandbox operations go through this interface.

Two backend classes exist, selected by the `sandbox-backend` flag:

1. **`SandboxRuntimeBackend`** — uses `@anthropic-ai/sandbox-runtime` (symlinked from `../sandbox-runtime`). On Linux, this uses **bubblewrap** (`bwrap`) for filesystem isolation and **socat** for network bridging. On macOS, uses **seatbelt** profiles.
2. **`DockerSandboxBackend`** — runs commands inside ephemeral Docker containers. Fully wired in with file proxy for transparent read/edit/write operations.

### Backend Interface

```typescript
interface SandboxBackend {
  kind: string;
  checkDependencies(): { errors: string[]; warnings: string[] };
  setConfig(config: SandboxRuntimeConfig): Promise<void>;
  runCommand(command: string): Promise<string>;
  updateConfig(config: SandboxRuntimeConfig): Promise<void>;
  reset(): Promise<void>;
}
```

Backend selection happens in `session-start.ts` and `sandbox-commands.ts` based on `pi.getFlag("sandbox-backend")`.

### Config Resolution (priority order)

1. **Project-local**: `<cwd>/.pi/sandbox.json`
2. **Global**: `~/.pi/agent/sandbox.json`

Config files are **merged with defaults** from `src/sandbox-config.ts`:

```jsonc
// DEFAULT_SANDBOX_CONFIG (applied before project config)
{
  "network": {
    "allowedDomains": ["npmjs.org", "*.npmjs.org", "registry.npmjs.org", "registry.yarnpkg.com",
                       "pypi.org", "*.pypi.org", "github.com", "*.github.com",
                       "api.github.com", "raw.githubusercontent.com"],
    "deniedDomains": []
  },
  "filesystem": {
    "denyRead": ["~/.ssh", "~/.aws", "~/.gnupg"],
    "allowWrite": [".", "/tmp"],
    "denyWrite": [".env", ".env.*", "*.pem", "*.key"]
  }
}
```

### Path Resolution

Paths in config are resolved by `resolvePathForSandbox()` in `utils.ts`:

| Pattern | Resolves To |
|---------|------------|
| `~` | `$HOME` |
| `~/foo` | `$HOME/foo` |
| `.` | `process.cwd()` |
| `/abs/path` | normalized absolute path |
| `./rel` or `../rel` | joined with cwd, normalized |
| `bare` | passed through unchanged |

### Effective Config

`getEffectiveConfig()` in `sandbox-config.ts` merges:
- Base config (defaults + file config)
- **Session permissions** (granted via `sandbox_ask` tool — runtime only, not persisted)
- Strips `denyRead` entries that would block `allowWrite`/`allowRead` paths (bwrap can't write under a read-only mount)

### Runtime Backend Mechanics (Linux)

When `SandboxRuntimeBackend.runCommand(command)` calls `SandboxManager.wrapWithSandbox(command)`, it generates a `bwrap` command with:

**Network isolation:**
- `--unshare-net` — isolated network namespace (no network by default)
- socat bridges forward allowed traffic through HTTP (port 3128) and SOCKS (port 1080) proxies
- Domain filtering happens at the proxy level, not kernel level

**Filesystem isolation:**
- `--ro-bind / /` — root filesystem is read-only
- `--bind <path> <path>` — re-mount allowed write paths as writable
- `--tmpfs <path>` — hide denied read directories with empty tmpfs
- `--ro-bind /dev/null <file>` — mask denied files
- `--dev /dev` — bind /dev for device access
- `--unshare-pid` + `--proc /proc` — PID namespace isolation

**Seccomp (optional):**
- `apply-seccomp` binary blocks `socket(AF_UNIX, ...)` syscalls
- Prevents sandboxed processes from creating Unix domain sockets
- Skipped when binary unavailable (degraded mode)

### Docker Backend

`DockerSandboxBackend` in `sandbox-backend-docker.ts` is fully wired in. It:

- Creates ephemeral containers per session with `--rm`
- Mounts project root and `/tmp` into the container
- Uses a bridge network (`pi-sandbox-net`) for network isolation
- Registers containers with the Docker GC daemon for lazy cleanup

**Docker File Proxy** (`handlers/docker-file-proxy.ts`):
- Intercepts `read`, `edit`, `write` tool calls via `tool_call` event
- Copies files from container to temp host files before read/edit
- Redirects writes to temp files, then syncs back to container in `tool_result`
- Replaces temp paths with original paths in tool results for full agent transparency
- Uses a `pendingProxies` Map keyed by `toolCallId` to bridge `tool_call` → `tool_result` (since `ExtensionContext` is recreated per event)

**Docker GC** (`docker-gc-client.ts` + `docker-gc-daemon.ts`):
- Client registers container names with a socket-based daemon on session start
- Daemon tracks active containers; cleanup only removes untracked ones
- Daemon exits 5s after last client disconnects
- Prevents premature cleanup of active containers

### Key Paths

| Path | Purpose |
|------|---------|
| `sandbox.json` | This project's sandbox config (used when running tests) |
| `<cwd>/.pi/sandbox.json` | Project-local config (highest priority) |
| `~/.pi/agent/sandbox.json` | Global config (fallback) |
| `../sandbox-runtime/` | Symlinked sandbox-runtime package |
| `~/.pi/agent/logs/docker-proxy.log` | Docker file proxy debug log |
| `~/.pi/agent/logs/docker-sandbox.log` | Docker sandbox backend log |
| `~/.pi/agent/logs/docker-gc.log` | Docker GC client/daemon log |
| `~/.pi/agent/run/docker-gc.sock` | Docker GC daemon socket |

### Sandbox Limitations on Linux

- **No glob patterns** in bubblewrap — globs are expanded to concrete paths via ripgrep at wrap time
- **Network filtering is proxy-level** — `--unshare-net` provides all-or-nothing isolation; domain allowlists are enforced by the HTTP/SOCKS proxy
- **`find /` traverses freely** — the sandbox makes the filesystem read-only but doesn't restrict which directories can be read (unless `denyRead` is configured). Commands like `find / -name "nvcc"` will work but may be slow or hit permission-denied on kernel-protected paths
- **bwrap creates mount point files** on the host for non-existent deny paths; these are cleaned up by `cleanupBwrapMountPoints()`
- **`denyRead` blocks entire directories** — when `denyRead` lists top-level paths, those directories are hidden via `--tmpfs` mounts. Executables installed under those paths will report "command not found" even though they exist on the host. Check the sandbox config at `<cwd>/.pi/sandbox.json` or `~/.pi/agent/sandbox.json` to see which paths are denied, and add the needed path to `allowRead` or remove the parent from `denyRead`.

## State Management

### Module State (`state.ts`)

- `app` — mutable container for sandbox backend, current config, task ID counter
- `tasks` — Map of active background tasks (persisted via session entries)
- `lastLogPosition` — Map of log cursors per task (for incremental reading)
- `dismissedIds` — Set of task IDs dismissed by user
- `sessionPermissions` — Runtime-only permissions granted via `sandbox_ask`

### Task Lifecycle

1. **Created** by `bash(timeout: N)` — spawned via `node:child_process.spawn`
2. **Persisted** via `pi.appendEntry("bash-tasks", ...)` — survives `/reload`
3. **Re-attached** on `session_start` — matches saved PIDs to live processes
4. **Killed** on `session_shutdown` — all background processes terminated
5. **Output** written to `/tmp/pi-bash-*/output.log` — cleaned up on inline completion

## Testing

```bash
npm test  # runs vitest
```

Tests are in `tests/`. They import from `src/index.ts` which re-exports utilities.

## Dependencies

- `bubblewrap` (`bwrap`) — filesystem sandboxing (Linux, runtime backend)
- `socat` — network bridge (Linux, runtime backend)
- `ripgrep` (`rg`) — expand glob deny patterns to concrete paths (Linux, runtime backend)
- `docker` — container sandboxing (Docker backend)
- `@anthropic-ai/sandbox-runtime` — sandbox orchestration (local symlink)
- `@earendil-works/pi-coding-agent` — pi extension API
- `typebox` — runtime type validation
