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
│   ├── sandbox-config.ts     # Config loading, merging, reinitialization
│   ├── utils.ts              # Path resolution, output truncation, task formatting
│   ├── tools/
│   │   ├── bash.ts           # Core bash tool (foreground + background execution)
│   │   ├── bash-tasks.ts     # List background tasks
│   │   ├── bash-logs.ts      # Incremental log reading
│   │   ├── bash-kill.ts      # Kill background tasks
│   │   ├── bash-wait.ts      # Wait for task completion (max 15s)
│   │   └── sandbox-ask.ts    # Request sandbox permission for a path
│   ├── handlers/
│   │   ├── session-start.ts  # Restore tasks, initialize sandbox on session start
│   │   ├── session-shutdown.ts # Kill background tasks on quit
│   │   └── tool-call.ts      # Intercept tool calls for sandbox messaging
│   └── commands/
│       ├── sandbox-enable.ts # Enable sandboxing
│       ├── sandbox-disable.ts # Disable sandboxing
│       ├── sandbox-status.ts # Show sandbox status
│       └── sandbox-clear.ts  # Clear session permissions
├── tests/
└── vitest.config.ts
```

## Sandboxing Architecture

### Overview

Commands are sandboxed via a **SandboxBackend** interface (`src/sandbox-backend.ts`). The active backend is stored in `app.sandboxBackend` in `state.ts`. All sandbox operations (wrap, update, reset) go through this interface — no code outside `sandbox-backend.ts` calls `SandboxManager` directly.

Two backend classes exist:

1. **`SandboxRuntimeBackend`** (active) — uses `@anthropic-ai/sandbox-runtime` (symlinked from `../sandbox-runtime`). On Linux, this uses **bubblewrap** (`bwrap`) for filesystem isolation and **socat** for network bridging. On macOS, uses **seatbelt** profiles.
2. **`DockerSandboxBackend`** (stub, not wired in) — runs commands inside ephemeral Docker containers. Not yet connected to the extension.

### Backend Interface

```typescript
interface SandboxBackend {
  kind: string;
  checkDependencies(): { errors: string[]; warnings: string[] };
  initialize(config: SandboxRuntimeConfig): Promise<void>;
  wrapCommand(command: string): Promise<string>;
  updateConfig(config: SandboxRuntimeConfig): void;
  reset(): Promise<void>;
}
```

`SandboxRuntimeBackend` is always instantiated. To swap in Docker later, replace the `new SandboxRuntimeBackend()` call sites with a factory or config-driven selection.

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

When `SandboxRuntimeBackend.wrapCommand(command)` calls `SandboxManager.wrapWithSandbox(command)`, it generates a `bwrap` command with:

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

### Key Paths

| Path | Purpose |
|------|---------|
| `sandbox.json` | This project's sandbox config (used when running tests) |
| `<cwd>/.pi/sandbox.json` | Project-local config (highest priority) |
| `~/.pi/agent/sandbox.json` | Global config (fallback) |
| `../sandbox-runtime/` | Symlinked sandbox-runtime package |
| `../pi-sandbox/` | Separate Rust sidecar project (sandlock, not used by pi-bash) |

### Sandbox Limitations on Linux

- **No glob patterns** in bubblewrap — globs are expanded to concrete paths via ripgrep at wrap time
- **Network filtering is proxy-level** — `--unshare-net` provides all-or-nothing isolation; domain allowlists are enforced by the HTTP/SOCKS proxy
- **`find /` traverses freely** — the sandbox makes the filesystem read-only but doesn't restrict which directories can be read (unless `denyRead` is configured). Commands like `find / -name "nvcc"` will work but may be slow or hit permission-denied on kernel-protected paths
- **bwrap creates mount point files** on the host for non-existent deny paths; these are cleaned up by `cleanupBwrapMountPoints()`
- **`denyRead` blocks entire directories** — when `denyRead` lists top-level paths, those directories are hidden via `--tmpfs` mounts. Executables installed under those paths will report "command not found" even though they exist on the host. Check the sandbox config at `<cwd>/.pi/sandbox.json` or `~/.pi/agent/sandbox.json` to see which paths are denied, and add the needed path to `allowRead` or remove the parent from `denyRead`.

### Docker Backend (stub, not wired in)

`DockerSandboxBackend` class exists in `sandbox-backend.ts` but is not connected to the extension. It stubs out:
- `checkDependencies()` — verifies `docker` CLI is available
- `initialize()` — creates `pi-sandbox-net` bridge network
- `wrapCommand()` — generates `docker run --rm` with cwd + /tmp mounts
- `reset()` — removes the sandbox network

To wire it in later: replace `new SandboxRuntimeBackend()` at the two call sites (`session-start.ts`, `sandbox-enable.ts`) with a factory or config-driven selection.

## State Management

### Module State (`state.ts`)

- `app` — mutable container for sandbox enabled flag, active `SandboxBackend`, current config, task ID counter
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

- `bubblewrap` (`bwrap`) — filesystem sandboxing (Linux)
- `socat` — network bridge (Linux)
- `ripgrep` (`rg`) — expand glob deny patterns to concrete paths (Linux)
- `@anthropic-ai/sandbox-runtime` — sandbox orchestration (local symlink)
- `@earendil-works/pi-coding-agent` — pi extension API
