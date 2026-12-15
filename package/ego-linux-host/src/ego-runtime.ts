/**
 * Daemon-side implementations of globalThis.ego methods.
 *
 * Enforces Task Space isolation (listTabs / createTab) and user-control
 * blocks on snapshot / page-domain CDP.
 */

import { randomUUID } from "node:crypto";
import type { CdpBridge, CdpPageTarget } from "./cdp-bridge.js";
import { makeEgoError } from "./errors.js";
import type { RpcEvent } from "./rpc.js";
import { snapshotPage, type SnapshotOptions } from "./snapshot-engine.js";
import {
  USER_SPACE_ID,
  type PrunedSpace,
  type Space,
  type SpaceManager,
} from "./space-manager.js";

/** Browser-level CDP domains that remain allowed under user control. */
function isBrowserLevelMethod(method: string): boolean {
  return method.startsWith("Target.") || method.startsWith("Browser.");
}

export type EgoRuntimeDeps = {
  spaceManager: SpaceManager;
  getCdp: () => CdpBridge;
  ensureSession: () => Promise<string>;
  /** Whether Chrome was started without a visible desktop window. */
  headless?: boolean;
  /** Package version reported by ping when routed through runtime (optional). */
  version?: string;
};

export type EgoRuntime = {
  handle(method: string, params?: any): Promise<any>;
  listReconciledTabs(): Promise<CdpPageTarget[]>;
  closeSpace(
    id: number,
    eligible?: () => boolean,
    reason?: PrunedSpace["reason"],
  ): Promise<boolean>;
  /** Subscribe to runtime-pushed events (cdp.message, cdp.sendError). */
  onEvent(handler: (ev: RpcEvent) => void): () => void;
  /**
   * Forward all CDP messages from the current bridge to event subscribers.
   * Call after connect / reconnect. Returns unsubscribe.
   */
  attachCdpForwarding(): () => void;
};

export type FinishCloseGuard = {
  spaceId: number;
  targetIds: string[];
  blankTargetIds: string[];
};

function normalizeMethod(method: string): string {
  if (method.startsWith("ego.")) return method.slice(4);
  return method;
}

function publicSpace(space: {
  taskId: string;
  id: number;
  name: string;
  createdBy: string;
  ownership: string;
  recentTabTitles?: string[];
}) {
  return {
    taskId: space.taskId,
    id: space.id,
    name: space.name,
    createdBy: space.createdBy,
    ownership: space.ownership,
    ...(space.recentTabTitles
      ? { recentTabTitles: [...space.recentTabTitles] }
      : {}),
  };
}

/**
 * Create the ego method dispatcher used by the host daemon.
 */
export function createEgoRuntime(deps: EgoRuntimeDeps): EgoRuntime {
  const eventHandlers = new Set<(ev: RpcEvent) => void>();
  const pendingTabCreates = new Map<number, number>();
  const closingOpeners = new Map<string, number>();
  const popupAncestry = new Map<string, PopupAncestry>();
  let detachCdp: (() => void) | undefined;

  function emit(ev: RpcEvent): void {
    for (const h of eventHandlers) {
      try {
        h(ev);
      } catch {
        // subscriber errors must not break the runtime
      }
    }
  }

  function onEvent(handler: (ev: RpcEvent) => void): () => void {
    eventHandlers.add(handler);
    return () => {
      eventHandlers.delete(handler);
    };
  }

  function attachCdpForwarding(): () => void {
    if (detachCdp) {
      detachCdp();
      detachCdp = undefined;
    }
    const cdp = deps.getCdp();
    const handler = (msg: any) => {
      emit({ event: "cdp.message", params: { payload: JSON.stringify(msg) } });
    };
    if (typeof cdp.onMessage === "function") {
      detachCdp = cdp.onMessage(handler);
    } else {
      // Fallback: events only (responses with id may be missed)
      detachCdp = cdp.onEvent(handler);
    }
    return () => {
      if (detachCdp) {
        detachCdp();
        detachCdp = undefined;
      }
    };
  }

  function emitSendError(message: string, error_code?: string): void {
    emit({
      event: "cdp.sendError",
      params: {
        message,
        ...(error_code ? { error_code } : {}),
      },
    });
  }

  async function targetIsGone(
    cdp: CdpBridge,
    targetId: string,
  ): Promise<boolean> {
    try {
      await cdp.send("Target.getTargetInfo", { targetId });
    } catch (error) {
      return (
        error instanceof Error &&
        error.message ===
          "CDP error for Target.getTargetInfo: No target with given id found"
      );
    }
    return false;
  }

  type PopupAncestry = Pick<
    CdpPageTarget,
    "targetId" | "openerId" | "openerFrameId"
  >;
  function rememberPopup({ targetId, openerId, openerFrameId }: PopupAncestry) {
    if (!openerId && !openerFrameId) return;
    const previous = popupAncestry.get(targetId);
    popupAncestry.set(targetId, {
      targetId,
      openerFrameId: openerFrameId ?? previous?.openerFrameId,
      openerId: previous?.openerId ?? openerId,
    });
  }

  function trackPopups(targets: PopupAncestry[] = []): void {
    // Keep only unresolved ancestry, including evidence from previous RPCs.
    for (const tab of targets) rememberPopup(tab);
    // CDP does not promise that an opener precedes its child in the list.
    let updated = true;
    while (updated) {
      updated = false;
      for (const {
        targetId,
        openerId,
        openerFrameId,
      } of popupAncestry.values()) {
        if (deps.spaceManager.spaceIdForTarget(targetId) !== null) {
          popupAncestry.delete(targetId);
          continue;
        }
        const ownerFor = (id?: string) =>
          id
            ? (deps.spaceManager.spaceIdForTarget(id) ?? closingOpeners.get(id))
            : undefined;
        // Chrome may replace openerId with a living ancestor. The original
        // main-frame token still identifies the opener after it closes.
        const owner = ownerFor(openerFrameId) ?? ownerFor(openerId);
        if (owner !== undefined && deps.spaceManager.get(owner)) {
          deps.spaceManager.trackPopup(targetId, owner);
          popupAncestry.delete(targetId);
          updated = true;
        }
      }
    }
  }

  function removeClosedSpace(id: number, reason?: PrunedSpace["reason"]) {
    deps.spaceManager.close(id, reason);
    for (const [targetId, spaceId] of closingOpeners) {
      if (spaceId === id) closingOpeners.delete(targetId);
    }
  }

  function rememberClosedTarget(targetId: string): void {
    const owner = deps.spaceManager.spaceIdForTarget(targetId);
    if (owner !== null) closingOpeners.set(targetId, owner);
    popupAncestry.delete(targetId);
    deps.spaceManager.untrackTarget(targetId);
  }

  async function listReconciledTabs() {
    const cdp = deps.getCdp();
    const tracked = deps.spaceManager
      .list()
      .flatMap((space) => space.targetIds);
    const all = await cdp.listPageTargets();
    trackPopups(all);
    const visible = new Set(all.map(({ targetId }) => targetId));
    await Promise.all(
      tracked
        .filter((id) => !visible.has(id))
        .map(async (id) => {
          if (await targetIsGone(cdp, id)) rememberClosedTarget(id);
        }),
    );
    deps.spaceManager.reconcileTargets(all);
    return all;
  }

  async function listTabs(): Promise<{ tabs: any[]; verifiedScope: boolean }> {
    const all = await listReconciledTabs();
    const selected = deps.spaceManager.selected();
    const visible = new Set(all.map(({ targetId }) => targetId));
    const verifiedScope =
      selected !== null &&
      !pendingTabCreates.has(selected.id) &&
      selected.targetIds.every((id) => visible.has(id));
    const allowed = new Set(selected?.targetIds);
    const filtered = all.filter((t) => allowed.has(t.targetId));
    const activeTargetId = deps.spaceManager.activeTargetForSelected();
    const fallbackTargetId = filtered.at(-1)?.targetId;
    const tabs = filtered.map((t, index) => ({
      targetId: t.targetId,
      title: t.title,
      url: t.url,
      active: t.targetId === (activeTargetId ?? fallbackTargetId),
      index,
    }));
    return { tabs, verifiedScope };
  }

  async function createTab(params: { url?: string } = {}): Promise<{
    targetId: string;
    created: true;
  }> {
    const selected = deps.spaceManager.selected();
    if (!selected) {
      throw makeEgoError(
        "EGO_TASK_SPACE_NOT_SELECTED",
        "task space not selected",
      );
    }
    const url =
      typeof params?.url === "string" && params.url !== ""
        ? params.url
        : "about:blank";
    const cdp = deps.getCdp();
    pendingTabCreates.set(
      selected.id,
      (pendingTabCreates.get(selected.id) ?? 0) + 1,
    );
    try {
      const targetId = await cdp.createTarget(url);
      try {
        deps.spaceManager.assignTarget(targetId, selected.id);
      } catch (error) {
        await cdp
          .send("Target.closeTarget", { targetId })
          .catch(() => undefined);
        throw error;
      }
      return { targetId, created: true };
    } finally {
      const remaining = (pendingTabCreates.get(selected.id) ?? 1) - 1;
      if (remaining === 0) pendingTabCreates.delete(selected.id);
      else pendingTabCreates.set(selected.id, remaining);
    }
  }

  async function snapshot(params: SnapshotOptions = {}): Promise<{
    content: string;
    refs: any[];
  }> {
    if (deps.spaceManager.isPageControlBlocked()) {
      throw makeEgoError(
        "EGO_TASK_SPACE_USER_IN_CONTROL",
        "task space is under user control; claim or takeOver before page ops",
      );
    }
    const sessionId = await deps.ensureSession();
    try {
      return await snapshotPage(deps.getCdp(), sessionId, params);
    } finally {
      await deps
        .getCdp()
        .send("Target.detachFromTarget", { sessionId })
        .catch(() => {});
    }
  }

  async function sendCDPMessage(params: {
    payload?: string;
  }): Promise<{ ok: true }> {
    const raw = params?.payload;
    if (typeof raw !== "string" || raw === "") {
      throw makeEgoError(
        "EGO_INVALID_ARGUMENT",
        "sendCDPMessage requires { payload: string }",
      );
    }

    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch (err) {
      emitSendError(
        `invalid CDP payload JSON: ${err instanceof Error ? err.message : String(err)}`,
        "EGO_INVALID_ARGUMENT",
      );
      return { ok: true };
    }

    const method = typeof msg?.method === "string" ? msg.method : "";
    const pageDomain = method ? !isBrowserLevelMethod(method) : true;

    if (pageDomain && deps.spaceManager.isPageControlBlocked()) {
      emitSendError(
        "task space is under user control; claim or takeOver before page ops",
        "EGO_TASK_SPACE_USER_IN_CONTROL",
      );
      return { ok: true };
    }

    try {
      if (
        method === "Target.activateTarget" &&
        typeof msg?.params?.targetId === "string"
      ) {
        try {
          deps.spaceManager.setActiveTarget(msg.params.targetId);
        } catch {
          // The CDP layer remains authoritative for browser-level targets that
          // do not belong to the selected task space.
        }
      }
      deps.getCdp().sendRaw(msg);
    } catch (err) {
      const code =
        err &&
        typeof err === "object" &&
        typeof (err as { error_code?: string }).error_code === "string"
          ? (err as { error_code: string }).error_code
          : "EGO_CDP_SEND_FAILED";
      const message =
        err instanceof Error
          ? err.message
          : typeof err === "string"
            ? err
            : String(err);
      emitSendError(message, code);
    }
    return { ok: true };
  }

  async function listTaskSpaces() {
    await listReconciledTabs();
    return { taskSpaces: deps.spaceManager.listPublic() };
  }

  async function createTaskSpace(params: { name?: string } = {}) {
    const name =
      typeof params?.name === "string" && params.name !== ""
        ? params.name
        : "untitled";
    const { space, reused } = deps.spaceManager.useOrCreateAgentSpace(name);
    return { ...publicSpace(space), reused };
  }

  async function useTaskSpace(params: { id?: number } = {}) {
    const id = Number(params?.id);
    if (!Number.isFinite(id)) {
      return {
        error: "useTaskSpace requires { id: number }",
        error_code: "EGO_INVALID_ARGUMENT",
      };
    }
    const result = deps.spaceManager.use(id);
    if (result.ok === false) {
      return { error: result.error, error_code: result.error_code };
    }
    return publicSpace(result.space);
  }

  async function claimTaskSpace(params: { id?: number; name?: string } = {}) {
    const id = Number(params?.id);
    if (!Number.isFinite(id)) {
      throw makeEgoError(
        "EGO_INVALID_ARGUMENT",
        "claimTaskSpace requires { id: number }",
      );
    }
    try {
      const space = deps.spaceManager.claim(
        id,
        typeof params?.name === "string" ? params.name : undefined,
      );
      return publicSpace(space);
    } catch (err) {
      if (
        err &&
        typeof err === "object" &&
        (err as { error_code?: string }).error_code
      ) {
        throw err;
      }
      throw makeEgoError(
        "EGO_OPERATION_FAILED",
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  async function completeTaskSpace() {
    if (!deps.spaceManager.selected()) {
      throw makeEgoError(
        "EGO_TASK_SPACE_NOT_SELECTED",
        "task space not selected",
      );
    }
    const presentation = await presentTaskSpace();
    deps.spaceManager.completeKeep();
    return presentation;
  }

  async function closeTaskSpace() {
    const selected = deps.spaceManager.selected();
    if (!selected) {
      throw makeEgoError(
        "EGO_TASK_SPACE_NOT_SELECTED",
        "task space not selected",
      );
    }
    if (selected.ownership !== "agent" || selected.id === USER_SPACE_ID) {
      throw makeEgoError(
        "EGO_TASK_SPACE_USER_IN_CONTROL",
        "task space is under user control; claim or takeOver before closing",
      );
    }
    if (
      !(await closeSpace(
        selected.id,
        () => deps.spaceManager.selected()?.id === selected.id,
      ))
    ) {
      throw makeEgoError(
        "EGO_OPERATION_FAILED",
        "Some task space tabs could not be closed. Try again.",
      );
    }
    return { done: true };
  }

  async function closeSpace(
    id: number,
    eligible = () => true,
    reason?: PrunedSpace["reason"],
  ): Promise<boolean> {
    const initial = deps.spaceManager.get(id);
    if (!initial || id === USER_SPACE_ID) return false;
    const owner = initial.ownership;
    const current = () => {
      const space = deps.spaceManager.get(id);
      return space?.ownership === owner &&
        !pendingTabCreates.has(id) &&
        eligible()
        ? space
        : null;
    };
    const initialTargets = new Set(initial.targetIds);
    await listReconciledTabs();
    const space = current();
    if (!space || !space.targetIds.every((id) => initialTargets.has(id)))
      return false;
    const expected = new Set(space.targetIds);
    const blanks =
      reason === "abandoned" ? new Set(expected) : new Set<string>();
    return closeSpaceTargets(id, expected, blanks, current, reason);
  }

  async function closeSpaceTargets(
    spaceId: number,
    expected: Set<string>,
    blanks: Set<string>,
    current: () => Space | null,
    reason?: PrunedSpace["reason"],
  ): Promise<boolean> {
    const cdp = deps.getCdp();
    const inventoryMatches = async () => {
      const all = await cdp.listPageTargets();
      trackPopups(all);
      const live = new Map(all.map((tab) => [tab.targetId, tab]));
      return [...expected].every(
        (id) =>
          live.has(id) &&
          (!blanks.has(id) || live.get(id)?.url === "about:blank"),
      );
    };
    const scopeMatches = () => {
      // Reconcile together: replay can announce descendants before parents.
      trackPopups();
      const space = current();
      return (
        space?.targetIds.length === expected.size &&
        space.targetIds.every((id) => expected.has(id))
      );
    };
    const isBlank = async (targetId: string) => {
      const info = await cdp
        .send("Target.getTargetInfo", { targetId })
        .catch(() => undefined);
      return info?.targetInfo?.url === "about:blank";
    };
    const requestBlankClose = async (targetId: string) => {
      const sessionId = await cdp.attach(targetId).catch(() => undefined);
      if (!sessionId) return false;
      const pauseTimeoutMs = 500;
      const source = `ego-finish-guard://${randomUUID()}`;
      let context: number | undefined;
      let scriptId: string | undefined;
      let ownedFrame: string | undefined;
      let seenPause = false;
      let signalPause: (result?: string) => void = () => {};
      const paused = new Promise<string | undefined>((resolve) => {
        signalPause = resolve;
      });
      const stop = cdp.onEvent((event) => {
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
      try {
        const { frameTree } = await cdp.send(
          "Page.getFrameTree",
          {},
          sessionId,
        );
        const { executionContextId } = await cdp.send(
          "Page.createIsolatedWorld",
          { frameId: frameTree.frame.id, worldName: "ego.finish.guard" },
          sessionId,
        );
        if (!Number.isSafeInteger(executionContextId) || !scopeMatches())
          return false;
        context = executionContextId;
        await cdp.send("Debugger.enable", {}, sessionId, pauseTimeoutMs);
        if (seenPause || !scopeMatches()) return false;
        // Inspect closed shadow roots while page scripts are paused. A probe
        // in an isolated world identifies our own pause by script and frame.
        const probe = cdp
          .send(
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
        const { root } = await cdp.send(
          "DOM.getDocument",
          { depth: 2, pierce: true },
          sessionId,
          pauseTimeoutMs,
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
        const reply = await cdp
          .send(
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
            pauseTimeoutMs,
          )
          .catch(() => undefined);
        return reply?.result?.value !== false;
      } catch {
        return false;
      } finally {
        clearTimeout(timer);
        if (ownedFrame) {
          await cdp
            .send("Debugger.resume", {}, sessionId, pauseTimeoutMs)
            .catch(() => {});
        }
        stop();
        await cdp
          .send(
            "Target.detachFromTarget",
            { sessionId },
            undefined,
            pauseTimeoutMs,
          )
          .catch(() => {});
      }
    };
    if (!scopeMatches()) return false;
    const stopWatching = cdp.onEvent((msg) => {
      if (
        msg.method !== "Target.targetCreated" &&
        msg.method !== "Target.targetInfoChanged"
      )
        return;
      const tab = msg.params?.targetInfo;
      if (tab?.type === "page" && typeof tab.targetId === "string")
        rememberPopup(tab);
    });
    const discoverySessions: string[] = [];
    const startDiscovery = async () => {
      const { sessionId } = await cdp.send("Target.attachToBrowserTarget");
      if (typeof sessionId !== "string" || !sessionId) return false;
      discoverySessions.push(sessionId);
      await cdp.send(
        "Target.setDiscoverTargets",
        {
          discover: true,
          filter: [{ type: "page" }],
        },
        sessionId,
      );
      return true;
    };
    try {
      // Observe a popup even if a concurrent bulk list is incomplete. A space
      // that never contained a tab has no opener to watch.
      if (
        (expected.size > 0 || [...closingOpeners.values()].includes(spaceId)) &&
        !(await startDiscovery())
      )
        return false;
      if (!(await inventoryMatches()) || !scopeMatches()) return false;
      for (const targetId of blanks) {
        if (!(await isBlank(targetId))) return false;
      }
      for (const targetId of [
        ...blanks,
        ...[...expected].filter((id) => !blanks.has(id)),
      ]) {
        if (!(await inventoryMatches())) return false;
        if (blanks.has(targetId) && !(await isBlank(targetId))) return false;
        if (!scopeMatches()) return false;
        // Keep attribution across failed or partial inventories and retries.
        closingOpeners.set(targetId, spaceId);
        if (blanks.has(targetId)) {
          if (!(await requestBlankClose(targetId))) return false;
        } else {
          await cdp.send("Target.closeTarget", { targetId }).catch(() => {});
        }
        // An acknowledgement or a missing entry in a bulk list isn't proof.
        const deadline = Date.now() + 500;
        while (!(await targetIsGone(cdp, targetId))) {
          if (Date.now() >= deadline) return false;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        rememberClosedTarget(targetId);
        expected.delete(targetId);
      }
      if (!(await inventoryMatches()) || !scopeMatches()) return false;
      if ([...closingOpeners.values()].includes(spaceId)) {
        // Discovery on a fresh browser session replays existing pages before
        // replying, even when the ordinary list or the root events lag.
        if (!(await startDiscovery())) return false;
      }
      if (!scopeMatches()) return false;
      removeClosedSpace(spaceId, reason);
      return true;
    } finally {
      stopWatching();
      trackPopups();
      await Promise.all(
        discoverySessions.map((sessionId) =>
          cdp.send("Target.detachFromTarget", { sessionId }).catch(() => {}),
        ),
      );
    }
  }

  async function closeTaskSpaceIfUnchanged(guard: FinishCloseGuard) {
    const notClosed = { closed: false };
    if (
      !Array.isArray(guard.targetIds) ||
      !Array.isArray(guard.blankTargetIds) ||
      guard.spaceId === USER_SPACE_ID
    ) {
      return notClosed;
    }
    const expected = new Set(guard.targetIds);
    const blanks = new Set(guard.blankTargetIds);
    const current = () => {
      const selected = deps.spaceManager.selected();
      return selected?.ownership === "agent" &&
        selected.id === guard.spaceId &&
        !pendingTabCreates.has(guard.spaceId)
        ? selected
        : null;
    };
    if (![...blanks].every((id) => expected.has(id))) return notClosed;
    return {
      closed: await closeSpaceTargets(guard.spaceId, expected, blanks, current),
    };
  }

  async function presentTaskSpace(params: { id?: number } = {}): Promise<{
    done: true;
    visible: boolean;
    reason?: "headless" | "no-live-tab" | "raise-failed";
  }> {
    const selected = deps.spaceManager.selected();
    const spaceId = Number.isFinite(Number(params.id))
      ? Number(params.id)
      : selected?.id;
    if (!spaceId) {
      throw makeEgoError(
        "EGO_TASK_SPACE_NOT_SELECTED",
        "task space not selected",
      );
    }

    const cdp = deps.getCdp();
    const allTargets = await listReconciledTabs();
    const space = deps.spaceManager
      .list()
      .find((candidate) => candidate.id === spaceId);
    if (!space) {
      throw makeEgoError(
        "EGO_TASK_SPACE_NOT_FOUND",
        `task space not found: ${spaceId}`,
      );
    }
    const selectedTargets = new Set(space.targetIds);
    const liveTargets = allTargets.filter((target) =>
      selectedTargets.has(target.targetId),
    );
    const activeTargetId = deps.spaceManager.activeTargetFor(spaceId);
    const activeTarget = liveTargets.find(
      (candidate) => candidate.targetId === activeTargetId,
    );
    const target =
      (activeTarget?.url !== "about:blank" ? activeTarget : undefined) ??
      liveTargets.find((candidate) => candidate.url !== "about:blank") ??
      activeTarget ??
      liveTargets.at(-1);
    if (!target) {
      return { done: true, visible: false, reason: "no-live-tab" };
    }

    await cdp
      .send("Target.activateTarget", { targetId: target.targetId })
      .catch(() => {});
    deps.spaceManager.setActiveTarget(target.targetId, spaceId);
    if (deps.headless === true) {
      return { done: true, visible: false, reason: "headless" };
    }

    try {
      const { windowId } = await cdp.send("Browser.getWindowForTarget", {
        targetId: target.targetId,
      });
      const { bounds } = await cdp.send("Browser.getWindowBounds", {
        windowId,
      });
      if (bounds?.windowState === "minimized") {
        await cdp.send("Browser.setWindowBounds", {
          windowId,
          bounds: { windowState: "normal" },
        });
      }
    } catch {
      // Some compositors reject window-bound operations. Page.bringToFront may
      // still succeed, so keep trying rather than claiming the raise failed.
    }

    let sessionId: string | undefined;
    try {
      sessionId = await cdp.attach(target.targetId);
      await cdp.send("Page.bringToFront", {}, sessionId);
      return { done: true, visible: true };
    } catch {
      return { done: true, visible: false, reason: "raise-failed" };
    } finally {
      if (sessionId) {
        await cdp
          .send("Target.detachFromTarget", { sessionId })
          .catch(() => {});
      }
    }
  }

  async function handOffTaskSpace() {
    if (!deps.spaceManager.selected()) {
      throw makeEgoError(
        "EGO_TASK_SPACE_NOT_SELECTED",
        "task space not selected",
      );
    }
    // Raise the selected page before ownership moves to the user. If Chrome is
    // headless or the window cannot be raised, return that fact to the caller
    // instead of claiming the user can see it.
    const presentation = await presentTaskSpace();
    deps.spaceManager.handOff();
    return presentation;
  }

  async function takeOverTaskSpace() {
    if (!deps.spaceManager.selected()) {
      throw makeEgoError(
        "EGO_TASK_SPACE_NOT_SELECTED",
        "task space not selected",
      );
    }
    deps.spaceManager.takeOver();
    return { done: true };
  }

  async function handle(method: string, params: any = {}): Promise<any> {
    const name = normalizeMethod(method);
    switch (name) {
      case "listTaskSpaces":
        return listTaskSpaces();
      case "createTaskSpace":
        return createTaskSpace(params);
      case "useTaskSpace":
        return useTaskSpace(params);
      case "claimTaskSpace":
        return claimTaskSpace(params);
      case "completeTaskSpace":
        return completeTaskSpace();
      case "closeTaskSpace":
        return closeTaskSpace();
      case "closeTaskSpaceIfUnchanged":
        return closeTaskSpaceIfUnchanged(params);
      case "handOffTaskSpace":
        return handOffTaskSpace();
      case "presentTaskSpace":
        return presentTaskSpace(params);
      case "takeOverTaskSpace":
        return takeOverTaskSpace();
      case "listTabs":
        return listTabs();
      case "createTab":
        return createTab(params);
      case "snapshot":
        return snapshot(params);
      case "sendCDPMessage":
        return sendCDPMessage(params);
      default:
        throw makeEgoError(
          "EGO_INVALID_ARGUMENT",
          `unknown ego method: ${method}`,
        );
    }
  }

  return {
    handle,
    listReconciledTabs,
    closeSpace,
    onEvent,
    attachCdpForwarding,
  };
}
