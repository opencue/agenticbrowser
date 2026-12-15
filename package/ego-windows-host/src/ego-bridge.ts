import { CdpCommandError, CdpConnection } from "./cdp-connection.js";
import { TaskSpaceRegistry, TaskSpace } from "./task-spaces.js";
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

export function createEgoBridge(options: BridgeOptions) {
  const { hostConnection, agentConnection, registry } = options;
  // Reserve every wire request ID until its reply; even a non-create can
  // collide with a creation in either order. Only creations carry an owner.
  const rawRequests = new Map<string, number | null>();
  const creatingTabs = new Map<number, number>();
  const uncertainCreates = new Set<number>();
  const hasOutstandingCreate = (spaceId: number) =>
    creatingTabs.has(spaceId) ||
    uncertainCreates.has(spaceId) ||
    [...rawRequests.values()].includes(spaceId);

  async function targetIsGone(targetId: string): Promise<boolean> {
    try {
      await hostConnection.request(
        "Target.getTargetInfo",
        { targetId },
        undefined,
        750,
      );
    } catch (error) {
      return (
        error instanceof Error &&
        error.message === "No target with given id found"
      );
    }
    return false;
  }

  async function closeTrackedTarget(targetId: string): Promise<boolean> {
    // Target.closeTarget can acknowledge the request while the tab is alive.
    await hostConnection
      .request("Target.closeTarget", { targetId })
      .catch(() => {});
    const deadline = Date.now() + 500;
    while (!(await targetIsGone(targetId))) {
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    registry.untrackTarget(targetId);
    return true;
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
      if (requestKey !== undefined) {
        if (rawRequests.has(requestKey)) {
          throw egoError({
            error: "CDP request ID is already in use.",
            error_code: "EGO_INVALID_ARGUMENT",
          });
        }
        rawRequests.set(
          requestKey,
          parsed.method === "Target.createTarget" ? space.id : null,
        );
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
        if (requestKey !== undefined) rawRequests.delete(requestKey);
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
      const { targetInfos } = await hostConnection.request("Target.getTargets");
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
      const space = registry.current();
      if (!space) {
        return NOT_SELECTED;
      }
      if (space.ownership !== "agent") {
        return USER_IN_CONTROL;
      }
      creatingTabs.set(space.id, (creatingTabs.get(space.id) ?? 0) + 1);
      try {
        const created = await hostConnection.request("Target.createTarget", {
          url,
        });
        if (typeof created?.targetId !== "string" || !created.targetId) {
          throw new Error("Target.createTarget returned no target ID");
        }
        registry.trackTarget(created.targetId, space.id);
        registry.setActive(created.targetId, space.id);
        return { targetId: created.targetId, created: true };
      } catch (error) {
        // A timeout or disconnect cannot prove that Chrome did not open a
        // tab. Do not remove the space while the result is unattributed.
        if (!(error instanceof CdpCommandError)) uncertainCreates.add(space.id);
        throw error;
      } finally {
        const remaining = (creatingTabs.get(space.id) ?? 1) - 1;
        if (remaining > 0) creatingTabs.set(space.id, remaining);
        else creatingTabs.delete(space.id);
      }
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
      const space = registry.create(name);
      // A fresh space starts with one blank tab so the runtime always has a
      // target to attach its session to.
      let created: { targetId: string };
      try {
        created = await hostConnection.request("Target.createTarget", {
          url: "about:blank",
        });
      } catch (error) {
        // The space was persisted before the CDP call. Remove it so a failed
        // createTaskSpace does not leave an empty zombie space in the registry.
        try {
          registry.remove(space.id);
        } catch {
          // Keep the CDP failure as the reported cause.
        }
        throw error;
      }
      registry.trackTarget(created.targetId, space.id);
      registry.setActive(created.targetId, space.id);
      return shapeSpace(registry.get(space.id));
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
      const space = registry.current();
      if (!space) {
        return NOT_SELECTED;
      }
      if (space.ownership !== "agent") {
        return USER_IN_CONTROL;
      }
      const unchanged = () =>
        registry.current() === space &&
        space.ownership === "agent" &&
        !hasOutstandingCreate(space.id);
      const remaining = new Set(space.targetIds);
      for (const targetId of remaining) {
        if (
          !unchanged() ||
          space.targetIds.length !== remaining.size ||
          !space.targetIds.every((id) => remaining.has(id)) ||
          !(await closeTrackedTarget(targetId))
        )
          break;
        remaining.delete(targetId);
      }
      if (!unchanged() || remaining.size > 0 || space.targetIds.length > 0) {
        return {
          error: "Some task space tabs could not be closed. Try again.",
        };
      }
      registry.remove(space.id);
      return {};
    },

    async closeTaskSpaceIfUnchanged(guard: FinishCloseGuard) {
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
        const inventory = await bridge.listTabs();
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
        !(await inventoryMatches()) ||
        !scopeMatches()
      ) {
        return { closed: false };
      }

      const isBlank = async (targetId: string) => {
        const info = await hostConnection
          .request("Target.getTargetInfo", { targetId })
          .catch(() => undefined);
        return info?.targetInfo?.url === "about:blank";
      };
      for (const targetId of blanks) {
        if (!(await isBlank(targetId))) return { closed: false };
      }
      for (const targetId of expected) {
        if (!(await inventoryMatches())) return { closed: false };
        if (blanks.has(targetId) && !(await isBlank(targetId))) {
          return { closed: false };
        }
        if (!scopeMatches()) return { closed: false };
        if (!(await closeTrackedTarget(targetId))) return { closed: false };
        expected.delete(targetId);
      }
      const after = current();
      if (!after || after.targetIds.length !== 0) return { closed: false };
      registry.remove(after.id);
      return { closed: true };
    },

    async snapshot(snapshotOptions: any = {}) {
      const space = registry.current();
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
      registry.untrackTarget(data.params.targetId);
    }
    const key = cdpRequestKey(data);
    if (key !== undefined) {
      const spaceId = rawRequests.get(key);
      rawRequests.delete(key);
      if (typeof spaceId === "number") {
        const targetId = data.result?.targetId;
        if (typeof targetId === "string" && targetId) {
          registry.trackTarget(targetId, spaceId);
          registry.setActive(targetId, spaceId);
        } else if (!data.error) {
          uncertainCreates.add(spaceId);
        }
      }
    }
    const callback = bridge.onCDPMessage;
    if (typeof callback === "function") {
      callback(raw);
    }
  });

  return bridge;
}
