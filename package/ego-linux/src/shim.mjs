import { ensureBrowser, sharedBrowserEndpoint, WM_CLASS } from "./chrome.mjs";
import {
  activateWindowByClass,
  captureDesktopFocus,
  restoreDesktopFocus,
} from "./platform.mjs";
import { connectCdp } from "./transport.mjs";
import { createDesktopFocusGuard } from "./focus-guard.mjs";
import { isBackgroundInstance } from "./instance.mjs";
import { visibleOnDemand } from "./low-memory.mjs";
import { createTabsApi } from "./tabs.mjs";
import { createSnapshotApi } from "./snapshot.mjs";
import { currentCloseMinutes } from "./space-idle.mjs";
import { createTaskSpacesApi } from "./task-spaces.mjs";
import { createCursorApi } from "./cursor.mjs";
import { createWindowFit } from "./window-fit.mjs";
import { createUserActionApi, notifyUserAction } from "./user-action.mjs";
import {
  collaborationInboxEnabled,
  createCollaborationStore,
} from "./collaboration-store.mjs";

/**
 * Whether agent tabs are created in the background and their activation kept
 * logical. Headed: yes, so an agent never takes the tab a person is looking at.
 * Headless: no — nobody is looking, and Chrome does not render a hidden
 * headless tab, so input to it is never acknowledged.
 */
export function agentTabsStayInBackground({ headless = false } = {}) {
  return !headless;
}

/** The single profile id `ego.listProfiles()` reports and `createTaskSpace` accepts. */
const AGENT_PROFILE_ID = "Default";

/**
 * Build the `globalThis.ego` object the ego-browser harness expects, backed by a
 * plain Chromium over CDP instead of the macOS-only ego lite app.
 *
 * The full native surface the harness uses is 15 methods plus 2 callbacks; every
 * one of them is implemented or explicitly degraded here. See README.md for the
 * per-method fidelity table.
 */
export async function createEgoShim({
  headless = false,
  lowMemory = false,
  // v2 waits for a new space's default tab; v1 keeps spaces targetless until
  // their first navigation.
  defaultSpaceTab = false,
  beforeRun,
} = {}) {
  const startupFocus = headless ? null : await captureDesktopFocus();
  let browser = await ensureBrowser({ headless, lowMemory });
  if (beforeRun && !process.env.EGO_LINUX_CDP_URL) {
    const asked = Date.now();
    await beforeRun({ headless: browser.headless ?? headless });
    // It may have been stopped or replaced while this run stood in line.
    if (Date.now() - asked >= 400) {
      const { launched } = browser;
      browser = await ensureBrowser({ headless, lowMemory });
      browser = { ...browser, launched: launched || browser.launched };
    }
  }
  const {
    wsUrl,
    port,
    pid,
    launched,
    headless: runningHeadless = headless,
  } = browser;
  const desktopFocus = createDesktopFocusGuard({
    browserPid: pid,
    getActiveWindow: runningHeadless
      ? async () => null
      : () => captureDesktopFocus(),
    restoreFocus: (focus, thief) => restoreDesktopFocus(focus, { thief }),
  });
  if (launched) {
    await desktopFocus.restoreAfter("launch-browser", startupFocus);
  }
  const manualWindows = !runningHeadless && visibleOnDemand();
  const cdp = await connectCdp(wsUrl, {
    nativeDesktopViewport: !runningHeadless,
    visibleOnDemand: manualWindows,
  });

  // External endpoints have no managed launch record to tell us their mode.
  if (beforeRun && process.env.EGO_LINUX_CDP_URL) {
    const { userAgent } = await cdp.call("Browser.getVersion");
    await beforeRun({ headless: /headless/i.test(userAgent) });
  }

  // Agent selection is private to this CDP connection. A person may be working
  // in any other task-space tab — not only the Spaces overview — while several
  // agents navigate, click, type and capture their own pages in the background.
  // Explicit presentation (Open / handoff) uses the shim's internal CDP path
  // and still raises the requested task through presentSpace().
  //
  // Headless is the exception: nobody is looking, and Chrome does not render a
  // hidden tab there, so input to a background agent tab is never acknowledged
  // (Input.dispatchMouseEvent hangs until the caller's timeout). Agent tabs are
  // foreground there.
  function shouldAutoFocusAgentTab() {
    return !agentTabsStayInBackground({ headless: runningHeadless });
  }

  // browser.switchTab() is implemented by the harness with
  // Target.activateTarget. Acknowledge that as a logical per-agent selection;
  // real foreground activation is reserved for presentSpace().
  cdp.setBackgroundAgentTabs(!shouldAutoFocusAgentTab());

  // The background browser has no logins of its own; they come from the shared
  // one, over a connection that opens no window there.
  let sharedBrowser;
  async function connectSharedBrowser() {
    const url = await sharedBrowserEndpoint();
    const shared =
      url &&
      (await connectCdp(url, { visibleOnDemand: true }).catch(() => null));
    if (!shared) {
      process.stderr.write(
        "ego-browser: the shared browser is not running, so this isolated " +
          "space starts without its logins\n",
      );
    }
    return shared || null;
  }

  const taskSpaces = createTaskSpacesApi(cdp, {
    ...(isBackgroundInstance() && {
      loginSource: () => (sharedBrowser ??= connectSharedBrowser()),
    }),
    shouldAutoFocus: shouldAutoFocusAgentTab,
    activateWindow: () => activateWindowByClass({ wmClass: WM_CLASS, pid }),
    guardBackground: desktopFocus.run,
  });
  cdp.watchActiveTarget((targetId) => {
    if (targetId) void taskSpaces.noteActiveTarget(targetId).catch(() => {});
  });
  cdp.watchAttachedTarget?.((targetId) => {
    void taskSpaces.noteTargetUsed(targetId).catch(() => {});
  });
  cdp.setPageControlGuard(() => taskSpaces.pageControlErrorSync());
  cdp.setBeforeCloseTarget?.((targetIds) =>
    taskSpaces.keepWindowBeforeClose(targetIds),
  );
  if (taskSpaces.syncIsolatedLocalStorage()) {
    cdp.setBeforeNavigate((request) =>
      taskSpaces.seedStorageBeforeNavigate(request),
    );
  }
  // Downloads are armed per browser context, and a space owns one — so the
  // harness's context-less setDownloadBehavior has to be aimed at the space the
  // agent is actually in. See aimDownloadsAtCurrentSpace in transport.mjs.
  cdp.setDownloadContext(() => taskSpaces.selectedContextId());
  const tabs = createTabsApi(cdp, {
    port,
    getScope: (live) => taskSpaces.selectedScope(live),
    shouldAutoFocus: shouldAutoFocusAgentTab,
    guardBackground: desktopFocus.run,
  });
  const snapshot = createSnapshotApi(cdp, { listTabs: tabs.listTabs });
  const cursor = createCursorApi(cdp, { listTabs: tabs.listTabs });
  const collaborationStore = collaborationInboxEnabled()
    ? createCollaborationStore()
    : null;
  const userActions = createUserActionApi(cdp, {
    listTabs: tabs.listTabs,
    collaborationStore,
  });

  // Every pointer event the harness sends moves the overlay, and a press ripples
  // where it landed — so a user watching the window sees the agent work.
  cdp.watchMouse((params) => {
    // A wheel does not move the pointer, and page.wheel() defaults its
    // coordinates to (0, 0) — following those would snap the cursor into the
    // corner on every scroll.
    if (params.type === "mouseWheel") return;
    if (params.type === "mousePressed") cursor.press(params.x, params.y);
    else if (params.type === "mouseReleased")
      cursor.release(params.x, params.y);
    else cursor.moveTo(params.x, params.y);
  });

  // Typing is the one action with nothing to watch: fill() dispatches no pointer
  // event at all, so without this a whole form fills itself with no explanation.
  cdp.watchKeys(() => cursor.typed());

  // Top-level window resizing can raise Chrome on Linux, so ordinary background
  // automation never follows emulated viewport sizes. Keep the old cosmetic
  // behavior available only as an explicit desktop preference.
  const windowFit = createWindowFit(cdp, {
    enabled: !manualWindows && process.env.EGO_LINUX_FOLLOW_VIEWPORT === "1",
  });
  cdp.watchViewport((metrics) => {
    void windowFit.follow(metrics, cdp.attachedHint()).catch(() => {});
  });

  cdp.watchNavigation((_url, targetId) => {
    void taskSpaces.noteContent(targetId).catch(() => {});
    // A navigation destroys the overlay with the document it lives in. This is
    // a good time to arm the cursor again.
    void cursor.watchPage().catch(() => {});
  });

  const ego = {
    // --- CDP transport: exact passthrough -----------------------------------
    sendCDPMessage: (payload) => cdp.sendRaw(payload),
    onCDPMessage: null,
    onSendCDPMessageError: null,

    // --- Tabs ---------------------------------------------------------------
    listTabs: tabs.listTabs,
    createTab: (url) => taskSpaces.createTabInSelectedSpace(tabs, url),

    // --- Observation --------------------------------------------------------
    // Reading is most of what an agent does, and none of it dispatches pointer
    // events — so a session that only opened pages and snapshotted them drew no
    // cursor at all, and looked idle. Showing the read is what makes the window
    // legible while the agent is thinking rather than clicking.
    // The label is deliberately left up afterwards: a snapshot returns in
    // milliseconds, so clearing it on completion made "reading" flash for less
    // than a frame. moveTo and pulseAt take it down when real input arrives.
    async snapshot(options) {
      cursor.reading();
      return snapshot.snapshot(options);
    },
    async snapshotInSession(options, sessions) {
      const error = taskSpaces.pageControlErrorSync();
      if (error) return error;
      cursor.reading();
      return snapshot.snapshot(options, sessions);
    },

    // --- Task spaces --------------------------------------------------------
    listTaskSpaces: taskSpaces.listTaskSpaces,
    // The port drives one agent profile, so it is the only (and default) entry.
    listProfiles: async () => ({
      profiles: [{ id: AGENT_PROFILE_ID, name: "agent", isDefault: true }],
    }),
    // The v2 harness waits for a new space's single default tab (the native app
    // opens one); with defaultSpaceTab the space gets an about:blank tab right
    // away instead of staying targetless until the first navigation.
    async createTaskSpace(name, profileId, options) {
      if (profileId !== undefined && profileId !== AGENT_PROFILE_ID) {
        return {
          error: `unknown profile id ${JSON.stringify(profileId)}; this port has only "${AGENT_PROFILE_ID}"`,
          error_code: "EGO_PROFILE_NOT_FOUND",
        };
      }
      const result = await taskSpaces.createTaskSpace(
        name,
        options ?? { closeAfterMinutes: currentCloseMinutes() },
      );
      if (defaultSpaceTab && !result?.error) {
        await taskSpaces.createTabInSelectedSpace(tabs, "about:blank", {
          startTab: true,
        });
      }
      void cursor.watchPage().catch(() => {});
      return result;
    },
    async useTaskSpace(id) {
      const result = await taskSpaces.useTaskSpace(id);
      if (result?.readOnly !== true) {
        void cursor.watchPage().catch(() => {});
      }
      return result;
    },
    claimTaskSpace: taskSpaces.claimTaskSpace,
    // Handing a space back to the user drops the agent overlay, and taking it
    // over brings it back — the same signal the native app's Space overlay gives.
    async handOffTaskSpace(id, options) {
      const result = await taskSpaces.handOffTaskSpace(
        id,
        options ?? { closeAfterMinutes: currentCloseMinutes() },
      );
      cursor.hide();
      return result;
    },
    // Public agent calls are focus-protected by default. A same-turn explicit
    // user request may opt in with { focus: true } unless only the human Spaces
    // panel and desktop launcher can raise windows.
    presentTaskSpace: (id, options) =>
      taskSpaces.presentTaskSpace(id, {
        allowFocus: !manualWindows && options?.focus === true,
        keepPause: options?.keepPause === true,
      }),
    async showUserAction(action) {
      let enriched = action;
      if (
        collaborationStore &&
        !Number.isInteger(Number(action?.taskSpaceId))
      ) {
        const selected = await taskSpaces.selectedTaskSpace();
        if (selected) {
          enriched = {
            ...action,
            taskSpaceId: selected.id,
            taskSpaceName: selected.name,
            agentProfile: selected.profile,
            agentSession: selected.session,
          };
        }
      }
      return userActions.show(enriched);
    },
    waitForUserAction: userActions.wait,
    clearUserAction: userActions.clear,
    notifyUserAction,
    async takeOverTaskSpace(id) {
      const result = await taskSpaces.takeOverTaskSpace(id);
      if (result?.error) return result;
      await userActions.markResumed().catch(() => {});
      await userActions.clear().catch(() => {});
      cursor.show();
      return result;
    },
    pauseForTeam: taskSpaces.pauseForTeam,
    resumeForTeam: taskSpaces.resumeForTeam,
    completeTaskSpace: taskSpaces.completeTaskSpace,
    closeTaskSpace: taskSpaces.closeTaskSpace,
    closeTaskSpaceIfUnchanged: taskSpaces.closeTaskSpaceIfUnchanged,
    prepareFailedTaskSpaceCleanup: taskSpaces.prepareFailedTaskSpaceCleanup,

    // --- The agent's cursor -------------------------------------------------
    animationHighlightMouseToPosition: (x, y) => cursor.moveTo(x, y),
    setAgentTaskState: (taskState) => cursor.setTaskState(taskState),
    recordAgentClick: (x, y) => cursor.recordClick(x, y),

    // Not upstream surface: a Linux-port extension an agent calls directly to
    // show a human what it is talking about. `ego` is a global in the heredoc,
    // so this reads as `await ego.highlight("free shipping")`.
    highlight: (target, options) => cursor.highlight(target, options),
    clearHighlight: () => cursor.clearHighlight(),

    // --- App-lifecycle: no-ops on Linux -------------------------------------
    async getBrowserVersion() {
      const version = await cdp.call("Browser.getVersion");
      return {
        version: version.product,
        revision: version.revision,
        linuxPort: true,
      };
    },
    async upgradeBrowser() {
      // The Linux port has no bundled app to upgrade; the user's Chrome updates
      // itself. Reporting "done" keeps the harness's upgrade path a no-op.
      return { done: false, reason: "not applicable on the Linux port" };
    },
  };

  cdp.bind(ego);
  return {
    ego,
    cdp,
    ensureWindowTarget: taskSpaces.ensureWindowTarget,
    cleanupCreatedEmptySpaces: taskSpaces.cleanupCreatedEmptySpaces,
    settlePopups: taskSpaces.settlePopups,
    closeUnusedStartTabs: taskSpaces.closeUnusedStartTabs,
    closeDeadServerTabs: taskSpaces.closeDeadServerTabs,
    cleanupAgentSessionSpaces: taskSpaces.cleanupAgentSessionSpaces,
    dismissCursor: cursor.dismiss,
    collaborationStore,
    presentTaskSpaceForPanel: (id) =>
      taskSpaces.presentTaskSpace(id, { allowFocus: true }),
    closeAllIdle: taskSpaces.closeAllIdle,
    close: () => {
      void sharedBrowser?.then((shared) => shared?.close());
      return cdp.close();
    },
    port,
    wsUrl,
  };
}
