import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSubagentHarness } from "../helpers/subagent-harness.ts";
import {
  InstanceStore,
  OWNER_FILE_VERSION,
  OWNER_STALE_MS,
  SessionFileLock,
  instancesDirFor,
  isProcessAlive,
  legacyRunsFileFor,
  sessionsDirFor,
} from "../../extensions/claude-style-subagent/persistence.ts";
import { SubagentRegistry } from "../../extensions/claude-style-subagent/runner.ts";

interface TestRun {
  id: string;
  label?: string;
}

const NOW = 1_700_000_000_000;

let tempDir = "";
let agentDir = "";
let projectDir = "";
let previousAgentDir: string | undefined;

beforeEach(() => {
  tempDir = realpathSync(mkdtempSync(join(tmpdir(), "subagent-isolation-")));
  agentDir = join(tempDir, "agent-home");
  projectDir = join(tempDir, "project");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
});

afterEach(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  rmSync(tempDir, { recursive: true, force: true });
});

function makeStore(options: {
  ownerId?: string;
  pid?: number;
  now?: number;
  alivePids?: number[];
} = {}): InstanceStore<TestRun> {
  const store = new InstanceStore<TestRun>(projectDir, {
    ownerId: options.ownerId,
    pid: options.pid ?? 1111,
    now: () => options.now ?? NOW,
    isProcessAlive: (pid) => (options.alivePids ?? [options.pid ?? 1111]).includes(pid),
  });
  store.ensureDirs();
  return store;
}

/** Write an owner file as if some other pi instance had produced it. */
function writeForeignOwner(options: {
  ownerId: string;
  pid: number;
  heartbeatAt?: number;
  runs: TestRun[];
}): string {
  const dir = instancesDirFor(projectDir);
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, `${options.ownerId}.json`);
  writeFileSync(filePath, JSON.stringify({
    version: OWNER_FILE_VERSION,
    ownerId: options.ownerId,
    pid: options.pid,
    startedAt: NOW - 1_000,
    heartbeatAt: options.heartbeatAt ?? NOW,
    updatedAt: options.heartbeatAt ?? NOW,
    cwd: projectDir,
    runs: options.runs,
  }));
  return filePath;
}

function ownerFilesOnDisk(): string[] {
  try {
    return readdirSync(instancesDirFor(projectDir)).filter((entry) => entry.endsWith(".json")).sort();
  } catch {
    return [];
  }
}

describe("InstanceStore ownership", () => {
  it("writes each instance into its own file so concurrent instances cannot overwrite each other", () => {
    const alpha = makeStore({ ownerId: "alpha", pid: 100, alivePids: [100, 200] });
    const bravo = makeStore({ ownerId: "bravo", pid: 200, alivePids: [100, 200] });

    alpha.save([{ id: "alpha-run" }]);
    bravo.save([{ id: "bravo-run" }]);
    // The later writer must not have clobbered the earlier one.
    alpha.save([{ id: "alpha-run" }, { id: "alpha-run-2" }]);

    expect(ownerFilesOnDisk()).toEqual(["alpha.json", "bravo.json"]);
    expect(JSON.parse(readFileSync(alpha.file, "utf8")).runs.map((run: TestRun) => run.id))
      .toEqual(["alpha-run", "alpha-run-2"]);
    expect(JSON.parse(readFileSync(bravo.file, "utf8")).runs.map((run: TestRun) => run.id))
      .toEqual(["bravo-run"]);
  });

  it("isolates two instances with the real pid and clock wiring", () => {
    // No injected liveness: this is the shipped configuration, where both
    // instances are genuinely running and must stay invisible to each other.
    const alpha = new InstanceStore<TestRun>(projectDir);
    const bravo = new InstanceStore<TestRun>(projectDir);
    alpha.ensureDirs();
    bravo.ensureDirs();

    alpha.save([{ id: "alpha-run" }]);
    bravo.save([{ id: "bravo-run" }]);

    try {
      expect(alpha.ownerId).not.toBe(bravo.ownerId);
      expect(alpha.claimAbandonedRuns()).toEqual([]);
      expect(bravo.claimAbandonedRuns()).toEqual([]);
      expect(JSON.parse(readFileSync(alpha.file, "utf8")).runs.map((run: TestRun) => run.id)).toEqual(["alpha-run"]);
      expect(JSON.parse(readFileSync(bravo.file, "utf8")).runs.map((run: TestRun) => run.id)).toEqual(["bravo-run"]);
    } finally {
      alpha.dispose();
      bravo.dispose();
    }
  });

  it("creates the instances and sessions directories", () => {
    makeStore();
    expect(existsSync(instancesDirFor(projectDir))).toBe(true);
    expect(existsSync(sessionsDirFor(projectDir))).toBe(true);
  });

  it("leaves no temporary files behind, so partial writes are never visible to other instances", () => {
    const store = makeStore({ ownerId: "alpha" });
    store.save([{ id: "one" }]);
    store.save([{ id: "two" }]);
    expect(readdirSync(instancesDirFor(projectDir))).toEqual(["alpha.json"]);
  });
});

describe("InstanceStore takeover", () => {
  it("never claims runs from an instance that is still alive", () => {
    writeForeignOwner({ ownerId: "live-peer", pid: 4242, runs: [{ id: "peer-run" }] });
    const store = makeStore({ ownerId: "mine", pid: 100, alivePids: [100, 4242] });

    expect(store.claimAbandonedRuns()).toEqual([]);
    // The peer's file must be untouched.
    expect(ownerFilesOnDisk()).toContain("live-peer.json");
  });

  it("claims runs from an instance whose process is gone", () => {
    writeForeignOwner({ ownerId: "crashed", pid: 4242, runs: [{ id: "orphan", label: "kept" }] });
    const store = makeStore({ ownerId: "mine", pid: 100, alivePids: [100] });

    expect(store.claimAbandonedRuns()).toEqual([{ id: "orphan", label: "kept" }]);
    expect(ownerFilesOnDisk()).not.toContain("crashed.json");
  });

  it("claims runs from an instance whose heartbeat went stale even if the pid was reused", () => {
    writeForeignOwner({
      ownerId: "frozen",
      pid: 4242,
      heartbeatAt: NOW - OWNER_STALE_MS - 1,
      runs: [{ id: "stale-run" }],
    });
    // 4242 resolves, but it stopped advertising itself long ago.
    const store = makeStore({ ownerId: "mine", pid: 100, alivePids: [100, 4242] });

    expect(store.claimAbandonedRuns().map((run) => run.id)).toEqual(["stale-run"]);
  });

  it("claims runs released by a clean shutdown immediately", () => {
    writeForeignOwner({ ownerId: "previous", pid: 0, runs: [{ id: "handed-over" }] });
    const store = makeStore({ ownerId: "mine", pid: 100, alivePids: [100] });

    expect(store.claimAbandonedRuns().map((run) => run.id)).toEqual(["handed-over"]);
  });

  it("gives a restarted instance its own history back", () => {
    const first = makeStore({ ownerId: "run-1", pid: 100, alivePids: [100] });
    first.save([{ id: "kept-run" }]);
    first.release();

    const restarted = makeStore({ ownerId: "run-2", pid: 101, alivePids: [101] });
    expect(restarted.claimAbandonedRuns().map((run) => run.id)).toEqual(["kept-run"]);
  });

  it("migrates the legacy shared runs.json and removes it", () => {
    const legacy = legacyRunsFileFor(projectDir);
    mkdirSync(join(legacy, ".."), { recursive: true });
    writeFileSync(legacy, JSON.stringify({ version: 1, updatedAt: NOW, runs: [{ id: "legacy-run" }] }));

    const store = makeStore({ ownerId: "mine", pid: 100, alivePids: [100] });
    expect(store.claimAbandonedRuns().map((run) => run.id)).toEqual(["legacy-run"]);
    expect(existsSync(legacy)).toBe(false);
  });

  it("hands an abandoned file to exactly one of two racing instances", () => {
    writeForeignOwner({ ownerId: "crashed", pid: 4242, runs: [{ id: "orphan" }] });
    const first = makeStore({ ownerId: "first", pid: 100, alivePids: [100, 101] });
    const second = makeStore({ ownerId: "second", pid: 101, alivePids: [100, 101] });

    const claims = [...first.claimAbandonedRuns(), ...second.claimAbandonedRuns()];
    expect(claims.map((run) => run.id)).toEqual(["orphan"]);
  });

  it("clears away a corrupt owner file instead of retrying it forever", () => {
    const dir = instancesDirFor(projectDir);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "broken.json"), "{ not json");

    const store = makeStore({ ownerId: "mine", pid: 100, alivePids: [100] });
    expect(store.claimAbandonedRuns()).toEqual([]);
    expect(ownerFilesOnDisk()).not.toContain("broken.json");
  });

  it("ignores its own file when claiming", () => {
    const store = makeStore({ ownerId: "mine", pid: 100, alivePids: [100] });
    store.save([{ id: "own-run" }]);
    expect(store.claimAbandonedRuns()).toEqual([]);
    expect(JSON.parse(readFileSync(store.file, "utf8")).runs.map((run: TestRun) => run.id)).toEqual(["own-run"]);
  });
});

describe("SessionFileLock", () => {
  let sessionFile = "";

  beforeEach(() => {
    sessionFile = join(projectDir, "session.jsonl");
    writeFileSync(sessionFile, "");
  });

  it("refuses a session file held by another live instance", () => {
    SessionFileLock.acquire(sessionFile, "owner-a", { pid: 100, isProcessAlive: () => true });

    expect(() => SessionFileLock.acquire(sessionFile, "owner-b", { pid: 200, isProcessAlive: () => true }))
      .toThrow(/held by another live pi instance \(pid 100\)/);
  });

  it("steals a lock left behind by a crashed process", () => {
    SessionFileLock.acquire(sessionFile, "owner-a", { pid: 100, isProcessAlive: () => true });

    const stolen = SessionFileLock.acquire(sessionFile, "owner-b", {
      pid: 200,
      isProcessAlive: (pid) => pid === 200,
    });
    expect(existsSync(stolen.lockPath)).toBe(true);
    expect(JSON.parse(readFileSync(stolen.lockPath, "utf8")).ownerId).toBe("owner-b");
  });

  it("is re-entrant for the instance that already holds it", () => {
    const first = SessionFileLock.acquire(sessionFile, "owner-a", { pid: 100, isProcessAlive: () => true });
    const again = SessionFileLock.acquire(sessionFile, "owner-a", { pid: 100, isProcessAlive: () => true });
    expect(again.lockPath).toBe(first.lockPath);
  });

  it("is re-entrant for the same process even after its ownerId changed", () => {
    // A replaced session re-configures persistence, which used to mint a new
    // ownerId; the process must not lock itself out of its own session file.
    const first = SessionFileLock.acquire(sessionFile, "owner-before-reconfigure", { pid: 100, isProcessAlive: () => true });
    const again = SessionFileLock.acquire(sessionFile, "owner-after-reconfigure", { pid: 100, isProcessAlive: () => true });
    expect(again.lockPath).toBe(first.lockPath);

    // Releasing still frees the file for the next instance.
    again.release();
    expect(existsSync(again.lockPath)).toBe(false);
  });

  it("releases its own lock and leaves a stolen one alone", () => {
    const first = SessionFileLock.acquire(sessionFile, "owner-a", { pid: 100, isProcessAlive: () => true });
    SessionFileLock.acquire(sessionFile, "owner-b", { pid: 200, isProcessAlive: (pid) => pid === 200 });

    // owner-a lost the lock to owner-b; releasing must not delete owner-b's claim.
    first.release();
    expect(existsSync(first.lockPath)).toBe(true);
    expect(JSON.parse(readFileSync(first.lockPath, "utf8")).ownerId).toBe("owner-b");
  });

  it("frees the session file once released", () => {
    const lock = SessionFileLock.acquire(sessionFile, "owner-a", { pid: 100, isProcessAlive: () => true });
    lock.release();
    expect(existsSync(lock.lockPath)).toBe(false);
    expect(() => SessionFileLock.acquire(sessionFile, "owner-b", { pid: 200, isProcessAlive: () => true })).not.toThrow();
  });
});

describe("live runs hold their session file", () => {
  it("locks a spawned child's session file and frees it on kill", async () => {
    const harness = await createSubagentHarness();
    try {
      await harness.callSubagent({ action: "spawn", agent: "echo", task: "lock-me", wait: true, waitSeconds: 10 });
      const listed = await harness.callSubagent({ action: "list" });
      const run = (listed.details as { runs: Array<{ id: string; sessionFile?: string }> }).runs[0]!;
      expect(run.sessionFile).toBeTruthy();

      const lockPath = `${run.sessionFile}.lock`;
      expect(existsSync(lockPath)).toBe(true);
      // A second instance (another live process) must not take the transcript.
      expect(() => SessionFileLock.acquire(run.sessionFile!, "other-instance", { pid: 999_999, isProcessAlive: () => true }))
        .toThrow(/held by another live pi instance/);
      expect(existsSync(lockPath)).toBe(true);

      await harness.callSubagent({ action: "kill", id: run.id });
      expect(existsSync(lockPath)).toBe(false);
    } finally {
      await harness.cleanup();
    }
  });
});

describe("isProcessAlive", () => {
  it("recognises this process and rejects invalid pids", () => {
    expect(isProcessAlive(process.pid)).toBe(true);
    expect(isProcessAlive(0)).toBe(false);
    expect(isProcessAlive(-1)).toBe(false);
    expect(isProcessAlive(Number.NaN)).toBe(false);
  });
});

describe("SubagentRegistry persistence scoping", () => {
  function persistedRecord(id: string) {
    return {
      id,
      agent: "echo",
      agentSource: "user" as const,
      cwd: projectDir,
      status: "exited" as const,
      startedAt: NOW - 5_000,
      updatedAt: NOW - 4_000,
      turns: 1,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0, cost: 0 },
      eventCount: 0,
    };
  }

  it("restores history left by a dead instance", () => {
    writeForeignOwner({ ownerId: "crashed", pid: 4242, runs: [persistedRecord("old-run")] as never });

    const registry = new SubagentRegistry();
    registry.configurePersistence(projectDir, { ownerId: "mine", pid: 100, isProcessAlive: (pid) => pid === 100 });
    try {
      expect(registry.list().map((run) => run.id)).toEqual(["old-run"]);
      expect(registry.ownerId).toBe("mine");
    } finally {
      registry.dispose();
    }
  });

  it("hides the runs of a concurrently live instance", () => {
    writeForeignOwner({ ownerId: "live-peer", pid: 4242, runs: [persistedRecord("peer-run")] as never });

    const registry = new SubagentRegistry();
    registry.configurePersistence(projectDir, {
      ownerId: "mine",
      pid: 100,
      now: () => NOW,
      isProcessAlive: (pid) => pid === 100 || pid === 4242,
    });
    try {
      expect(registry.list()).toEqual([]);
      // ...and the peer's file survives untouched.
      expect(ownerFilesOnDisk()).toContain("live-peer.json");
    } finally {
      registry.dispose();
    }
  });

  it("does not delete a live peer's history when this instance cleans up", () => {
    writeForeignOwner({ ownerId: "live-peer", pid: 4242, runs: [persistedRecord("peer-run")] as never });

    const registry = new SubagentRegistry();
    registry.configurePersistence(projectDir, {
      ownerId: "mine",
      pid: 100,
      now: () => NOW,
      isProcessAlive: (pid) => pid === 100 || pid === 4242,
    });
    try {
      expect(registry.removeExited()).toBe(0);
    } finally {
      registry.dispose();
    }

    const peer = JSON.parse(readFileSync(join(instancesDirFor(projectDir), "live-peer.json"), "utf8"));
    expect(peer.runs.map((run: TestRun) => run.id)).toEqual(["peer-run"]);
  });

  it("restores an interrupted run as terminated instead of a phantom running subagent", () => {
    writeForeignOwner({
      ownerId: "crashed-mid-stream",
      pid: 4242,
      runs: [{
        ...persistedRecord("interrupted-run"),
        status: "running",
        isStreaming: true,
        pendingMessageCount: 2,
      }] as never,
    });

    const registry = new SubagentRegistry();
    registry.configurePersistence(projectDir, { ownerId: "mine", pid: 100, isProcessAlive: (pid) => pid === 100 });
    try {
      const [run] = registry.list();
      expect(run.id).toBe("interrupted-run");
      expect(run.status).toBe("killed");
      expect(run.isStreaming).toBe(false);
      expect(run.pendingMessageCount).toBe(0);
      expect(run.lastError).toMatch(/interrupted/);
    } finally {
      registry.dispose();
    }
  });

  it("lets the user kill a restored run whose status is stale", () => {
    // Defensive: even if a non-terminal status ever reaches the dock, `kill`
    // must clear it instead of reporting success and changing nothing.
    writeForeignOwner({
      ownerId: "crashed-mid-stream",
      pid: 4242,
      runs: [{ ...persistedRecord("stuck-run"), status: "idle", turns: 0 }] as never,
    });

    const registry = new SubagentRegistry();
    registry.configurePersistence(projectDir, { ownerId: "mine", pid: 100, isProcessAlive: (pid) => pid === 100 });
    try {
      registry.get("stuck-run")!.kill("killed by agents tool");
      const [run] = registry.list();
      expect(run.status).toBe("killed");
      expect(run.lastError).toBe("killed by agents tool");
      // The change is persisted, so a restart does not resurrect the old status.
      const own = JSON.parse(readFileSync(join(instancesDirFor(projectDir), "mine.json"), "utf8"));
      expect(own.runs[0].status).toBe("killed");
    } finally {
      registry.dispose();
    }
  });

  it("keeps one identity when persistence is re-configured, leaving no stranded file", () => {
    writeForeignOwner({ ownerId: "crashed", pid: 4242, runs: [persistedRecord("carried-over")] as never });

    const registry = new SubagentRegistry();
    const configure = () => registry.configurePersistence(projectDir, { pid: 100, isProcessAlive: (pid) => pid === 100 });
    configure();
    const firstOwnerId = registry.ownerId;
    // A replaced session (e.g. after compaction) fires session_start again.
    configure();
    try {
      expect(registry.ownerId).toBe(firstOwnerId);
      expect(ownerFilesOnDisk()).toEqual([`${firstOwnerId}.json`]);
      expect(registry.list().map((run) => run.id)).toEqual(["carried-over"]);
    } finally {
      registry.dispose();
    }
  });

  it("carries history across a restart chain of instances", () => {
    writeForeignOwner({ ownerId: "crashed", pid: 4242, runs: [persistedRecord("carried-over")] as never });

    // First restart claims the crashed instance's run, then shuts down cleanly.
    const first = new SubagentRegistry();
    first.configurePersistence(projectDir, { ownerId: "first", pid: 100, isProcessAlive: (pid) => pid === 100 });
    expect(first.list().map((run) => run.id)).toEqual(["carried-over"]);
    first.dispose();

    // A clean shutdown released ownership, so the next instance claims it right
    // away rather than waiting out the stale window.
    const second = new SubagentRegistry();
    second.configurePersistence(projectDir, { ownerId: "second", pid: 101, isProcessAlive: (pid) => pid === 101 });
    try {
      expect(second.list().map((run) => run.id)).toEqual(["carried-over"]);
    } finally {
      second.dispose();
    }
  });
});
