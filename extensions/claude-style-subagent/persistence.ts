import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

/**
 * Per-instance subagent persistence.
 *
 * A single `runs.json` per project directory is NOT safe: several pi instances
 * can be open on the same cwd at once, and the registry singleton only spans a
 * process (`globalThis`), so the file was the one channel where unrelated
 * instances collided. Symptoms were cross-instance visibility (instance B
 * listing instance A's subagents), lost state (every change rewrote the whole
 * file, last writer wins), destructive cleanup across instances, and — worst —
 * reviving a run that another instance still had live, which appends two
 * sessions into one JSONL transcript.
 *
 * The fix has three parts:
 *
 *  1. **Ownership.** Every top-level pi instance writes its OWN file under
 *     `<project dir>/instances/<ownerId>.json`, and only ever loads its own
 *     runs. Concurrent instances are therefore invisible to each other and
 *     cannot overwrite each other.
 *  2. **Liveness + takeover.** Restarting pi must still get its history back, so
 *     a starting instance claims the files of instances that are no longer
 *     running (dead pid, or a heartbeat that stopped). Claiming renames the
 *     file first, which is atomic, so two instances racing for the same
 *     abandoned file cannot both win.
 *  3. **Session file locks.** A lock file next to each live session file is the
 *     last line of defense: even if liveness is misjudged, a second instance
 *     cannot open a session file that a living process still holds.
 */

/** Bumped from the legacy single-file `runs.json` (implicitly version 1). */
export const OWNER_FILE_VERSION = 2;

/** How often a live owner refreshes `heartbeatAt` while it sits idle. */
export const HEARTBEAT_INTERVAL_MS = 30_000;

/**
 * An owner whose heartbeat is older than this is treated as gone even if its pid
 * still resolves, which is how pid reuse after a crash is survived. It must stay
 * comfortably above `HEARTBEAT_INTERVAL_MS` so a healthy but idle instance is
 * never mistaken for a dead one.
 */
export const OWNER_STALE_MS = 3 * HEARTBEAT_INTERVAL_MS;

/** `pid: 0` marks ownership released on a clean shutdown: claimable immediately. */
const RELEASED_PID = 0;

export interface OwnerFile<TRun> {
  version: number;
  ownerId: string;
  /** Owning process, or `RELEASED_PID` after a clean shutdown. */
  pid: number;
  startedAt: number;
  heartbeatAt: number;
  updatedAt: number;
  cwd: string;
  runs: TRun[];
}

export interface InstanceStoreOptions {
  /** Stable identity of this instance. Generated when omitted. */
  ownerId?: string;
  /** Injectable for tests. */
  now?: () => number;
  /** Injectable for tests. */
  isProcessAlive?: (pid: number) => boolean;
  pid?: number;
  heartbeatIntervalMs?: number;
  staleAfterMs?: number;
}

/**
 * Encode a cwd the way pi encodes its own per-project session directories
 * (session-manager.ts), so state stays under pi's agent dir and never inside
 * the project itself.
 */
export function encodeCwdDirName(cwd: string): string {
  const resolved = path.resolve(cwd);
  return `--${resolved.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

export function persistenceDirFor(cwd: string): string {
  // Preserve the pre-rename directory so existing run history remains visible.
  return path.join(getAgentDir(), "subagent-plus", encodeCwdDirName(cwd));
}

export function instancesDirFor(cwd: string): string {
  return path.join(persistenceDirFor(cwd), "instances");
}

export function sessionsDirFor(cwd: string): string {
  return path.join(persistenceDirFor(cwd), "sessions");
}

/** Pre-ownership layout: a single shared file per project. Claimed once, then removed. */
export function legacyRunsFileFor(cwd: string): string {
  return path.join(persistenceDirFor(cwd), "runs.json");
}

/**
 * `kill(pid, 0)` sends no signal; it only asks whether the process exists.
 * `EPERM` means it exists but belongs to another user, which still counts as
 * alive — refusing to claim is always the safe direction.
 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function generateOwnerId(pid: number): string {
  return `${Date.now().toString(36)}-${pid}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Replace a file's contents in one step. Readers in other instances only ever
 * see a complete file, so a half-written state can never be mistaken for
 * corruption and claimed away.
 */
function writeFileAtomic(filePath: string, contents: string): void {
  const tmp = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmp, contents, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* nothing to clean up */ }
    throw error;
  }
}

/**
 * Owns one instance's slice of the on-disk registry state: its own file, the
 * heartbeat that advertises it is alive, and the claiming of files left behind
 * by instances that are not.
 */
export class InstanceStore<TRun extends { id: string }> {
  readonly ownerId: string;
  readonly cwd: string;
  readonly file: string;

  private readonly pid: number;
  private readonly now: () => number;
  private readonly isAlive: (pid: number) => boolean;
  private readonly heartbeatIntervalMs: number;
  private readonly staleAfterMs: number;
  private readonly startedAt: number;

  private lastRuns: TRun[] = [];
  private heartbeat?: ReturnType<typeof setInterval>;
  private released = false;

  constructor(cwd: string, options: InstanceStoreOptions = {}) {
    this.cwd = cwd;
    this.pid = options.pid ?? process.pid;
    this.ownerId = options.ownerId ?? generateOwnerId(this.pid);
    this.now = options.now ?? (() => Date.now());
    this.isAlive = options.isProcessAlive ?? isProcessAlive;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;
    this.staleAfterMs = options.staleAfterMs ?? OWNER_STALE_MS;
    this.startedAt = this.now();
    this.file = path.join(instancesDirFor(cwd), `${this.ownerId}.json`);
  }

  /** Create the directories this instance and its subagent sessions write into. */
  ensureDirs(): boolean {
    try {
      fs.mkdirSync(instancesDirFor(this.cwd), { recursive: true });
      fs.mkdirSync(sessionsDirFor(this.cwd), { recursive: true });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Take over the runs of instances that are no longer running, so a restarted
   * pi finds its own history again. Live instances are skipped entirely — that
   * is what keeps concurrent instances isolated.
   *
   * The rename happens before the contents are trusted: it is atomic, so of two
   * instances racing for the same abandoned file exactly one proceeds.
   */
  claimAbandonedRuns(): TRun[] {
    const dir = instancesDirFor(this.cwd);
    const claimed: TRun[] = [];
    let sequence = 0;

    for (const candidate of this.abandonedCandidates(dir)) {
      const stagingPath = path.join(dir, `.claiming-${this.ownerId}-${sequence++}.json`);
      try {
        fs.renameSync(candidate, stagingPath);
      } catch {
        // Another instance claimed it first, or it vanished. Either is fine.
        continue;
      }
      try {
        claimed.push(...this.readRuns(stagingPath));
      } finally {
        try { fs.unlinkSync(stagingPath); } catch { /* best effort */ }
      }
    }

    return claimed;
  }

  /**
   * Files that no living instance is responsible for: the legacy shared
   * `runs.json`, plus owner files whose process is gone, whose heartbeat
   * stopped, or which shut down cleanly.
   */
  private abandonedCandidates(dir: string): string[] {
    const candidates: string[] = [];
    const legacy = legacyRunsFileFor(this.cwd);
    // The legacy file carries no liveness information at all, and any instance
    // still using it predates ownership, so it is always taken over.
    if (fs.existsSync(legacy)) candidates.push(legacy);

    let entries: string[] = [];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      return candidates;
    }

    for (const entry of entries) {
      if (!entry.endsWith(".json") || entry.startsWith(".")) continue;
      const filePath = path.join(dir, entry);
      if (filePath === this.file) continue;
      if (!this.isOwnerLive(filePath)) candidates.push(filePath);
    }
    return candidates;
  }

  private isOwnerLive(filePath: string): boolean {
    const owner = this.readOwnerFile(filePath);
    // Unreadable or corrupt: no owner can be proven, so it is safe to reclaim.
    if (!owner) return false;
    if (owner.ownerId === this.ownerId) return false;
    if (owner.pid === RELEASED_PID) return false;
    if (!this.isAlive(owner.pid)) return false;
    const heartbeatAt = Number(owner.heartbeatAt ?? owner.updatedAt ?? 0);
    return this.now() - heartbeatAt < this.staleAfterMs;
  }

  private readOwnerFile(filePath: string): OwnerFile<TRun> | undefined {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as OwnerFile<TRun>;
      return parsed && typeof parsed === "object" ? parsed : undefined;
    } catch {
      return undefined;
    }
  }

  private readRuns(filePath: string): TRun[] {
    const owner = this.readOwnerFile(filePath);
    const runs = Array.isArray(owner?.runs) ? owner.runs : [];
    return runs.filter((run): run is TRun => Boolean(run && typeof run === "object" && typeof run.id === "string"));
  }

  /** Persist this instance's runs. Never touches another instance's file. */
  save(runs: TRun[]): void {
    if (this.released) return;
    this.lastRuns = runs;
    this.write(this.pid);
  }

  /**
   * Advertise that this instance is still alive while it is idle. Without this
   * an idle instance would look abandoned once its last write went stale, and
   * another instance could claim (and revive) its live runs.
   */
  startHeartbeat(): void {
    if (this.heartbeat || this.released) return;
    this.heartbeat = setInterval(() => {
      try { this.write(this.pid); } catch { /* a failed heartbeat must not crash the session */ }
    }, this.heartbeatIntervalMs);
    // Never keep the process alive just to advertise liveness.
    this.heartbeat.unref?.();
  }

  /**
   * Hand the history to whoever starts next: keep the runs on disk but drop the
   * pid, so a restart claims them without waiting out the stale window.
   */
  release(): void {
    if (this.released) return;
    this.stopHeartbeat();
    try { this.write(RELEASED_PID); } catch { /* shutdown must not throw */ }
    this.released = true;
  }

  dispose(): void {
    this.stopHeartbeat();
  }

  private stopHeartbeat(): void {
    if (!this.heartbeat) return;
    clearInterval(this.heartbeat);
    this.heartbeat = undefined;
  }

  private write(pid: number): void {
    const timestamp = this.now();
    const owner: OwnerFile<TRun> = {
      version: OWNER_FILE_VERSION,
      ownerId: this.ownerId,
      pid,
      startedAt: this.startedAt,
      heartbeatAt: timestamp,
      updatedAt: timestamp,
      cwd: this.cwd,
      runs: this.lastRuns,
    };
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      writeFileAtomic(this.file, JSON.stringify(owner, null, 2));
    } catch {
      // Persistence is a convenience; it must never break subagent control.
    }
  }
}

interface SessionLockRecord {
  pid: number;
  ownerId: string;
  acquiredAt: number;
}

export interface SessionFileLockOptions {
  isProcessAlive?: (pid: number) => boolean;
  now?: () => number;
  pid?: number;
}

/**
 * Exclusive claim on a session file, so two live sessions can never append to
 * one JSONL transcript.
 *
 * A stale lock left by a crashed process is stolen (its pid is gone); a lock
 * held by a living process is refused. Time is deliberately not a factor: a
 * session legitimately holds its lock for as long as it runs.
 */
export class SessionFileLock {
  private released = false;

  private constructor(readonly lockPath: string, readonly ownerId: string) {}

  static acquire(sessionFile: string, ownerId: string, options: SessionFileLockOptions = {}): SessionFileLock {
    const isAlive = options.isProcessAlive ?? isProcessAlive;
    const now = options.now ?? (() => Date.now());
    const pid = options.pid ?? process.pid;
    const lockPath = `${sessionFile}.lock`;
    const record: SessionLockRecord = { pid, ownerId, acquiredAt: now() };
    const payload = JSON.stringify(record);

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        fs.mkdirSync(path.dirname(lockPath), { recursive: true });
        const handle = fs.openSync(lockPath, "wx", 0o600);
        try {
          fs.writeFileSync(handle, payload, { encoding: "utf8" });
        } finally {
          fs.closeSync(handle);
        }
        return new SessionFileLock(lockPath, ownerId);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
      }

      const holder = SessionFileLock.readHolder(lockPath);
      // Re-entrant for this very process: one pid is one pi instance, so a lock
      // this process already holds is never a conflict — not even when it was
      // taken under an earlier ownerId (persistence is re-configured whenever the
      // session is replaced, e.g. after a compaction). Comparing ownerId too
      // would make an instance lock itself out of reviving its own run, and
      // report it as "held by another live pi instance" that is really itself.
      if (holder && holder.pid === pid) {
        return new SessionFileLock(lockPath, holder.ownerId);
      }
      if (holder && isAlive(holder.pid)) {
        throw new Error(
          `Session file is held by another live pi instance (pid ${holder.pid}): ${sessionFile}. `
          + "Use that instance to control this subagent, or close it first.",
        );
      }
      // Holder is unreadable or its process is gone: drop the stale lock and retry once.
      try { fs.unlinkSync(lockPath); } catch { /* another instance may have cleaned it */ }
    }

    throw new Error(`Could not acquire session file lock: ${sessionFile}`);
  }

  private static readHolder(lockPath: string): SessionLockRecord | undefined {
    try {
      const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8")) as SessionLockRecord;
      if (!parsed || typeof parsed !== "object" || !Number.isInteger(parsed.pid)) return undefined;
      return parsed;
    } catch {
      return undefined;
    }
  }

  release(): void {
    if (this.released) return;
    this.released = true;
    // Only remove a lock that is still ours; a stolen lock belongs to someone else now.
    const holder = SessionFileLock.readHolder(this.lockPath);
    if (holder && holder.ownerId !== this.ownerId) return;
    try { fs.unlinkSync(this.lockPath); } catch { /* already gone */ }
  }
}
