import { AsyncLocalStorage } from "node:async_hooks";

import { browserEgo, ensureSession } from "./browser-runtime.js";
import { invokeEgo } from "./ego-errors.js";

type SpaceScope = {
  spaceId: number;
};

export type PageExecutionContext = SpaceScope & {
  targetId: string;
  sessionId: string;
};

type NativeGateServices = {
  selectSpace(spaceId: number): unknown | Promise<unknown>;
  ensureSession(targetId: string, timeoutMs?: number): Promise<string>;
};

export type GateMode = "shared" | "exclusive";

export type WithSpaceOptions = {
  /**
   * `exclusive` (the default) runs alone. `shared` runs alongside other
   * shared work in the same task space; only switching to another space has
   * to wait for it.
   */
  mode?: GateMode;
  /** A caller that gave up while queued never selects the space. */
  signal?: AbortSignal;
  /** Queue a fire-and-forget browser event even if it came from an active lease. */
  background?: boolean;
};

export type WithPageOptions = Omit<WithSpaceOptions, "background"> & {
  /** Budget for attaching and preparing the Page session. */
  sessionTimeoutMs?: number;
};

type PageTarget = {
  spaceId: number;
  targetId: string;
};

type GateOwnership = {
  spaceId: number | undefined;
  active: boolean;
  mode: GateMode;
  targetId: string | undefined;
};

type Lease = {
  spaceId: number | undefined;
  mode: GateMode;
  holders: number;
  /** Pages with an operation in progress under this lease. */
  busyPages: Map<string, number>;
  failed: boolean;
  /** Settles once the space is selected for this lease. */
  ready: Promise<void>;
};

type Waiter = {
  spaceId: number | undefined;
  mode: GateMode;
  targetId?: string;
  signal?: AbortSignal;
  admit(lease: Lease): void;
  reject(reason: unknown): void;
  onAbort?: () => void;
};

/**
 * Orders native operations that rely on ego lite's process-wide selected task
 * space. The selected space cannot change while any operation that selected it
 * is still in flight: a lease on one space lasts until its last holder ends.
 *
 * Within one space, `shared` operations (navigation, waits, reads) hold the
 * lease together, so Pages load in parallel; `exclusive` operations (input,
 * lifecycle changes) hold it alone. Requests are admitted in arrival order, so
 * a waiting exclusive operation or space switch is not starved by later
 * shared work, and nothing overtakes a request made before it. Operations on
 * the same Page always run one at a time.
 */
export class NativeOperationGate {
  readonly #services: NativeGateServices;
  readonly #ownership = new AsyncLocalStorage<GateOwnership>();
  #lease: Lease | null = null;
  readonly #queue: Waiter[] = [];

  constructor(services: NativeGateServices) {
    if (!services || typeof services.selectSpace !== "function") {
      throw new TypeError("NativeOperationGate requires selectSpace");
    }
    if (typeof services.ensureSession !== "function") {
      throw new TypeError("NativeOperationGate requires ensureSession");
    }
    this.#services = services;
  }

  withSpace<T>(
    spaceId: number,
    operation: (scope: SpaceScope) => T | Promise<T>,
    options: WithSpaceOptions = {},
  ): Promise<T> {
    assertSpaceId(spaceId);
    if (typeof operation !== "function") {
      throw new TypeError("withSpace requires an operation function");
    }
    const mode = options.mode ?? "exclusive";
    const nested = options.background
      ? undefined
      : this.#nested(spaceId, mode, undefined, options.signal);
    if (nested) return nested.then(() => operation({ spaceId }));
    return this.#runInSpace(spaceId, undefined, options, () =>
      operation({ spaceId }),
    );
  }

  withPage<T>(
    page: PageTarget,
    operation: (context: PageExecutionContext) => T | Promise<T>,
    options: WithPageOptions = {},
  ): Promise<T> {
    if (!page || typeof page !== "object") {
      throw new TypeError("withPage requires a page target");
    }
    assertSpaceId(page.spaceId);
    if (typeof page.targetId !== "string" || page.targetId.length === 0) {
      throw new TypeError("withPage requires a non-empty targetId");
    }
    if (typeof operation !== "function") {
      throw new TypeError("withPage requires an operation function");
    }

    const inPage = async () => {
      const sessionId = await this.#services.ensureSession(
        page.targetId,
        options.sessionTimeoutMs,
      );
      options.signal?.throwIfAborted();
      return operation({
        spaceId: page.spaceId,
        targetId: page.targetId,
        sessionId,
      });
    };
    // Nested calls run inside the outer operation's lease and Page turn.
    const mode = options.mode ?? "exclusive";
    const nested = this.#nested(
      page.spaceId,
      mode,
      page.targetId,
      options.signal,
    );
    if (nested) return nested.then(inPage);

    return this.#runInSpace(page.spaceId, page.targetId, options, inPage);
  }

  /** Serialize native calls that themselves select, create or claim a space. */
  withSelection<T>(operation: () => T | Promise<T>): Promise<T> {
    const nested = this.#nested(undefined, "exclusive", undefined);
    if (nested) return nested.then(operation);
    return this.#runInSpace(undefined, undefined, {}, operation);
  }

  /**
   * Re-entry deliberately bypasses the queue because the outer operation owns
   * the lease. Nested callers must await same-space work in order; Promise.all
   * here would issue concurrent native requests on purpose.
   *
   * A shared holder cannot upgrade its mode or borrow another Page's turn.
   */
  #nested(
    spaceId: number | undefined,
    mode: GateMode,
    targetId: string | undefined,
    signal?: AbortSignal,
  ): Promise<void> | undefined {
    const ownership = this.#ownership.getStore();
    if (!ownership?.active) return undefined;
    if (ownership.spaceId !== spaceId) {
      return Promise.reject(
        new Error(
          `cannot select space ${spaceId} while space ${ownership.spaceId} is active`,
        ),
      );
    }
    if (signal?.aborted) return Promise.reject(signal.reason);

    if (ownership.mode === "shared" && mode === "exclusive") {
      return Promise.reject(
        new Error("cannot nest exclusive operation inside shared operation"),
      );
    }

    if (
      ownership.mode === "shared" &&
      targetId !== undefined &&
      targetId !== ownership.targetId
    ) {
      return Promise.reject(
        new Error(
          `cannot nest operation on page ${targetId} inside a different shared lease`,
        ),
      );
    }

    return Promise.resolve();
  }

  async #runInSpace<T>(
    spaceId: number | undefined,
    targetId: string | undefined,
    options: WithSpaceOptions,
    operation: () => T | Promise<T>,
  ): Promise<T> {
    const mode = options.mode ?? "exclusive";
    const lease = await this.#acquire(spaceId, mode, targetId, options.signal);
    try {
      await lease.ready;
      options.signal?.throwIfAborted();
      const acquired: GateOwnership = { spaceId, active: true, mode, targetId };
      return await this.#ownership.run(acquired, async () => {
        try {
          return await operation();
        } finally {
          // AsyncLocalStorage also flows into detached child tasks. Mark this
          // lease inactive when its awaited operation ends so late work queues
          // normally instead of bypassing a released gate.
          acquired.active = false;
        }
      });
    } finally {
      this.#release(lease, targetId);
    }
  }

  #acquire(
    spaceId: number | undefined,
    mode: GateMode,
    targetId: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<Lease> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.#queue.length === 0 && this.#admits(spaceId, mode, targetId)) {
      return Promise.resolve(this.#join(spaceId, mode, targetId));
    }
    return new Promise<Lease>((resolve, reject) => {
      const waiter: Waiter = {
        spaceId,
        mode,
        targetId,
        signal,
        admit: resolve,
        reject,
      };
      if (signal) {
        waiter.onAbort = () => {
          const index = this.#queue.indexOf(waiter);
          if (index >= 0) this.#queue.splice(index, 1);
          reject(signal.reason);
          // The aborted waiter may have been holding back compatible work.
          this.#drain();
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      this.#queue.push(waiter);
    });
  }

  /** Whether a request can hold the current lease (or start a new one). */
  #admits(
    spaceId: number | undefined,
    mode: GateMode,
    targetId: string | undefined,
  ): boolean {
    const lease = this.#lease;
    if (!lease) return true;
    return (
      !lease.failed &&
      mode === "shared" &&
      lease.mode === "shared" &&
      lease.spaceId === spaceId &&
      (targetId === undefined || !lease.busyPages.has(targetId))
    );
  }

  #join(
    spaceId: number | undefined,
    mode: GateMode,
    targetId: string | undefined,
  ): Lease {
    if (!this.#lease) {
      const lease: Lease = {
        spaceId,
        mode,
        holders: 0,
        busyPages: new Map(),
        failed: false,
        ready: Promise.resolve()
          .then(async () => {
            if (spaceId !== undefined)
              await this.#services.selectSpace(spaceId);
          })
          .catch((error) => {
            lease.failed = true;
            throw error;
          }),
      };
      // Each holder awaits `ready` itself; this only keeps a failed selection
      // from also surfacing as an unhandled rejection.
      lease.ready.catch(() => {});
      this.#lease = lease;
    }
    const lease = this.#lease;
    lease.holders += 1;
    if (targetId !== undefined) {
      lease.busyPages.set(targetId, (lease.busyPages.get(targetId) ?? 0) + 1);
    }
    return lease;
  }

  #release(lease: Lease, targetId: string | undefined): void {
    lease.holders -= 1;
    if (targetId !== undefined) {
      const busy = (lease.busyPages.get(targetId) ?? 1) - 1;
      if (busy > 0) lease.busyPages.set(targetId, busy);
      else lease.busyPages.delete(targetId);
    }
    if (lease.holders === 0 && this.#lease === lease) this.#lease = null;
    // A freed Page may let the next waiter in even while the lease lives on.
    this.#drain();
  }

  /** Admit waiters in arrival order while they fit the current lease. */
  #drain(): void {
    while (this.#queue.length > 0) {
      const head = this.#queue[0];
      if (!this.#admits(head.spaceId, head.mode, head.targetId)) return;
      this.#queue.shift();
      if (head.onAbort) head.signal?.removeEventListener("abort", head.onAbort);
      head.admit(this.#join(head.spaceId, head.mode, head.targetId));
      if (head.mode === "exclusive") return;
    }
  }
}

function assertSpaceId(spaceId: number): void {
  if (!Number.isInteger(spaceId) || spaceId < 0) {
    throw new TypeError("spaceId must be a non-negative integer");
  }
}

type SelectableEgo = { useTaskSpace?: (spaceId: number) => unknown };
const selectedNativeSpaces = new WeakMap<SelectableEgo, number>();

export async function selectNativeTaskSpace(
  ego: SelectableEgo,
  spaceId: number,
  op: string,
): Promise<void> {
  if (!ego || typeof ego.useTaskSpace !== "function") {
    throw new Error(`${op} requires ego.useTaskSpace`);
  }
  await invokeEgo(op, () => ego.useTaskSpace!(spaceId));
  selectedNativeSpaces.set(ego, spaceId);
}

export function selectedNativeTaskSpace(
  ego: SelectableEgo,
): number | undefined {
  return selectedNativeSpaces.get(ego);
}

const defaultGate = new NativeOperationGate({
  selectSpace: (spaceId) =>
    selectNativeTaskSpace(browserEgo(), spaceId, "withSpace"),
  ensureSession,
});

export function withSpace<T>(
  spaceId: number,
  operation: (scope: SpaceScope) => T | Promise<T>,
  options: WithSpaceOptions = {},
): Promise<T> {
  return defaultGate.withSpace(spaceId, operation, options);
}

export function withSelection<T>(operation: () => T | Promise<T>): Promise<T> {
  return defaultGate.withSelection(operation);
}

export function withPage<T>(
  page: PageTarget,
  operation: (context: PageExecutionContext) => T | Promise<T>,
  options: WithPageOptions = {},
): Promise<T> {
  return defaultGate.withPage(page, operation, options);
}
