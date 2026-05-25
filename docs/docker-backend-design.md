# Docker Backend Design — Long-Lived Container

## Core idea

One active container, started at init, lives for the session. Every command
runs inside it via `docker exec`. When sandbox config changes (e.g.
sandbox_ask grants a new path), a new container is created and old tasks
continue running in the old container until they finish naturally.

Multiple config changes produce multiple containers. At most one is active;
the rest are orphans waiting for their last task to exit.

```
After 3 updateConfig calls:

  Container A (orphan)    Container B (orphan)    pi-sandbox (active)
  ┌──────────────┐        ┌──────────────┐        ┌──────────────┐
  │ task-7       │        │ task-12      │        │ new commands │
  │ (finishing)  │        │ (finishing)  │        │ go here      │
  └──────────────┘        └──────────────┘        └──────────────┘
  task-7 exits            task-12 exits
  → last task? yes        → last task? yes
  → docker rm A           → docker rm B
```

## Backend state

```typescript
class DockerSandboxBackend {
  private activeContainerId: string | null = null;   // always "pi-sandbox"
  private orphanedContainerIds: Set<string> = new Set();
  private containerTaskCounts: Map<string, number> = new Map();  // containerId → running task count
  private currentConfig: SandboxRuntimeConfig | null = null;
}
```

`containerTaskCounts` tracks how many running tasks each container has.
Incremented when a background task is created, decremented when it exits.
Used by `maybeCleanupOrphan` to decide if a container is empty — no access
to the external tasks map needed.

## Container naming

- Active container: always `pi-sandbox`
- Orphaned containers: `pi-sandbox-old-{Date.now()}`

## Container lifecycle

### `initialize(config)`

1. `docker rm -f pi-sandbox` — clean stale container from crashed sessions
2. `docker pull <image>` if not present locally
3. Build volume mounts from config:
   - `allowWrite` paths → `--volume <path>:<path>:rw`
   - `allowRead` paths → `--volume <path>:<path>:ro`
   - Everything else is invisible (container rootfs is the isolation boundary)
4. Start detached container:
   ```
   docker run -d \
     --name pi-sandbox \
     --network=none \
     --volume <mounts from config> \
     --env PATH=/usr/local/bin:/usr/bin:/bin \
     --env HOME=/root \
     <image> \
     tail -f /dev/null
   ```
   `tail -f /dev/null` keeps it alive indefinitely.
5. Wait for container healthy (`docker inspect --format '{{.State.Running}}'`)
6. `this.activeContainerId = "pi-sandbox"`
7. `this.currentConfig = config`

### `wrapCommand(command)`

Always targets the active container:

```
docker exec -i {this.activeContainerId} sh -c "<command>"
```

Host side flows unchanged:
- **Foreground**: `pi.exec("bash", ["-c", wrapped])` — blocks until docker exec exits
- **Background**: `spawn("bash", ["-c", wrapped])` — host process = docker exec process, stays alive while inner command runs

### `updateConfig(newConfig)` — multi-container transition

Docker can't change mounts on a running container. Create a new container,
let old tasks finish in the old one. This method blocks until the new
container is healthy — callers (`sandbox-ask`, `sandbox-config`) are async.

1. Compare mounts with `this.currentConfig` — if identical, no-op
2. Start new container with new mounts under a temporary name:
   `docker run -d --name pi-sandbox-new <new mounts> ...`
3. Wait for healthy (`docker inspect --format '{{.State.Running}}'`)
4. Rename old active container to orphan:
   `docker rename pi-sandbox pi-sandbox-old-{Date.now()}`
5. Rename new container to active:
   `docker rename pi-sandbox-new pi-sandbox`
6. Add old container ID to `this.orphanedContainerIds`
7. `this.containerTaskCounts.set(oldId, 0)` — tasks will be counted as they
   are discovered (or start at 0 if all were foreground)
8. `this.containerTaskCounts.set("pi-sandbox", 0)`
9. `this.currentConfig = newConfig`

`activeContainerId` is never null — the swap (steps 4–5) is atomic from
the perspective of `wrapCommand`. Old background tasks keep running — their
docker exec processes are bound to the container by ID, not name.

Old tasks run with stale mounts — newly granted paths aren't available to
them. That's fine, they were sandboxed under the old rules.

### `incrementTaskCount(containerId)` / `decrementTaskCount(containerId)`

Called by `bash.ts` when a background task is created or exits.

- `incrementTaskCount`: `this.containerTaskCounts.set(id, (count || 0) + 1)`
- `decrementTaskCount`: `this.containerTaskCounts.set(id, Math.max(0, count - 1))`

### `maybeCleanupOrphan(containerId)`

Called whenever a background task exits (after `decrementTaskCount`).
Checks if an orphaned container has no more live tasks and removes it.

1. If `containerId` is not in `this.orphanedContainerIds`, return
2. If `this.containerTaskCounts.get(containerId) > 0`, return
3. `docker stop {containerId}` + `docker rm {containerId}`
4. `this.orphanedContainerIds.delete(containerId)`
5. `this.containerTaskCounts.delete(containerId)`

### `reset()`

1. `SIGTERM` all running background task PIDs
2. Collect all container IDs: `[this.activeContainerId, ...this.orphanedContainerIds]`
3. For each: `docker stop {id}` then `docker rm {id}` (ignore errors)
4. `this.activeContainerId = null`
5. `this.orphanedContainerIds.clear()`

### Session reload cleanup

On `session_start`, restored tasks from saved state may reference old
container IDs. Prune orphans:

1. Collect all container IDs referenced by restored running tasks
   (`exitCode === null` and `containerId !== null`)
2. Find all host containers matching `pi-sandbox-old-*` pattern
3. For each orphan container NOT in the referenced set:
   `docker stop` + `docker rm`
4. For referenced orphan containers: add to `this.orphanedContainerIds`
5. Start fresh active container `pi-sandbox` with current config
   (same as `initialize`)

After N reloads with live tasks: at most N+1 containers (1 active + N
orphaned). Orphans are removed as their tasks finish.

## Task tracking

Add `containerId` to `BackgroundTask` in `state.ts`:

```typescript
export interface BackgroundTask {
  // ... existing fields
  containerId: string | null;  // which container this task runs in
}
```

Set when the task is created in `bash.ts`:
```typescript
task.containerId = app.sandboxBackend?.activeContainerId ?? null;
```

Persisted via `pi.appendEntry("bash-tasks", ...)` so it survives reloads.

## Task exit → orphan cleanup hook

In `bash.ts`, the `proc.on("exit", ...)` handler already runs when a
background task's docker exec process exits. Add decrement + cleanup:

```typescript
// When creating a background task:
if (task.containerId) {
  app.sandboxBackend?.incrementTaskCount(task.containerId);
}

// When task exits (proc.on("exit"), bash_kill, or dead task discovered):
if (task.containerId) {
  app.sandboxBackend?.decrementTaskCount(task.containerId);
  app.sandboxBackend?.maybeCleanupOrphan(task.containerId);
}
```

Called in three places:
- `bash.ts` `proc.on("exit")` — natural exit
- `bash_kill` — explicit kill
- `bash_logs`/`bash_wait` — dead task discovered (PID gone)

## Interface change

`updateConfig` becomes async, orphan management methods added:

```typescript
export interface SandboxBackend {
  kind: string;
  activeContainerId: string | null;  // read-only accessor

  checkDependencies(): { errors: string[]; warnings: string[] };
  initialize(config: SandboxRuntimeConfig): Promise<void>;
  wrapCommand(command: string): Promise<string>;
  updateConfig(config: SandboxRuntimeConfig): Promise<void>;  // was sync
  incrementTaskCount(containerId: string): void;
  decrementTaskCount(containerId: string): void;
  maybeCleanupOrphan(containerId: string): void;
  reset(): Promise<void>;
}
```

`SandboxRuntimeBackend` no-ops:
- `updateConfig` delegates to `SandboxManager.updateConfig` (sync, wrapped in Promise.resolve)
- `incrementTaskCount`, `decrementTaskCount`, `maybeCleanupOrphan` are no-ops (no containers to manage)
- `activeContainerId` returns `null`

## PID / signal semantics

The tracked PID is the **host-side `docker exec` process**, not the container process.

- `process.kill(pid, "SIGTERM")` → kills docker exec → docker exec terminates the container process → both exit
- Exit code propagates through docker exec to the host process
- `isProcessAlive(pid)` checks the host docker exec process

## Log files

No changes needed. Task output logs live on the host in
`/tmp/pi-bash-*/output.log`, written by the host-side docker exec process
via `createWriteStream`. Old tasks → old docker exec processes → keep
writing to their host log files. New tasks → new docker exec processes →
new host log files. Container recreation doesn't affect log files.

## Environment

Set at container creation via `--env` flags. Minimal set:
- `PATH`, `HOME`, `LANG`, `TERM`, `USER`

Per-command env passthrough is possible later (`docker exec -e KEY=VAL`).

## Working directory

Container created with `--workdir <cwd>`. Each `docker exec` inherits it.
For commands that `cd`, the container's working directory is per-exec
(no state leakage between commands).

## Mount construction

Paths are mounted at the same absolute location inside the container —
no path translation needed.

```typescript
function buildMountArgs(config: SandboxRuntimeConfig): string[] {
  const args: string[] = [];
  for (const p of config.filesystem.allowWrite) {
    args.push(`--volume ${p}:${p}:rw`);
  }
  for (const p of config.filesystem.allowRead ?? []) {
    args.push(`--volume ${p}:${p}:ro`);
  }
  return args;
}
```

## Image

Configurable via `PI_SANDBOX_DOCKER_IMAGE` env var. Default `debian:13`.
User can pre-build an image with common dev tools (node, python, git, etc.)
and point the env var at it.

## Open questions

1. **Container health timeout** — how long to wait for `docker run -d` to become healthy before failing?
2. **Image pull failure** — fail fast or fall back to a pre-cached image?
3. **Privileged mode** — some tools need `/dev` access, sysfs, etc. Should we support `--privileged` or specific `--device` flags?
4. **User mapping** — run as root in container or map host UID/GID via `--user`?
5. **Orphaned container TTL** — if a task's process reference is lost (e.g. crash), how long before we force-clean an orphaned container?
