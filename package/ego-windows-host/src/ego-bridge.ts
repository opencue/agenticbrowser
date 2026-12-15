import { randomUUID } from "node:crypto";
import {
  CdpCommandError,
  CdpConnection,
  CdpDispatchError,
} from "./cdp-connection.js";
import {
  PendingCreation,
  TaskSpaceRegistry,
  TaskSpace,
} from "./task-spaces.js";
import { renderAxTree } from "./ax-snapshot.js";

/**
 * The globalThis.ego contract the ego-browser runtime expects, implemented
 * against a stock Chromium browser over two dedicated CDP connections:
 *
 *   - agentConnection: verbatim passthrough for the runtime's own CDP traffic
 *     (sendCDPMessage / onCDPMessage / onSendCDPMessageError).
 *   - hostConnection: host-internal calls (tab bookkeeping, snapshots), so the
 *     runtime's flattened sessions never mix with the host's.
 *
 * Error behavior mirrors the native bindings the runtime is written against
 * (see package/ego-browser-v2/src/ego-errors.ts): task-space methods RESOLVE
 * with { error, error_code } shapes, snapshot REJECTS with an Error carrying
 * .error_code, and local send failures surface through onSendCDPMessageError.
 */

const NOT_SELECTED = {
  error: "no task space is selected; call taskSpaces.useOrCreate(name) first",
  error_code: "EGO_TASK_SPACE_NOT_SELECTED",
};

const USER_IN_CONTROL = {
  error: "the user is controlling this task space",
  error_code: "EGO_TASK_SPACE_USER_IN_CONTROL",
};

function notFound(id: unknown) {
  return {
    error: `task space not found: ${JSON.stringify(id)}`,
    error_code: "EGO_TASK_SPACE_NOT_FOUND",
  };
}

function egoError(shape: { error: string; error_code: string }) {
  const error: Error & { error_code?: string } = new Error(shape.error);
  error.error_code = shape.error_code;
  return error;
}

function shapeSpace(space: TaskSpace) {
  return {
    taskId: String(space.id),
    id: space.id,
    name: space.name,
    createdBy: space.createdBy,
    ownership: space.ownership,
    recentTabTitles: [],
  };
}

type BridgeOptions = {
  hostConnection: CdpConnection;
  agentConnection: CdpConnection;
  registry: TaskSpaceRegistry;
  browserVersion?: string;
  /** True when the browser was launched headless; used to report visible:false. */
  headless?: boolean;
};

type FinishCloseGuard = {
  spaceId: number;
  targetIds: string[];
  blankTargetIds: string[];
};

function cdpRequestKey(message: { id?: unknown; sessionId?: unknown } | null) {
  return typeof message?.id === "number"
    ? JSON.stringify([message.sessionId ?? null, message.id])
    : undefined;
}

function creationDidNotRun(error: unknown): boolean {
  return error instanceof CdpCommandError || error instanceof CdpDispatchError;
}

export function createEgoBridge(options: BridgeOptions) {
  const { hostConnection, agentConnection, registry } = options;
  // Reserve every wire request ID until its reply; even a non-create can
  // collide with a creation in either order. Only creations carry an owner.
  const rawRequestKeys = new Set<string>();
  const rawRequests = new Map<
    number,
    {
      key: string;
      originalId: number;
      sessionId: string | null;
      spaceId: number | null;
      settleCreate?: PendingCreation;
    }
  >();
  // Chromium omits the session ID when the specified session no longer
  // exists. In-flight wire IDs must be unique across flattened sessions.
  let alternateRawId = 1_000_000_000;
  const hasOutstandingCreate = (spaceId: number) =>
    registry.hasPendingCreations(spaceId);

  async function targetIsGone(
    targetId: string,
    timeoutMs = 750,
  ): Promise<boolean> {
    try {
      await hostConnection.request(
        "Target.getTargetInfo",
        { targetId },
        undefined,
        timeoutMs,
      );
    } catch (error) {
      return (
        error instanceof Error &&
        error.message === "No target with given id found"
      );
    }
    return false;
  }

  async function confirmTargetClosed(targetId: string): Promise<boolean> {
    // Both close paths can return before the tab is gone.
    const deadline = performance.now() + 500;
    while (performance.now() < deadline) {
      if (
        await targetIsGone(
          targetId,
          Math.max(1, Math.ceil(deadline - performance.now())),
        )
      ) {
        registry.untrackTarget(targetId);
        return true;
      }
      if (performance.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return false;
  }

  async function closeTrackedTarget(targetId: string): Promise<boolean> {
    await hostConnection
      .request("Target.closeTarget", { targetId }, undefined, 750)
      .catch(() => {});
    return confirmTargetClosed(targetId);
  }

  async function closeBlankTarget(
    targetId: string,
    scopeMatches: () => boolean,
  ): Promise<boolean> {
    const deadline = performance.now() + 800;
    function budget() {
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining <= 0) throw new Error("Blank tab verification timed out");
      return Math.min(500, remaining);
    }
    const attached = await hostConnection
      .request(
        "Target.attachToTarget",
        { targetId, flatten: true },
        undefined,
        budget(),
      )
      .catch(() => undefined);
    if (!attached?.sessionId) return false;
    const { sessionId } = attached;
    const cleanupTimeoutMs = 200;
    const source = `ego-finish-guard://${randomUUID()}`;
    let context: number | undefined;
    let scriptId: string | undefined;
    let ownedFrame: string | undefined;
    let seenPause = false;
    let signalPause: (result?: string) => void = () => {};
    const paused = new Promise<string | undefined>((resolve) => {
      signalPause = resolve;
    });
    const stop = hostConnection.onMessage((raw) => {
      let event;
      try {
        event = JSON.parse(raw);
      } catch {
        return;
      }
      if (event.sessionId !== sessionId) return;
      const params = event.params;
      if (
        event.method === "Debugger.scriptParsed" &&
        context !== undefined &&
        params?.executionContextId === context &&
        params?.url === source
      ) {
        scriptId = params.scriptId;
      } else if (event.method === "Debugger.paused") {
        seenPause = true;
        const top = params?.callFrames?.[0];
        ownedFrame =
          scriptId && top?.location?.scriptId === scriptId
            ? top.callFrameId
            : undefined;
        signalPause(ownedFrame);
      } else if (event.method === "Debugger.resumed") {
        ownedFrame = undefined;
      }
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let closeRequested = false;
    try {
      const { frameTree } = await hostConnection.request(
        "Page.getFrameTree",
        {},
        sessionId,
        budget(),
      );
      const { executionContextId } = await hostConnection.request(
        "Page.createIsolatedWorld",
        { frameId: frameTree.frame.id, worldName: "ego.finish.guard" },
        sessionId,
        budget(),
      );
      if (!Number.isSafeInteger(executionContextId) || !scopeMatches())
        return false;
      context = executionContextId;
      await hostConnection.request("Debugger.enable", {}, sessionId, budget());
      if (seenPause || !scopeMatches()) return false;
      // Inspect closed shadow roots while page scripts are paused. A probe
      // in an isolated world identifies our own pause by script and frame.
      const pauseTimeoutMs = budget();
      const probe = hostConnection
        .request(
          "Runtime.evaluate",
          {
            contextId: context,
            expression: `debugger;\n//# sourceURL=${source}`,
          },
          sessionId,
          pauseTimeoutMs,
        )
        .then(
          () => undefined,
          () => undefined,
        );
      timer = setTimeout(signalPause, pauseTimeoutMs);
      const callFrameId = await Promise.race([paused, probe]);
      if (!callFrameId || ownedFrame !== callFrameId) return false;
      const { root } = await hostConnection.request(
        "DOM.getDocument",
        { depth: 2, pierce: true },
        sessionId,
        budget(),
      );
      const html = root?.children?.[0];
      const [head, body] = html?.children ?? [];
      if (
        html?.nodeName !== "HTML" ||
        head?.nodeName !== "HEAD" ||
        body?.nodeName !== "BODY" ||
        [html, head, body].some((node) => node.shadowRoots?.length)
      )
        return false;
      if (ownedFrame !== callFrameId || !scopeMatches()) return false;
      // Evaluating on the paused frame also refuses a stale pause after resume.
      const reply = await hostConnection
        .request(
          "Debugger.evaluateOnCallFrame",
          {
            callFrameId,
            expression: `location.href === "about:blank" &&
              document.childNodes.length === 1 &&
              document.documentElement?.childNodes.length === 2 &&
              document.documentElement.attributes.length === 0 &&
              document.head?.attributes.length === 0 && !document.head.hasChildNodes() &&
              document.body?.attributes.length === 0 && !document.body.hasChildNodes() &&
              !document.documentElement.shadowRoot && !document.head.shadowRoot && !document.body.shadowRoot &&
              document.adoptedStyleSheets.length === 0 &&
              (window.close(), window.closed)`,
            returnByValue: true,
          },
          sessionId,
          budget(),
        )
        .catch(() => undefined);
      closeRequested = reply?.result?.value !== false;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
      if (ownedFrame) {
        await hostConnection
          .request("Debugger.resume", {}, sessionId, cleanupTimeoutMs)
          .catch(() => {});
      }
      stop();
      await hostConnection
        .request(
          "Target.detachFromTarget",
          { sessionId },
          undefined,
          cleanupTimeoutMs,
        )
        .catch(() => {});
    }
    return closeRequested && (await confirmTargetClosed(targetId));
  }

  function commitCreation(
    receipt: PendingCreation,
    spaceId: number,
    targetId: string | null,
  ) {
    if (registry.shared) {
      receipt.record(targetId);
      return registry.withFreshState(() => {});
    }
    if (targetId !== null) {
      registry.trackTarget(targetId, spaceId);
      registry.setActive(targetId, spaceId);
    }
    receipt();
  }

  async function createTrackedTab(
    space: TaskSpace,
    url: string,
  ): Promise<string> {
    const release = registry.beginCreation(space.id);
    const getId = (created: { targetId?: unknown } | undefined) => {
      if (typeof created?.targetId !== "string" || !created.targetId) {
        throw new Error("Target.createTarget returned no target ID");
      }
      return created.targetId;
    };
    try {
      const created = await hostConnection.request(
        "Target.createTarget",
        { url },
        undefined,
        undefined,
        (outcome) => {
          try {
            const targetId = "result" in outcome ? getId(outcome.result) : null;
            void Promise.resolve(
              commitCreation(release, space.id, targetId),
            ).catch(() => {});
          } catch {
            // Invalid or non-durable receipts cannot authorize cleanup.
          }
        },
      );
      const targetId = getId(created);
      await commitCreation(release, space.id, targetId);
      return targetId;
    } catch (error) {
      // A timeout is not a rejection; only its own late reply can release it.
      if (creationDidNotRun(error)) release();
      throw error;
    }
  }

  function startTrackedTab(space: TaskSpace, url: string) {
    const creation = createTrackedTab(space, url);
    // The operation may reject before the initiating lease finishes releasing.
    void creation.catch(() => {});
    return creation;
  }

  const bridge: Record<string, any> = {
    onCDPMessage: null,
    onSendCDPMessageError: null,

    sendCDPMessage(payload: string) {
      const space = registry.current();
      const blocked = !space
        ? NOT_SELECTED
        : space.ownership !== "agent"
          ? USER_IN_CONTROL
          : null;
      if (blocked) {
        if (registry.shared) throw egoError(blocked);
        const callback = bridge.onSendCDPMessageError;
        if (typeof callback === "function") {
          queueMicrotask(() => callback(blocked.error, blocked.error_code));
        }
        return;
      }
      // Keep the space's tab bookkeeping consistent when the runtime manages
      // tabs through raw CDP instead of ego.createTab.
      let parsed;
      try {
        parsed = JSON.parse(payload);
      } catch {
        parsed = null;
      }
      const requestKey = cdpRequestKey(parsed);
      let wireId: number | undefined;
      if (requestKey !== undefined) {
        if (rawRequestKeys.has(requestKey)) {
          throw egoError({
            error: "CDP request ID is already in use.",
            error_code: "EGO_INVALID_ARGUMENT",
          });
        }
        const originalId: number = parsed.id;
        wireId = originalId;
        if (rawRequests.has(originalId)) {
          while (rawRequests.has(alternateRawId)) alternateRawId++;
          wireId = alternateRawId++;
        }
        const isCreate = parsed.method === "Target.createTarget";
        const settleCreate = isCreate
          ? registry.beginCreation(space.id)
          : undefined;
        rawRequestKeys.add(requestKey);
        rawRequests.set(wireId, {
          key: requestKey,
          originalId,
          sessionId: parsed.sessionId ?? null,
          spaceId: isCreate ? space.id : null,
          settleCreate,
        });
        if (wireId !== originalId)
          payload = JSON.stringify({ ...parsed, id: wireId });
      }
      if (
        parsed?.method === "Target.activateTarget" &&
        parsed.params?.targetId
      ) {
        registry.setActive(parsed.params.targetId);
      }
      try {
        agentConnection.sendRaw(payload);
      } catch (error) {
        if (wireId !== undefined && requestKey !== undefined) {
          rawRequests.get(wireId)?.settleCreate?.();
          rawRequests.delete(wireId);
          rawRequestKeys.delete(requestKey);
        }
        throw error;
      }
    },

    async listTabs() {
      const space = registry.current();
      if (!space) {
        return NOT_SELECTED;
      }
      if (space.ownership !== "agent") {
        return USER_IN_CONTROL;
      }
      const trackedBefore = new Set(space.targetIds);
      const { targetInfos } = await hostConnection.request(
        "Target.getTargets",
        {},
        undefined,
        750,
      );
      if (!Array.isArray(targetInfos))
        return { tabs: [], verifiedScope: false };
      const pages = targetInfos.filter((t) => t.type === "page");
      const live = new Set(pages.map((page) => page.targetId));
      // Absence from a list is not proof of closure. Verify each missing ID
      // individually; timeouts and other errors leave the registry unchanged.
      await Promise.all(
        [...trackedBefore]
          .filter((id) => !live.has(id))
          .map(async (targetId) => {
            if (await targetIsGone(targetId)) {
              registry.untrackTarget(targetId);
            }
          }),
      );
      const current = registry.current();
      if (current?.id !== space.id || current.ownership !== "agent") {
        return { tabs: [], verifiedScope: false };
      }
      const tracked = new Set(current.targetIds);
      const verifiedScope =
        !hasOutstandingCreate(current.id) &&
        [...tracked].every((id) => live.has(id));
      const tabs = pages
        .filter((p) => tracked.has(p.targetId))
        .map((p, index) => ({
          targetId: p.targetId,
          title: p.title || "",
          url: p.url || "",
          ...(typeof p.openerId === "string" ? { openerId: p.openerId } : {}),
          active: p.targetId === current.activeTargetId,
          index,
        }));
      if (tabs.length > 0 && !tabs.some((tab) => tab.active)) {
        tabs[tabs.length - 1].active = true;
      }
      return { tabs, verifiedScope };
    },

    async createTab(url = "about:blank") {
      const start = await registry.withFreshState(() => {
        const space = registry.current();
        if (!space) return { error: NOT_SELECTED };
        if (space.ownership !== "agent") return { error: USER_IN_CONTROL };
        return { creation: startTrackedTab(space, url) };
      });
      if (!start.creation) return start.error;
      return { targetId: await start.creation, created: true };
    },

    async listTaskSpaces() {
      return { taskSpaces: registry.list().map(shapeSpace) };
    },

    async createTaskSpace(name: string) {
      if (typeof name !== "string" || name === "") {
        return {
          error: "createTaskSpace requires a non-empty name",
          error_code: "EGO_INVALID_ARGUMENT",
        };
      }
      const { id, creation } = await registry.withFreshState(() => {
        const space = registry.create(name);
        // A fresh space starts with one blank tab for session attachment.
        return {
          id: space.id,
          creation: startTrackedTab(space, "about:blank"),
        };
      });
      try {
        await creation;
      } catch (error) {
        // A timed-out seed may still appear; retain its registry and marker.
        if (creationDidNotRun(error))
          await registry.withFreshState(() => {
            const latest = registry.get(id);
            if (
              latest?.ownership === "agent" &&
              latest.targetIds.length === 0 &&
              registry.current()?.id !== id &&
              !hasOutstandingCreate(id)
            ) {
              registry.remove(id);
            }
          });
        throw error;
      }
      return await registry.withFreshState(() => {
        const space = registry.get(id);
        return space ? shapeSpace(space) : notFound(id);
      });
    },

    async useTaskSpace(id: number) {
      const space = registry.select(Number(id));
      if (!space) {
        return notFound(id);
      }
      return {};
    },

    async claimTaskSpace(id: number, _name?: string) {
      const space = registry.setOwnership(Number(id), "agent");
      if (!space) {
        return notFound(id);
      }
      return shapeSpace(space);
    },

    async handOffTaskSpace() {
      const space = registry.current();
      if (!space) {
        return NOT_SELECTED;
      }
      if (space.ownership === "user") {
        return USER_IN_CONTROL;
      }
      registry.setOwnership(space.id, "agentDelegatedToUser");
      return { visible: !options.headless };
    },

    async takeOverTaskSpace() {
      const space = registry.current();
      if (!space) {
        return NOT_SELECTED;
      }
      const previousOwnership = space.ownership;
      if (previousOwnership === "user") {
        return {
          error: "Finished task spaces must be claimed explicitly.",
          error_code: "EGO_TASK_SPACE_INACTIVE",
        };
      }
      registry.setOwnership(space.id, "agent");
      return { previousOwnership };
    },

    async completeTaskSpace() {
      // keep:true — the page stays open for the user; control moves to them.
      const space = registry.current();
      if (!space) {
        return NOT_SELECTED;
      }
      registry.setOwnership(space.id, "user");
      return { visible: !options.headless };
    },

    async closeTaskSpace() {
      const space = await registry.withFreshState(() => registry.current());
      if (!space) {
        return NOT_SELECTED;
      }
      if (space.ownership !== "agent") {
        return USER_IN_CONTROL;
      }
      const current = () => {
        const latest = registry.current();
        return latest?.id === space.id &&
          latest.ownership === "agent" &&
          !hasOutstandingCreate(latest.id)
          ? latest
          : null;
      };
      const remaining = new Set(space.targetIds);
      for (const targetId of remaining) {
        const closed = await registry.withFreshState(async () => {
          const latest = current();
          return (
            latest?.targetIds.length === remaining.size &&
            latest.targetIds.every((id) => remaining.has(id)) &&
            (await closeTrackedTarget(targetId))
          );
        });
        if (!closed) break;
        remaining.delete(targetId);
      }
      return await registry.withFreshState(() => {
        const latest = current();
        if (!latest || remaining.size > 0 || latest.targetIds.length > 0) {
          return {
            error: "Some task space tabs could not be closed. Try again.",
          };
        }
        registry.remove(latest.id);
        return {};
      });
    },

    async closeTaskSpaceIfUnchanged(guard: FinishCloseGuard) {
      if (
        !Number.isSafeInteger(guard?.spaceId) ||
        !Array.isArray(guard?.targetIds) ||
        !Array.isArray(guard?.blankTargetIds)
      ) {
        return { closed: false };
      }
      const expected = new Set(guard.targetIds);
      const blanks = new Set(guard.blankTargetIds);
      const current = () => {
        const space = registry.current();
        return space?.id === guard.spaceId &&
          space.ownership === "agent" &&
          !hasOutstandingCreate(space.id)
          ? space
          : null;
      };
      const scopeMatches = () => {
        const space = current();
        return (
          space?.targetIds.length === expected.size &&
          space.targetIds.every((id) => expected.has(id))
        );
      };
      const inventoryMatches = async () => {
        const inventory = await listTabs();
        return (
          inventory.verifiedScope === true &&
          inventory.tabs.length === expected.size &&
          inventory.tabs.every(
            ({ targetId, url }: { targetId: string; url: string }) =>
              expected.has(targetId) &&
              (!blanks.has(targetId) || url === "about:blank"),
          )
        );
      };
      if (
        [...blanks].some((id) => !expected.has(id)) ||
        !(await registry.withFreshState(
          async () => (await inventoryMatches()) && scopeMatches(),
        ))
      ) {
        return { closed: false };
      }

      const isBlank = async (targetId: string) => {
        const info = await hostConnection
          .request("Target.getTargetInfo", { targetId }, undefined, 250)
          .catch(() => undefined);
        return info?.targetInfo?.url === "about:blank";
      };
      for (const targetId of blanks) {
        if (!(await isBlank(targetId))) return { closed: false };
      }
      for (const targetId of [
        ...blanks,
        ...[...expected].filter((id) => !blanks.has(id)),
      ]) {
        const closed = await registry.withFreshState(async () => {
          if (!(await inventoryMatches())) return false;
          if (blanks.has(targetId) && !(await isBlank(targetId))) return false;
          if (!scopeMatches()) return false;
          return blanks.has(targetId)
            ? closeBlankTarget(targetId, scopeMatches)
            : closeTrackedTarget(targetId);
        });
        if (!closed) return { closed: false };
        expected.delete(targetId);
      }
      return await registry.withFreshState(() => {
        const after = current();
        if (!after || after.targetIds.length !== 0) return { closed: false };
        registry.remove(after.id);
        return { closed: true };
      });
    },

    async snapshot(snapshotOptions: any = {}) {
      const space = await registry.withFreshState(() => registry.current());
      if (!space) {
        throw egoError(NOT_SELECTED);
      }
      if (space.ownership !== "agent") {
        // Rejecting with the stable code is the contract probeAgentControl
        // relies on while polling for control to come back.
        throw egoError(USER_IN_CONTROL);
      }
      const targetId = space.activeTargetId ?? space.targetIds.at(-1);
      if (!targetId) {
        throw egoError({
          error: "the task space has no tab to snapshot",
          error_code: "EGO_SNAPSHOT_FAILED",
        });
      }
      // Outer try/catch ensures every failure path — including a CDP timeout
      // or socket drop on Target.attachToTarget — surfaces as EGO_SNAPSHOT_FAILED
      // rather than a plain Error without error_code. Already-coded ego errors
      // (e.g. EGO_TASK_SPACE_USER_IN_CONTROL) are re-thrown unchanged.
      try {
        const attached = await hostConnection.request("Target.attachToTarget", {
          targetId,
          flatten: true,
        });
        const sessionId = attached.sessionId;
        try {
          await hostConnection.request("Accessibility.enable", {}, sessionId);
          const tree = await hostConnection.request(
            "Accessibility.getFullAXTree",
            {},
            sessionId,
          );
          if (!Array.isArray(tree.nodes)) {
            throw egoError({
              error: "Accessibility.getFullAXTree returned no nodes",
              error_code: "EGO_SNAPSHOT_FAILED",
            });
          }
          await registry.withFreshState(() => {
            const latest = registry.current();
            if (
              latest?.id !== space.id ||
              !latest.targetIds.includes(targetId)
            ) {
              throw egoError(NOT_SELECTED);
            }
            if (latest.ownership !== "agent") throw egoError(USER_IN_CONTROL);
          });
          return renderAxTree(tree.nodes, {
            maxResultLength: snapshotOptions.maxResultLength,
          });
        } finally {
          hostConnection
            .request("Target.detachFromTarget", { sessionId })
            .catch(() => {});
        }
      } catch (err: any) {
        if (err?.error_code) throw err;
        throw egoError({
          error: String(err?.message ?? err),
          error_code: "EGO_SNAPSHOT_FAILED",
        });
      }
    },

    async getBrowserVersion() {
      return {
        currentVersion: options.browserVersion || "ego-windows-host",
        updateAvailable: false,
      };
    },

    // The rest of the v2 runtime's ego contract. The host drives one browser
    // profile, so profiles() reports just that one; the agent-cursor hooks have
    // nothing to draw on here and are accepted as no-ops.
    async listProfiles() {
      return {
        profiles: [{ id: "Default", name: "agent", isDefault: true }],
      };
    },
    async setAgentTaskState(_taskState?: unknown) {},
    async animationHighlightMouseToPosition(_x?: number, _y?: number) {},
  };

  const listTabs = bridge.listTabs;

  function ignoreUpdate(operation: () => void) {
    try {
      void Promise.resolve(registry.withFreshState(operation)).catch(() => {});
    } catch {
      // A failed update must not hide CDP events or clear an unsettled creation.
    }
  }

  function forward(raw: string) {
    const callback = bridge.onCDPMessage;
    if (typeof callback === "function") callback(raw);
  }

  if (registry.shared) {
    for (const method of [
      "listTabs",
      "listTaskSpaces",
      "useTaskSpace",
      "claimTaskSpace",
      "handOffTaskSpace",
      "takeOverTaskSpace",
      "completeTaskSpace",
    ]) {
      const operation = bridge[method];
      bridge[method] = (...args: unknown[]) =>
        registry.withFreshState(() => operation(...args));
    }
    const send = bridge.sendCDPMessage;
    bridge.sendCDPMessage = (payload: string) => {
      return Promise.resolve(
        registry.withFreshState(() => send(payload)),
      ).catch((error) => {
        const callback = bridge.onSendCDPMessageError;
        if (typeof callback !== "function") throw error;
        callback(error?.message ?? String(error), error?.error_code);
      });
    };
  }

  agentConnection.onMessage((raw) => {
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      data = null;
    }
    if (
      data?.method === "Target.targetDestroyed" &&
      typeof data.params?.targetId === "string"
    ) {
      ignoreUpdate(() => registry.untrackTarget(data.params.targetId));
    }
    const request = rawRequests.get(data?.id);
    if (request) {
      const missingSession =
        data.sessionId == null &&
        request.sessionId !== null &&
        data.error?.code === -32001;
      if (missingSession || request.sessionId === (data.sessionId ?? null)) {
        const { originalId, sessionId, spaceId } = request;
        const targetId = data.result?.targetId;
        const created = typeof targetId === "string" && targetId;
        if (originalId !== data.id || missingSession) {
          raw = JSON.stringify({
            ...data,
            id: originalId,
            ...(sessionId !== null ? { sessionId } : {}),
          });
        }
        if (spaceId === null || created || data.error) {
          rawRequests.delete(data.id);
          rawRequestKeys.delete(request.key);
          if (request.settleCreate && spaceId !== null) {
            try {
              const commit = commitCreation(
                request.settleCreate,
                spaceId,
                created && !data.error ? targetId : null,
              );
              if (registry.shared) {
                void Promise.resolve(commit).then(
                  () => forward(raw),
                  () => forward(raw),
                );
                return;
              }
            } catch {
              // Keep forwarding the wire result even when a write failed.
            }
          }
        }
      }
    }
    forward(raw);
  });

  return bridge;
}
