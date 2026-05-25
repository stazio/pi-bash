# Foreground vs Background Design Review

## Current Design

Two separate execution paths in `bash.ts`:

```
bash.execute(command, timeout)
  ├─ timeout === undefined → FOREGROUND path
  │   ├─ spawn directly
  │   ├─ collect stdout/stderr in memory
  │   ├─ await exit
  │   └─ return output inline
  │
  └─ timeout !== undefined → BACKGROUND path
      ├─ mkdtemp + createWriteStream
      ├─ spawn + pipe to file
      ├─ tasks.set(id, task)
      ├─ persistTasks(pi)
      ├─ await Promise.race([exit, timeout])
      ├─ if done → return output inline (like foreground)
      └─ if running → return task_id
```

## Problems

### 1. Duplicated logic

Both paths do the same thing for short commands: spawn, collect output, return inline. The background path just has extra overhead (temp files, task tracking) that it sheds when the command completes within the timeout.

**Duplicated code:**
- Sandbox backend selection (`app.sandboxEnabled && app.sandboxBackend ? ...`)
- Process spawning
- Output collection & truncation
- Exit code handling

### 2. Inconsistent behavior

| Behavior | Foreground | Background |
|---|---|---|
| Output collection | In-memory string | File + stream |
| Signal handling | `signal?.addEventListener("abort")` | None |
| Task tracking | None | `tasks.set()` + `persistTasks()` |
| Exit handler | Promise resolve | `proc.on("exit")` → `tasks.delete()` |
| Double-delete bug | N/A | Yes (exit handler + inline path) |
| Log position | N/A | Deleted on exit (breaks bash_logs) |
| Notification | N/A | Deferred notification timer |
| Cleanup | N/A | `rm(tmpDir)` on inline completion |

### 3. The timeout parameter is a lie

`timeout` doesn't control how long the command runs — it controls whether the command goes through the foreground or background path. A "foreground" command can run forever (no timeout). A "background" command with `timeout: 1` that finishes in 0.5s returns inline like a foreground command.

The parameter should be renamed or the design should be: **everything is a background task, timeout controls whether we wait or return immediately.**

### 4. Race condition in background exit handler

```ts
proc.on("exit", () => {
    tasks.delete(id);          // fires asynchronously
    lastLogPosition.delete(id);
    persistTasks(pi);
});

// later, in the same function:
if (task.exitCode !== null) {
    tasks.delete(id);          // double-delete
    lastLogPosition.delete(id);
}
```

The exit handler fires asynchronously. If the command completes before `await Promise.race`, the exit handler has already deleted the task from the map. The inline completion path then tries to delete it again (harmless but indicates the race).

More importantly, `bash_logs` or `bash_wait` called during this window get "Task not found".

### 5. `lastLogPosition.delete(id)` on exit

When the exit handler fires, it deletes the log position. This means `bash_logs` can't read the final output of a task that just completed — it gets "Task not found" instead.

### 6. Process group kill issue

`bash-kill.ts` uses `process.kill(-task.pid, sig)` (negative PID = process group). This kills ALL processes in the group, which may include:
- Other background tasks sharing the PGID
- The pi process itself (if PGID leaked)
- Unrelated system processes (if PGID collision)

Foreground commands don't have this issue because they're not tracked in the task map.

## Proposed Design

**Single path: everything is a background task.**

```
bash.execute(command, timeout)
  └─ executeBackground(command, timeout)
      ├─ id = nextId()
      ├─ tmpDir = mkdtemp()
      ├─ proc = spawn(command)
      ├─ task = { id, command, pid, outputFile, exitCode: null }
      ├─ tasks.set(id, task)
      ├─ proc.on("exit") → set exitCode, stream.end()
      ├─ await Promise.race([exit, setTimeout(timeout)])
      ├─ if exitCode !== null
      │   ├─ output = readFile(outputFile)
      │   ├─ tasks.delete(id)
      │   ├─ rm(tmpDir)
      │   └─ return output inline  ← same as current foreground
      └─ else
          ├─ setup deferred notification
          └─ return task_id  ← caller manages with bash_logs/bash_wait
```

**Benefits:**
- Single code path, no duplication
- Consistent behavior for all commands
- No race between foreground/background paths
- Exit handler only sets state, never deletes from map
- Deletion happens in one place: inline completion or bash_kill/bash_tasks

**Trade-offs:**
- Every command creates a temp dir/file (even `echo hello`)
- Every command gets a task ID (even if never used)
- Slightly more overhead for simple commands

**Mitigation:** The overhead is negligible. `mkdtemp` + `createWriteStream` is fast, and cleanup happens immediately on inline completion.

## Recommendations

1. **Merge foreground into background path** — single `executeBackground` function
2. **Exit handler only sets state** — never `tasks.delete()` or `lastLogPosition.delete()`
3. **Single deletion point** — inline completion, `bash_kill`, or `bash_tasks` (cleanup of completed tasks)
4. **Keep completed tasks in map** — until `bash_tasks` cleans them up or session ends
5. **Remove `timeout` parameter semantics** — rename to `wait` or make it always-present with a default
6. **Fix process group kill** — use positive PID, or create a new process group explicitly with `setpgid`
