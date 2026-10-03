import { closeSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { hostname as osHostname } from "node:os";
import { resolve } from "node:path";

/**
 * Owner information parsed from the content of a lock file.
 *
 * `hostname` is `undefined` for locks written in the legacy, PID-only format.
 */
export interface LockOwner {
  /** PID of the process that created the lock. */
  pid: number;
  /** Hostname of the machine/container that created the lock (absent in legacy locks). */
  hostname?: string;
}

/**
 * What to do with an existing lock file.
 *
 * - `"blocked"`: the lock is considered held; opening must fail.
 * - `"reclaim"`: the lock is stale; it can be removed and re-acquired.
 */
export type LockDecision = "blocked" | "reclaim";

/** Identity of the current process, plus the means to probe other PIDs. Injectable for tests. */
export interface LockContext {
  /** PID of the current process. */
  pid: number;
  /** Hostname of the current machine/container. */
  hostname: string;
  /** Whether the lock file path is currently held by this process (see {@link heldLocks}). */
  heldByThisProcess: boolean;
  /** Liveness probe for a PID. */
  isAlive: (pid: number) => boolean;
}

/**
 * Lock-file paths (resolved with `path.resolve()`) currently held by *this
 * process*.
 *
 * This is what tells a genuine double-open in the same process (path is in the
 * set: blocked) apart from a lock left behind by a previous incarnation of the
 * process that happens to have the same PID, e.g. a restarted Docker container
 * where the process is PID 1 again (set is empty after a restart: reclaim).
 *
 * Limitation: the set is module-level, so each `worker_threads` worker has its
 * own copy. See {@link FileLock} for the full list of limitations.
 */
const heldLocks = new Set<string>();

/**
 * Parse the content of a lock file.
 *
 * Two formats are understood:
 *
 * - current: `pid:hostname`. The content is trimmed (trailing newline), then
 *   split at the **first** `:` only, so a hostname may itself contain `:`.
 * - legacy: just `pid` (no `:`), written by earlier versions. The result has
 *   no `hostname`.
 *
 * @returns the parsed owner, or `null` when the PID is missing or non-numeric
 *   (empty or garbage content). Callers treat `null` as a stale lock, which is
 *   the historical behaviour for unparseable content.
 */
export function parseLockContent(content: string): LockOwner | null {
  const trimmed = content.trim();
  const separator = trimmed.indexOf(":");
  const pidText = separator === -1 ? trimmed : trimmed.slice(0, separator);
  const pid = parseInt(pidText, 10);
  if (isNaN(pid)) {
    return null;
  }
  // An empty hostname ("123:") carries no information: treat it as legacy.
  const hostname = separator === -1 ? "" : trimmed.slice(separator + 1);
  return hostname === "" ? { pid } : { pid, hostname };
}

/**
 * Decide whether an existing, parseable lock is still held or can be reclaimed.
 *
 * | Lock content      | Condition                                       | Result      |
 * |-------------------|-------------------------------------------------|-------------|
 * | legacy (PID only) | PID not alive                                   | reclaim     |
 * | legacy (PID only) | PID alive, including our own PID                | **blocked** |
 * | `pid:hostname`    | hostname differs from ours                      | **blocked** |
 * | `pid:hostname`    | same hostname, other PID, PID alive             | **blocked** |
 * | `pid:hostname`    | same hostname, other PID, PID dead              | reclaim     |
 * | `pid:hostname`    | same hostname, our PID, path in the registry    | **blocked** |
 * | `pid:hostname`    | same hostname, our PID, path not in the registry| reclaim     |
 *
 * Rationale:
 * - A legacy lock has no hostname, so it cannot be told apart from a lock held
 *   by someone else: it is only reclaimed when its PID is dead.
 * - A PID from another hostname belongs to another PID namespace (another
 *   machine or container) and proves nothing, so the lock is never reclaimed.
 * - Our own PID with an empty registry can only be a lock left by a previous
 *   incarnation of this process (a container restart reuses PID 1): reclaim.
 *   With the path in the registry it is a real double open: blocked.
 *
 * This function is pure: all environment access goes through `context`.
 */
export function decideLockAction(owner: LockOwner, context: LockContext): LockDecision {
  if (owner.hostname === undefined) {
    return context.isAlive(owner.pid) ? "blocked" : "reclaim";
  }
  if (owner.hostname !== context.hostname) {
    return "blocked";
  }
  if (owner.pid === context.pid) {
    return context.heldByThisProcess ? "blocked" : "reclaim";
  }
  return context.isAlive(owner.pid) ? "blocked" : "reclaim";
}

/**
 * Single-process file lock for Pocket DB.
 *
 * Creates a `<dbPath>.lock` file on acquire and removes it on release.
 *
 * **File format.** The lock file contains `pid:hostname` (e.g. `1:3f9c2a1b7d4e`),
 * so that a lock can be attributed to a PID *and* to the machine/container that
 * wrote it. Locks written by earlier versions contain only the PID and are still
 * understood (see {@link parseLockContent}).
 *
 * **Registry.** The lock-file paths held by this process are tracked in a
 * module-level set, added on successful acquisition and removed on release. It
 * lets a restarted process (same PID, e.g. PID 1 in Docker, empty registry)
 * reclaim its own previous lock, while a second open of the same path in the
 * same process (path in the registry) is still refused.
 *
 * **Conflicts.** The full decision table is documented on {@link decideLockAction}.
 * A lock that is still considered held makes `acquire` throw, naming the lock
 * path and the PID/hostname found in it.
 *
 * **Limitations** (a stale lock that survives must be deleted manually; there is
 * no TTL, heartbeat or `force` option):
 * 1. `worker_threads`: each worker has its own registry. Workers opening the
 *    same file share PID and hostname but see an empty registry, so one worker
 *    may wrongly reclaim another worker's lock.
 * 2. Two containers with the same fixed hostname, the same PID and a shared
 *    volume would reclaim each other's lock. Sharing a volume between instances
 *    is not supported by a simple file lock anyway.
 * 3. A container recreated with a new hostname on a persistent volume finds the
 *    old lock still held. This is the safe behaviour: delete the lock file.
 */
export class FileLock {
  private constructor(private readonly lockPath: string) {}

  /**
   * Acquire the lock for the database at `dbPath`.
   *
   * @throws if the lock is held (see {@link decideLockAction}) or cannot be created.
   */
  static acquire(dbPath: string): FileLock {
    const lock = new FileLock(`${dbPath}.lock`);
    lock.tryAcquire();
    return lock;
  }

  /** Remove the lock file and forget it in the in-memory registry. Safe to call on any path. */
  release(): void {
    heldLocks.delete(resolve(this.lockPath));
    try {
      unlinkSync(this.lockPath);
    } catch {
      // Ignore if the file was already removed (e.g. by a forced cleanup).
    }
  }

  private tryAcquire(): void {
    // Use a loop instead of recursion to avoid a stack overflow if the lock
    // file cannot be removed (e.g. permission error caught silently below).
    const MAX_RETRIES = 3;
    const key = resolve(this.lockPath);
    const hostname = osHostname();

    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      // Attempt an exclusive create — succeeds only if the file does not exist.
      let fd: number | undefined;
      try {
        fd = openSync(this.lockPath, "wx");
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
          throw err;
        }
      }

      if (fd !== undefined) {
        try {
          writeSync(fd, `${process.pid}:${hostname}`);
        } catch (err) {
          // Do not leave an empty/partial lock file behind (it would block the
          // next open until it is judged stale) and do not register it.
          closeSync(fd);
          try {
            unlinkSync(this.lockPath);
          } catch {
            // Best effort.
          }
          throw err;
        }
        closeSync(fd);
        heldLocks.add(key);
        return;
      }

      // Lock file already exists — determine whether it is still held.
      let owner: LockOwner | null = null;

      try {
        owner = parseLockContent(readFileSync(this.lockPath, "utf8"));
      } catch {
        // Cannot read the lock file; treat as stale.
      }

      // Unreadable or unparseable content (owner === null) is treated as stale,
      // exactly as before the hostname was added to the lock file.
      if (
        owner !== null &&
        decideLockAction(owner, {
          pid: process.pid,
          hostname,
          heldByThisProcess: heldLocks.has(key),
          isAlive: isProcessAlive
        }) === "blocked"
      ) {
        const where = owner.hostname === undefined ? "" : ` on host "${owner.hostname}"`;
        throw new Error(
          `Cannot open database: already in use by process ${owner.pid}${where}. ` +
          `Close the other connection first, or delete "${this.lockPath}" ` +
          `if that process has crashed.`
        );
      }

      // Stale lock — remove it and retry.
      try {
        unlinkSync(this.lockPath);
      } catch {
        // Another process may have cleaned it up concurrently; proceed.
      }
    }

    throw new Error(
      `Cannot open database: failed to acquire lock "${this.lockPath}" after ${MAX_RETRIES} attempts.`
    );
  }
}

/**
 * Whether a process with this PID exists on this machine.
 *
 * Signal 0 checks for existence without sending a real signal. `ESRCH` means
 * the process does not exist; `EPERM` means it exists but belongs to another
 * user (we are not allowed to signal it), so it is alive. Any other error is
 * treated as "not alive", as before.
 */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}
