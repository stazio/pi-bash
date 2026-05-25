# bash2 Tool Family — Test Suite

Run these tests in a pi session with the bash2 extension loaded. Each test uses the `bash2`, `bash2_tasks`, `bash2_logs`, `bash2_wait`, and `bash2_kill` tools.

## Core Functionality

### 1. Foreground mode (no timeout)

```
bash2(command: "echo hello")
```

**Expected:** Returns output inline immediately. No `task_id`, no delayed notification.

### 2. Foreground mode — non-zero exit code

```
bash2(command: "exit 7")
```

**Expected:** Returns inline with `exit code: 7` appended. `details.exitCode: 7`.

### 3. Foreground mode — stderr output

```
bash2(command: "echo err >&2")
```

**Expected:** Stderr interleaved with stdout in inline output.

### 4. Background task — exceeds timeout

```
bash2(command: "sleep 12 && echo done", timeout: 5)
```

**Expected:** Returns `task_id`, PID, output file path. "Still running" message. Delayed notification fires on completion.

### 5. Background task — completes within timeout (early completion)

```
bash2(command: "echo fast", timeout: 5)
```

**Expected:** Returns output inline (like foreground). **No delayed notification.**

### 6. Empty output

```
bash2(command: "true", timeout: 5)
bash2(command: "printf ''", timeout: 5)
```

**Expected:** Exit 0, no output. No delayed notification.

### 7. Stderr-only output

```
bash2(command: "echo stderr-only >&2", timeout: 5)
```

**Expected:** Stderr captured in output. No delayed notification.

### 8. Non-zero exit code (background)

```
bash2(command: "echo about to fail; exit 42", timeout: 5)
```

**Expected:** Exit 42 captured. Notification includes exit code.

### 9. Special characters

```
bash2(command: "echo 'tabs:	here	there' && echo 'unicode: 你好 🚀' && echo 'quotes: \"hello\"' && echo 'backslash: \\\\path'", timeout: 5)
```

**Expected:** All characters preserved correctly.

## bash2_tasks

### 10. List running tasks

Start a long task first:
```
bash2(command: "sleep 30", timeout: 15)
bash2_tasks()
```

**Expected:** Shows running task with PID, elapsed time.

### 11. List completed tasks

```
bash2_tasks()
```

**Expected:** Shows completed tasks with exit code, signal, duration. Completed tasks are dismissed (won't reappear on next call).

### 12. No tasks

After all tasks completed/dismissed:
```
bash2_tasks()
```

**Expected:** "No background tasks."

## bash2_logs

### 13. Incremental output

Start a task that produces output over time:
```
bash2(command: "for i in 1 2 3 4 5; do echo \"line $i\"; sleep 1; done", timeout: 15)
bash2_logs(task_id: "task-N")   # call multiple times
```

**Expected:** Each call returns only new output since last call. First call may return "(no new output)" if nothing produced yet.

### 14. Task not found

```
bash2_logs(task_id: "task-999")
```

**Expected:** "Task not found: task-999" with `details.error: true`.

### 15. Completed task logs

After task completes inline (within timeout):
```
bash2_logs(task_id: "task-N")
```

**Expected:** "Task not found" (task was removed from active map after inline return).

## bash2_wait

### 16. Wait for completion

```
bash2(command: "sleep 10 && echo done", timeout: 5)
bash2_wait(task_id: "task-N")
```

**Expected:** Blocks until completion (up to 15s). Returns full output. **No delayed notification fires after this.**

### 17. Wait timeout (still running after 15s)

```
bash2(command: "sleep 30", timeout: 15)
bash2_wait(task_id: "task-N")
```

**Expected:** Returns after 15s with "Still running" message and output so far.

### 18. Wait already-completed task

```
bash2(command: "sleep 10 && echo done", timeout: 15)
# wait for notification
bash2_wait(task_id: "task-N")
```

**Expected:** Returns immediately with full output and exit code.

### 19. Wait non-existent task

```
bash2_wait(task_id: "task-999")
```

**Expected:** "Task not found: task-999" with `details.error: true`.

### 20. Wait on killed task

```
bash2(command: "sleep 100", timeout: 5)
bash2_kill(task_id: "task-N")
bash2_wait(task_id: "task-N")
```

**Expected:** `bash2_wait` returns immediately with `Completed (exit -1)` status. Must not show "Still running" — the wait loop must detect the killed state set by `bash2_kill`, not rely solely on the `proc.on("exit")` handler.

## bash2_kill

### 21. Kill running task

```
bash2(command: "sleep 30", timeout: 15)
bash2_kill(task_id: "task-N")
```

**Expected:** "Task task-N (PID XXXXX) killed." Task shows as `done (exit -1, signal SIGKILL)` in `bash2_tasks`.

### 22. Kill non-existent task

```
bash2_kill(task_id: "task-999")
```

**Expected:** "Task not found: task-999" with `details.error: true`.

### 23. Kill with custom signal

```
bash2(command: "sleep 120", timeout: 5)
bash2_kill(task_id: "task-N", signal: "SIGTERM")
bash2_tasks()
```

**Expected:** "Task task-N (PID XXXXX) sent SIGTERM." Task shows as `done (exit -1, signal SIGTERM)` in `bash2_tasks`. Default (no signal param) uses SIGKILL.

**Regression:** `bash2_tasks` must preserve the signal set by `bash2_kill` (SIGTERM/SIGKILL) and must NOT overwrite it with "gone" in the liveness check.

### 24. Killed task liveness

Immediately after kill:
```
bash2_kill(task_id: "task-N")
bash2_tasks()
```

**Expected:** Killed task shows as `done (exit -1, signal SIGKILL)` immediately. No stale "running" state. Signal name is preserved from `bash2_kill`, not overwritten with "gone".

### 25. Killed task logs

```
bash2_kill(task_id: "task-N")
bash2_tasks()  # purges killed task from map
bash2_logs(task_id: "task-N")
```

**Expected:** "Task not found" (killed task was purged by `bash2_tasks`). Without calling `bash2_tasks` first, `bash2_logs` would return the killed task's output with `done (exit -1, signal SIGKILL)` status matching `bash_tasks`.

## Concurrent Tasks

### 26. Multiple parallel tasks

```
bash2(command: "echo A-start; sleep 3; echo A-mid; sleep 2; echo A-done", timeout: 15)
bash2(command: "echo B-start; sleep 1; echo B-mid; sleep 4; echo B-done", timeout: 15)
bash2(command: "echo C-start; sleep 2; echo C-mid; sleep 1; echo C-done", timeout: 15)
```

**Expected:** All three run in parallel (identical durations in `bash2_tasks`, ~5-7s not ~13s).

## Output File

### 27. Output file readable

After a background task completes:
```
bash2(command: "echo stdout && echo stderr >&2", timeout: 5)
# Check the output file path from the notification
read(path: "/tmp/pi-bash-XXXX/output.log")
```

**Expected:** File contains both stdout and stderr content.

### 28. Output file — empty output

```
bash2(command: "true", timeout: 5)
# Check output file
```

**Expected:** File exists but is empty (0 bytes).

## Timeout Validation

### 29. Timeout too low

```
bash2(command: "echo test", timeout: 0)
```

**Expected:** Validation error: "timeout: must be >= 1".

### 30. Timeout too high

```
bash2(command: "echo test", timeout: 100)
```

**Expected:** Validation error: "timeout: must be <= 15".

## Notification Behavior

### 31. No notification for inline completion

```
bash2(command: "echo inline", timeout: 5)
```

**Expected:** Output returned inline. **No "Background task finished" notification fires afterward.**

### 32. No notification after bash2_wait

```
bash2(command: "sleep 10 && echo done", timeout: 5)
bash2_wait(task_id: "task-N")
```

**Expected:** `bash2_wait` returns full output. **No "Background task finished" notification fires afterward.**

### 33. Notification fires for unattended background task

```
bash2(command: "sleep 12 && echo done", timeout: 5)
# Do NOT call bash2_wait
```

**Expected:** "Background task task-N finished..." notification fires when task completes.

### 34. No notification after bash2_kill

```
bash2(command: "sleep 120", timeout: 5)
bash2_kill(task_id: "task-N")
```

**Expected:** `bash2_kill` returns confirmation. **No "Background task finished" notification fires afterward.**

## Infrastructure (requires session-level actions)

### 35. Reload persistence

1. Start a long background task
2. Run `/reload`
3. Check `bash2_tasks()`

**Expected:** Task re-attached to live PID, still showing as running.

### 36. Session quit cleanup

1. Start a long background task
2. Quit session
3. Check if process is still running

**Expected:** Background process killed on quit.

### 37. Dismissed IDs persist

1. Run several tasks, let them complete
2. Run `bash2_tasks()` (dismisses completed)
3. Run `bash2_tasks()` again

**Expected:** Completed tasks don't reappear.


