import { createHash, randomUUID } from "node:crypto";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { withStateLock } from "./state-lock.js";

/** How many times to retry a rename that Windows refused due to a held file. */
const RENAME_RETRY_LIMIT = 10;
/** Milliseconds to wait between retries. */
const RENAME_RETRY_DELAY_MS = 20;

// save() is synchronous all the way up, so the wait cannot yield to the event
// loop; Atomics.wait at least parks the thread instead of spinning the CPU.
// Worst case (every retry refused) blocks ~200 ms, only under file contention.
const sleepCell = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms: number) {
  Atomics.wait(sleepCell, 0, 0, ms);
}

export type Ownership = "agent" | "agentDelegatedToUser" | "user";

export type TaskSpace = {
  id: number;
  name: string;
  ownership: Ownership;
  createdBy: string;
  targetIds: string[];
  activeTargetId: string | null;
};

type PersistedState = {
  nextId: number;
  currentId: number | null;
  spaces: TaskSpace[];
};

/**
 * Task spaces emulated as tracked tab sets inside one shared browser profile,
 * the same model PR #134/#202 use on Linux: the profile (and its logins) is
 * shared, ownership and tab membership are host bookkeeping. State persists
 * as JSON so spaces survive across CLI invocations — the browser holds the
 * tabs, this registry holds which tab belongs to which space.
 */
export class TaskSpaceRegistry {
  stateDir: string;
  statePath: string;
  nextId: number;
  currentId: number | null;
  spaces: Map<number, TaskSpace>;
  private readonly pendingCreationsDir: string;
  private persistedCurrentId: number | null = null;
  private initialized = false;
  private pendingUpdate = Promise.resolve();

  constructor(
    stateDir: string,
    browserInstanceId = "unknown-browser",
    readonly shared = false,
  ) {
    this.stateDir = stateDir;
    this.statePath = join(stateDir, "spaces.json");
    const browserKey = createHash("sha256")
      .update(browserInstanceId)
      .digest("hex");
    this.pendingCreationsDir = join(stateDir, "pending-creations", browserKey);
    this.nextId = 1;
    this.currentId = null;
    this.spaces = new Map();
    if (!shared) this.load();
  }

  /** Refresh ownership and membership and keep them stable through a CDP action. */
  withFreshState<T>(operation: () => T | Promise<T>): T | Promise<T> {
    if (!this.shared) return operation();
    const update = this.pendingUpdate.then(() =>
      withStateLock(this.stateDir, () => {
        const selected = this.currentId;
        this.load(true);
        if (this.initialized) {
          this.currentId =
            selected !== null && this.spaces.has(selected) ? selected : null;
        }
        this.initialized = true;
        return operation();
      }),
    );
    this.pendingUpdate = update.then(
      () => {},
      () => {},
    );
    return update;
  }

  list(): TaskSpace[] {
    return [...this.spaces.values()];
  }

  get(id: number): TaskSpace | undefined {
    return this.spaces.get(id);
  }

  current(): TaskSpace | null {
    if (this.currentId === null) {
      return null;
    }
    return this.spaces.get(this.currentId) ?? null;
  }

  beginCreation(spaceId: number): () => void {
    // One file per request: distinct CLI processes cannot overwrite each
    // other's outstanding creates, and closing a socket is not settlement.
    const directory = join(this.pendingCreationsDir, String(spaceId));
    mkdirSync(directory, { recursive: true });
    const marker = join(directory, randomUUID());
    writeFileSync(marker, "", { flag: "wx" });
    return () => rmSync(marker, { force: true });
  }

  hasPendingCreations(spaceId: number): boolean {
    try {
      return (
        readdirSync(join(this.pendingCreationsDir, String(spaceId))).length > 0
      );
    } catch (error) {
      // Only a missing directory proves there are no outstanding requests.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  create(name: string): TaskSpace {
    const space: TaskSpace = {
      id: this.nextId++,
      name,
      ownership: "agent",
      createdBy: "agent",
      targetIds: [],
      activeTargetId: null,
    };
    this.spaces.set(space.id, space);
    this.save();
    return space;
  }

  select(id: number): TaskSpace | null {
    const space = this.spaces.get(id);
    if (!space) {
      return null;
    }
    this.currentId = id;
    this.persistedCurrentId = id;
    this.save();
    return space;
  }

  setOwnership(id: number, ownership: Ownership): TaskSpace | null {
    const space = this.spaces.get(id);
    if (!space) {
      return null;
    }
    space.ownership = ownership;
    this.save();
    return space;
  }

  remove(id: number) {
    this.spaces.delete(id);
    if (this.currentId === id) {
      this.currentId = null;
    }
    if (this.persistedCurrentId === id) this.persistedCurrentId = null;
    this.save();
  }

  trackTarget(targetId: string, spaceId = this.currentId) {
    const space = spaceId === null ? null : this.spaces.get(spaceId);
    if (!space || space.targetIds.includes(targetId)) {
      return;
    }
    space.targetIds.push(targetId);
    this.save();
  }

  untrackTarget(targetId: string) {
    let changed = false;
    for (const space of this.spaces.values()) {
      const index = space.targetIds.indexOf(targetId);
      if (index >= 0) {
        space.targetIds.splice(index, 1);
        changed = true;
      }
      if (space.activeTargetId === targetId) {
        space.activeTargetId = space.targetIds.at(-1) ?? null;
        changed = true;
      }
    }
    if (changed) {
      this.save();
    }
  }

  setActive(targetId: string, spaceId = this.currentId) {
    const space = spaceId === null ? null : this.spaces.get(spaceId);
    if (!space || !space.targetIds.includes(targetId)) {
      return;
    }
    space.activeTargetId = targetId;
    this.save();
  }

  /** Drop tracked targets the browser no longer reports (closed tabs). */
  pruneTargets(liveTargetIds: string[]) {
    const live = new Set(liveTargetIds);
    let changed = false;
    for (const space of this.spaces.values()) {
      const kept = space.targetIds.filter((id) => live.has(id));
      if (kept.length !== space.targetIds.length) {
        space.targetIds = kept;
        changed = true;
      }
      if (space.activeTargetId && !live.has(space.activeTargetId)) {
        space.activeTargetId = kept.at(-1) ?? null;
        changed = true;
      }
    }
    if (changed) {
      this.save();
    }
  }

  private load(strict = false) {
    let raw: string;
    try {
      raw = readFileSync(this.statePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.nextId = 1;
        this.currentId = this.persistedCurrentId = null;
        this.spaces.clear();
        return;
      }
      if (strict) throw error;
      return;
    }
    try {
      const state: PersistedState = JSON.parse(raw);
      if (
        !Number.isSafeInteger(state?.nextId) ||
        !Array.isArray(state.spaces)
      ) {
        throw new Error("Unverified task space registry");
      }
      const spaces = new Map<number, TaskSpace>();
      for (const space of state.spaces) {
        if (
          Number.isSafeInteger(space?.id) &&
          typeof space?.name === "string"
        ) {
          if (
            strict &&
            (spaces.has(space.id) ||
              !Array.isArray(space.targetIds) ||
              !space.targetIds.every(
                (targetId) => typeof targetId === "string",
              ) ||
              !["agent", "agentDelegatedToUser", "user"].includes(
                space.ownership,
              ))
          ) {
            throw new Error("Unverified task space registry");
          }
          spaces.set(space.id, {
            ...space,
            targetIds: Array.isArray(space.targetIds) ? space.targetIds : [],
            activeTargetId: space.activeTargetId ?? null,
          });
        } else if (strict) throw new Error("Unverified task space registry");
      }
      this.nextId = state.nextId;
      this.currentId = this.persistedCurrentId = state.currentId ?? null;
      this.spaces = spaces;
    } catch (error) {
      // Only diagnostic/non-shared reads may tolerate corrupt state.
      if (strict) throw error;
    }
  }

  private save() {
    const state: PersistedState = {
      nextId: this.nextId,
      currentId: this.persistedCurrentId,
      spaces: this.list(),
    };
    mkdirSync(this.stateDir, { recursive: true });
    // Atomic replace so a failed write leaves the previous state valid.
    const tempPath = `${this.statePath}.${process.pid}.tmp`;
    writeFileSync(tempPath, JSON.stringify(state, null, 2));
    // Windows refuses to rename onto a file that another process holds open
    // (EPERM / EBUSY). Retry briefly, then clean up the scratch file and
    // rethrow — the same pattern as atomic-write.mjs on Linux.
    for (let attempt = 0; ; attempt += 1) {
      try {
        renameSync(tempPath, this.statePath);
        return;
      } catch (error: unknown) {
        const code = (error as NodeJS.ErrnoException).code;
        const transient = code === "EPERM" || code === "EBUSY";
        if (!transient || attempt >= RENAME_RETRY_LIMIT) {
          try {
            rmSync(tempPath, { force: true });
          } catch {
            // best-effort cleanup; original error is the one worth surfacing
          }
          throw error;
        }
        sleepSync(RENAME_RETRY_DELAY_MS);
      }
    }
  }
}
