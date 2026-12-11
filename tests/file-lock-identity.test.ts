import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { pocketDb } from "../src/index.js";
import {
  FileLock,
  decideLockAction,
  parseLockContent,
  type LockContext,
  type LockOwner
} from "../src/storage/file-lock.js";

/**
 * Tests for the `pid:hostname` lock format and the "own PID" reclaim logic
 * (restarted container reusing PID 1). The decision table is documented on
 * `decideLockAction`; every row is covered below, both as a pure function and
 * end to end through `pocketDb()` / `FileLock`.
 */

const tempDirectories: string[] = [];

/**
 * Creates a temporary directory, removed after each test.
 *
 * @param parent Directory to create it in (defaults to the OS temp directory).
 */
function createTempDirectory(parent: string = tmpdir()): string {
  const directory = mkdtempSync(join(parent, "pocket-db-"));
  tempDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/** A PID that is guaranteed dead: the PID of a child process that already exited. */
const DEAD_PID = spawnSync(process.execPath, ["-e", ""]).pid;

/** A PID that is alive and is not ours: our parent process. */
const OTHER_LIVE_PID = process.ppid;

const HOST = hostname();
const OTHER_HOST = `${HOST}-other`;

function lockPathOf(dbPath: string): string {
  return `${dbPath}.lock`;
}

/** Plant a lock file with arbitrary content next to `dbPath`. */
function plantLock(dbPath: string, content: string): void {
  writeFileSync(lockPathOf(dbPath), content);
}

/** Open then close the database at `dbPath`, asserting that opening succeeds. */
function assertOpens(dbPath: string): void {
  pocketDb({ path: dbPath }).close();
  assert.ok(!existsSync(lockPathOf(dbPath)), "lock file should be removed after close()");
}

function assertBlocked(dbPath: string, expected: RegExp = /already in use/): void {
  assert.throws(() => pocketDb({ path: dbPath }), expected);
}

describe("file lock: content format", () => {
  it("writes pid:hostname to the lock file", () => {
    const path = join(createTempDirectory(), "test.pdb");
    const db = pocketDb({ path });

    assert.equal(readFileSync(lockPathOf(path), "utf8"), `${process.pid}:${HOST}`);

    db.close();
  });
});

describe("parseLockContent", () => {
  it("parses the pid:hostname format", () => {
    assert.deepEqual(parseLockContent("1234:my-host"), { pid: 1234, hostname: "my-host" });
  });

  it("parses the legacy PID-only format (no hostname)", () => {
    assert.deepEqual(parseLockContent("1234"), { pid: 1234 });
  });

  it("ignores a trailing newline in both formats", () => {
    assert.deepEqual(parseLockContent("1234:my-host\n"), { pid: 1234, hostname: "my-host" });
    assert.deepEqual(parseLockContent("1234\n"), { pid: 1234 });
  });

  it("splits at the first ':' only, so a hostname may contain ':'", () => {
    assert.deepEqual(parseLockContent("1:fe80::1"), { pid: 1, hostname: "fe80::1" });
  });

  it("returns null for unparseable content", () => {
    assert.equal(parseLockContent(""), null);
    assert.equal(parseLockContent("not-a-pid"), null);
    assert.equal(parseLockContent("abc:my-host"), null);
    assert.equal(parseLockContent(":my-host"), null);
  });

  it("treats an empty hostname as a legacy lock", () => {
    assert.deepEqual(parseLockContent("1234:"), { pid: 1234 });
  });
});

describe("decideLockAction (decision table)", () => {
  const OURS = 100;
  const OTHER = 200;

  function context(overrides: Partial<LockContext> = {}): LockContext {
    return {
      pid: OURS,
      hostname: "ours",
      heldByThisProcess: false,
      isAlive: () => false,
      ...overrides
    };
  }

  const alive = (...pids: number[]) => (pid: number) => pids.includes(pid);

  function decide(owner: LockOwner, overrides?: Partial<LockContext>) {
    return decideLockAction(owner, context(overrides));
  }

  it("legacy, PID not alive: reclaim", () => {
    assert.equal(decide({ pid: OTHER }), "reclaim");
  });

  it("legacy, PID alive: blocked", () => {
    assert.equal(decide({ pid: OTHER }, { isAlive: alive(OTHER) }), "blocked");
  });

  it("legacy, our own PID alive: blocked, whatever the registry says", () => {
    assert.equal(decide({ pid: OURS }, { isAlive: alive(OURS) }), "blocked");
    assert.equal(decide({ pid: OURS }, { isAlive: alive(OURS), heldByThisProcess: true }), "blocked");
  });

  it("different hostname: blocked, even when the PID is dead or equals ours", () => {
    assert.equal(decide({ pid: OTHER, hostname: "elsewhere" }), "blocked");
    assert.equal(decide({ pid: OURS, hostname: "elsewhere" }), "blocked");
    assert.equal(decide({ pid: OURS, hostname: "elsewhere" }, { heldByThisProcess: true }), "blocked");
  });

  it("same hostname, other PID alive: blocked", () => {
    assert.equal(decide({ pid: OTHER, hostname: "ours" }, { isAlive: alive(OTHER) }), "blocked");
  });

  it("same hostname, other PID dead: reclaim", () => {
    assert.equal(decide({ pid: OTHER, hostname: "ours" }), "reclaim");
  });

  it("same hostname, our PID, path in the registry: blocked", () => {
    assert.equal(decide({ pid: OURS, hostname: "ours" }, { heldByThisProcess: true }), "blocked");
  });

  it("same hostname, our PID, path not in the registry: reclaim", () => {
    assert.equal(decide({ pid: OURS, hostname: "ours" }, { heldByThisProcess: false }), "reclaim");
  });

  it("does not probe liveness when the answer does not depend on it", () => {
    const probe = (): boolean => assert.fail("isAlive must not be called");
    assert.equal(decide({ pid: OTHER, hostname: "elsewhere" }, { isAlive: probe }), "blocked");
    assert.equal(decide({ pid: OURS, hostname: "ours" }, { isAlive: probe }), "reclaim");
  });
});

describe("file lock: legacy (PID-only) locks", () => {
  it("reclaims a legacy lock whose PID is dead", () => {
    const path = join(createTempDirectory(), "test.pdb");
    plantLock(path, String(DEAD_PID));

    assertOpens(path);
  });

  it("blocks on a legacy lock whose PID is alive", () => {
    const path = join(createTempDirectory(), "test.pdb");
    plantLock(path, `${OTHER_LIVE_PID}\n`);

    assertBlocked(path);
    assert.ok(existsSync(lockPathOf(path)), "a blocked open must leave the existing lock in place");
  });

  it("blocks on a legacy lock holding our own PID (no hostname to decide)", () => {
    const path = join(createTempDirectory(), "test.pdb");
    plantLock(path, String(process.pid));

    assertBlocked(path);
  });
});

describe("file lock: pid:hostname locks", () => {
  it("blocks when the hostname differs, even if the PID is dead", () => {
    const path = join(createTempDirectory(), "test.pdb");
    plantLock(path, `${DEAD_PID}:${OTHER_HOST}`);

    assertBlocked(path);
    assert.ok(existsSync(lockPathOf(path)));
  });

  it("blocks when the hostname differs, even if the PID equals ours", () => {
    const path = join(createTempDirectory(), "test.pdb");
    plantLock(path, `${process.pid}:${OTHER_HOST}`);

    assertBlocked(path);
  });

  it("blocks when the same host holds the lock with another live PID", () => {
    const path = join(createTempDirectory(), "test.pdb");
    plantLock(path, `${OTHER_LIVE_PID}:${HOST}`);

    assertBlocked(path);
  });

  it("reclaims when the same host holds the lock with a dead PID", () => {
    const path = join(createTempDirectory(), "test.pdb");
    plantLock(path, `${DEAD_PID}:${HOST}`);

    assertOpens(path);
  });

  it("names the lock path, PID and hostname in the error", () => {
    const path = join(createTempDirectory(), "test.pdb");
    plantLock(path, `${DEAD_PID}:${OTHER_HOST}`);

    assertBlocked(
      path,
      new RegExp(
        `already in use by process ${DEAD_PID} on host "${OTHER_HOST}".*"${lockPathOf(path).replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}"`
      )
    );
  });

  it("reclaims and rewrites a lock with an unparseable PID (unchanged behaviour)", () => {
    const path = join(createTempDirectory(), "test.pdb");
    plantLock(path, ":only-a-hostname");

    const db = pocketDb({ path });
    assert.equal(readFileSync(lockPathOf(path), "utf8"), `${process.pid}:${HOST}`);
    db.close();
  });
});

describe("file lock: in-memory registry", () => {
  it("blocks a second open of the same path in the same process", () => {
    const path = join(createTempDirectory(), "test.pdb");
    const first = pocketDb({ path });

    try {
      assertBlocked(path);
      assert.equal(
        readFileSync(lockPathOf(path), "utf8"),
        `${process.pid}:${HOST}`,
        "the live lock must not have been reclaimed or modified"
      );
    } finally {
      first.close();
    }
  });

  it("reclaims a lock with our PID and hostname when the registry is empty (simulated restart)", () => {
    const path = join(createTempDirectory(), "test.pdb");
    // What a previous incarnation of this process (same PID, e.g. 1 in Docker)
    // left behind; this process never acquired it, so the registry is empty.
    plantLock(path, `${process.pid}:${HOST}`);

    const db = pocketDb({ path });
    assert.equal(readFileSync(lockPathOf(path), "utf8"), `${process.pid}:${HOST}`);
    // The reclaimed lock is now registered: a further open is a real conflict.
    assertBlocked(path);
    db.close();

    assert.ok(!existsSync(lockPathOf(path)));
  });

  it("removes the path from the registry on release, so the same process can reopen", () => {
    const path = join(createTempDirectory(), "test.pdb");

    pocketDb({ path }).close();
    pocketDb({ path }).close();

    // Registry check proper: after release, a planted self-PID lock is stale
    // again (it would be "blocked" if the path were still registered).
    const lock = FileLock.acquire(path);
    lock.release();
    plantLock(path, `${process.pid}:${HOST}`);
    assertOpens(path);
  });

  it("removes the path from the registry when open() fails after acquiring the lock", () => {
    const path = join(createTempDirectory(), "test.pdb");
    // A file that is not a Pocket DB database makes storage opening throw
    // after the lock was acquired.
    writeFileSync(path, "this is not a pocket-db file");
    assert.throws(() => pocketDb({ path }));
    assert.ok(!existsSync(lockPathOf(path)));

    // Registry is clean: a planted self-PID lock is reclaimable.
    rmSync(path);
    plantLock(path, `${process.pid}:${HOST}`);
    assertOpens(path);
  });

  it("keeps independent registry entries per database path", () => {
    const directory = createTempDirectory();
    const a = pocketDb({ path: join(directory, "a.pdb") });
    const b = pocketDb({ path: join(directory, "b.pdb") });

    a.close();
    assertBlocked(join(directory, "b.pdb"));
    b.close();
  });

  it("normalises relative and absolute paths to the same registry entry", () => {
    let path = join(createTempDirectory(), "test.pdb");
    // On Windows the temp directory can sit on another drive than the working
    // directory (C: vs D: on GitHub runners), where no relative spelling exists
    // and `relative()` returns the absolute path: use the working directory then.
    if (isAbsolute(relative(process.cwd(), path))) {
      path = join(createTempDirectory(process.cwd()), "test.pdb");
    }
    const relativePath = relative(process.cwd(), path);
    assert.notEqual(relativePath, path, "test needs a distinct relative spelling");

    const first = pocketDb({ path: relativePath });
    try {
      assertBlocked(path);
    } finally {
      first.close();
    }

    const second = pocketDb({ path });
    try {
      assertBlocked(relativePath);
    } finally {
      second.close();
    }
  });
});
