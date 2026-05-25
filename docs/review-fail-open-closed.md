# Fail-Open vs Fail-Closed Audit

## Principle

A sandbox should **fail closed** — any error in sandbox setup, config loading, or backend initialization should result in commands being blocked or the sandbox being disabled, never in commands running unsandboxed.

## Findings

### FO-1: `session-start.ts` — sandbox init failure leaves `app.sandboxEnabled = false` (Correct: Fail-Closed)

**Location:** `src/handlers/session-start.ts`

```ts
try {
    app.currentSandboxConfig = config;
    app.sandboxBackend = backend;
    await backend.setConfig(getEffectiveConfig(config));
    app.sandboxEnabled = true;  // only set AFTER successful init
} catch (err) {
    ctx.ui.notify(`Sandbox init failed: ...`, "error");
    // sandboxEnabled stays false → commands run unsandboxed
}
```

**Verdict:** ⚠️ **Fail-OPEN**. When sandbox init fails, `app.sandboxEnabled` stays `false`, so `bash.ts` takes the unsandboxed path:
```ts
const proc = app.sandboxEnabled && app.sandboxBackend
    ? app.sandboxBackend.runCommand(command, ctx.cwd)
    : spawn("bash", ["-c", command], { cwd: ctx.cwd, ... });
```

Commands run **completely unsandboxed** when the backend fails to initialize. The user gets a notification but execution continues without any sandbox.

**Risk:** High. Docker pull fails, bwrap missing, config parse error → all commands run raw.

**Fix:** Either fail the entire session start, or explicitly warn that commands will run unsandboxed. Consider a `--sandbox-strict` flag that aborts on init failure.

---

### FO-2: `bash.ts` — `app.sandboxBackend` null check (Correct: Fail-Closed)

**Location:** `src/tools/bash.ts`

```ts
const proc = app.sandboxEnabled && app.sandboxBackend
    ? app.sandboxBackend.runCommand(command, ctx.cwd)
    : spawn("bash", ["-c", command], ...);
```

**Verdict:** ⚠️ **Fail-OPEN**. If `app.sandboxEnabled` is `true` but `app.sandboxBackend` is somehow null (race condition, reset during execution), falls through to unsandboxed spawn.

**Risk:** Low. The only path that sets `sandboxEnabled = false` also sets `sandboxBackend = null` (shutdown), at which point no commands should be running. However, if `reset()` is called mid-execution (e.g., config reload), this could happen.

**Fix:** Add a guard: if `sandboxEnabled && !sandboxBackend`, throw an error rather than running unsandboxed.

---

### FO-3: `DockerSandboxBackend.runCommand` — throws if not initialized (Correct: Fail-Closed)

**Location:** `src/sandbox-backend-docker.ts`

```ts
runCommand(command: string, cwd: string): ChildProcess {
    const containerId = this._activeContainerId;
    if (!containerId) {
        throw new Error("Docker sandbox not initialized");
    }
    // ...
}
```

**Verdict:** ✅ **Fail-Closed**. Throws if container isn't ready. Command doesn't execute.

**Risk:** None.

---

### FO-4: `SandboxRuntimeBackend.runCommand` — no guard (Potential: Fail-Open)

**Location:** `src/sandbox-backend-runtime.ts`

```ts
runCommand(command: string, cwd: string): ChildProcess {
    const wrapped = SandboxManager.wrapWithSandbox(command);
    return spawn("bash", ["-c", wrapped], { cwd, stdio: ["ignore", "pipe", "pipe"] });
}
```

**Verdict:** ⚠️ **Depends on SandboxManager**. If `SandboxManager` wasn't initialized (setConfig never called), `wrapWithSandbox` might return the command unwrapped or throw. Unknown behavior — depends on the sandbox-runtime library.

**Risk:** Medium. If `wrapWithSandbox` returns the raw command when not initialized, commands run unsandboxed.

**Fix:** Add `if (!this.initialized) throw new Error("Sandbox not initialized")` guard.

---

### FO-5: `docker-file-proxy.ts` — `copyToTemp` returns null on failure (Correct: Fail-Open for reads)

**Location:** `src/handlers/docker-file-proxy.ts`

```ts
copyToTemp(containerPath: string): string | null {
    if (!this.existsInContainer(containerPath)) {
        log(`${containerPath} not in container, skipping`);
        return null;  // ← falls back to host path
    }
    // ...
}
```

**Verdict:** ⚠️ **Fail-OPEN**. When `copyToTemp` returns `null`, the tool_call interceptor doesn't redirect `input.path`, so the core tool reads from the **host** filesystem instead of the container. The agent sees host files, not container files.

**Risk:** Medium. Agent reads stale host files instead of container state. Doesn't break security (still sandboxed) but breaks correctness.

**Fix:** Return an error result instead of silently falling through: `{ block: true, reason: "Failed to copy file from container" }`.

---

### FO-6: `docker-file-proxy.ts` — `syncBack` silently catches all errors (Correct: Fail-Open for writes)

**Location:** `src/handlers/docker-file-proxy.ts`

```ts
syncBack(containerPath: string): void {
    // ...
    try {
        execSync(`docker cp "${sourcePath}" ${this.containerId}:${containerPath}`, { ... });
    } catch {
        // best-effort  ← silently drops write failures
    }
}
```

**Verdict:** ⚠️ **Fail-OPEN**. Write failures are silently swallowed. The core tool reports success, but the file wasn't actually written to the container. The agent thinks the file exists in the container but it doesn't.

**Risk:** High. Data loss — writes appear to succeed but don't persist in the container.

**Fix:** Log the error and return a failure indicator. The `tool_result` interceptor should propagate errors back to the tool result.

---

### FO-7: `tool-call.ts` — proxy not initialized (Correct: Fail-Open)

**Location:** `src/handlers/tool-call.ts`

```ts
const proxy = app.dockerFileProxy;
if (!proxy) {
    if (app.sandboxBackend?.kind === "docker") {
        log("proxy not initialized yet");
    }
    return;  // ← falls through to host filesystem
}
```

**Verdict:** ⚠️ **Fail-OPEN**. When Docker backend is active but proxy isn't initialized (race condition, containerId null), file operations fall through to the host filesystem. Agent reads/writes host files instead of container files.

**Risk:** Medium. Same as FO-5 — correctness issue, not security.

**Fix:** Block the operation with an error message if proxy isn't ready.

---

### FO-8: `bash-kill.ts` — process group kill fallback (Correct: Fail-Closed)

**Location:** `src/tools/bash-kill.ts`

```ts
try {
    process.kill(-task.pid, sig);  // process group
} catch {
    try {
        process.kill(task.pid, sig);  // single PID
    } catch {
        // already dead
    }
}
```

**Verdict:** ✅ **Fail-Closed**. Tries process group first, falls back to single PID. If both fail, process is already dead. Task is marked as killed regardless.

**Risk:** None.

---

### FO-9: `session-shutdown.ts` — reset failure caught (Correct: Fail-Closed)

**Location:** `src/handlers/session-shutdown.ts`

```ts
try { await app.sandboxBackend.reset(); } catch {}
```

**Verdict:** ✅ **Acceptable**. Shutdown cleanup is best-effort. Containers will be cleaned up on next startup by stale container cleanup.

**Risk:** Low. Orphaned containers persist until next startup.

---

### FO-10: `bash-kill.ts` — negative PID kills wrong process group (Bug: Security)

**Location:** `src/tools/bash-kill.ts`

```ts
process.kill(-task.pid, sig);
```

**Verdict:** ⚠️ **Fail-OPEN (security)**. Negative PID sends signal to the **entire process group**, which may include unrelated processes sharing the same PGID. In Docker, this is less risky (container isolation), but with the runtime backend (bwrap), the process group may include the pi process itself or other sandboxed commands.

**Risk:** Medium. Could kill unrelated background tasks or the pi process itself.

**Fix:** Use positive PID for single-process kill. Process group kill is only needed if the command spawned child processes that need cleanup.

---

## Summary

| ID | Component | Direction | Risk | Status |
|---|---|---|---|---|
| FO-1 | session-start init failure | **Fail-OPEN** | High | Needs fix |
| FO-2 | bash.ts null backend | **Fail-OPEN** | Low | Guard needed |
| FO-3 | docker runCommand | ✅ Fail-Closed | None | OK |
| FO-4 | runtime runCommand | ⚠️ Unknown | Medium | Guard needed |
| FO-5 | proxy copyToTemp null | **Fail-OPEN** | Medium | Error needed |
| FO-6 | proxy syncBack silent | **Fail-OPEN** | High | Error needed |
| FO-7 | proxy not initialized | **Fail-OPEN** | Medium | Block needed |
| FO-8 | bash-kill fallback | ✅ Fail-Closed | None | OK |
| FO-9 | shutdown reset catch | ✅ Best-effort | Low | OK |
| FO-10 | negative PID kill | ⚠️ Security | Medium | Review needed |
