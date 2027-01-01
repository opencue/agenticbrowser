/**
 * CDP transport, shared between the harness and this shim.
 *
 * The harness talks to the native layer through exactly three members
 * (see package/ego-browser-v2/src/browser-runtime.ts):
 *
 *   ego.sendCDPMessage(jsonString)   — a serialized { id, method, params, sessionId? }
 *   ego.onCDPMessage(jsonString)     — a raw protocol message, parsed by handleMessage
 *   ego.onSendCDPMessageError(msg, code)
 *
 * Chrome's browser-level WebSocket speaks that exact wire format when sessions
 * are attached with `flatten: true` (which ensureSession() does), so harness
 * traffic is a straight passthrough.
 *
 * The shim also needs its own calls (Target.getTargets for listTabs, the
 * snapshot's DOM walk, ...). Both parties share one socket, so request ids are
 * partitioned: the harness counts up from 1, the shim from INTERNAL_ID_BASE.
 * Responses to shim ids are consumed here and never reach the harness, which
 * would otherwise see ids it has no pending entry for.
 */

const OPEN_TIMEOUT_MS = 10000;
const CALL_TIMEOUT_MS = 30000;
const INTERNAL_ID_BASE = 1_000_000;
const DESKTOP_VIEWPORT_MIN_WIDTH = 1000;
const binaryDecoder = new TextDecoder();

/**
 * A fixed desktop viewport inside a visible Chrome window creates a smaller
 * renderer surface with grey bands around it. Once Chrome has put a target in
 * that state, clearing the override is not reliable on Linux; prevent the
 * headed desktop override from reaching the target in the first place.
 * Mobile emulation and deterministic headless dimensions remain untouched.
 * So is a size that page.shots() asks for (`takeExactViewport`): it lasts for one
 * picture, and an agent's tab is normally not the one on screen, where clearing
 * it gave the window's size back each time it was tried.
 */
export function normalizeHeadedDesktopViewport(payload, enabled) {
  if (!enabled || !payload.includes("Emulation.setDeviceMetricsOverride")) {
    return payload;
  }
  try {
    const message = JSON.parse(payload);
    const width = Number(message.params?.width);
    const height = Number(message.params?.height);
    if (
      message.method !== "Emulation.setDeviceMetricsOverride" ||
      message.params?.mobile === true ||
      !Number.isFinite(width) ||
      !Number.isFinite(height) ||
      width < DESKTOP_VIEWPORT_MIN_WIDTH ||
      height <= 0
    ) {
      return payload;
    }
    return JSON.stringify({
      ...message,
      method: "Emulation.clearDeviceMetricsOverride",
      params: {},
    });
  } catch {
    return payload;
  }
}

/**
 * page.shots() marks its viewport with `egoExact`. Chrome must not see the mark;
 * returns the payload without it, or null when there is none.
 */
export function takeExactViewport(payload) {
  if (!payload.includes('"egoExact"')) return null;
  try {
    const message = JSON.parse(payload);
    if (
      message.method !== "Emulation.setDeviceMetricsOverride" ||
      message.params?.egoExact !== true
    ) {
      return null;
    }
    delete message.params.egoExact;
    return JSON.stringify(message);
  } catch {
    return null;
  }
}

// Fast observation calls should fail fast instead of inheriting the transport's
// 30 second escape hatch. Callers can still override these per operation.
const METHOD_TIMEOUT_MS = new Map([
  ["Target.getTargets", 3000],
  ["Target.getBrowserContexts", 3000],
  ["Browser.getWindowForTarget", 3000],
  ["Browser.getWindowBounds", 3000],
  ["Browser.getVersion", 3000],
  ["Page.captureScreenshot", 2000],
  ["DOMStorage.getDOMStorageItems", 3000],
  ["Storage.getCookies", 5000],
]);

// A timed-out command can still arrive in Chrome after the caller gives up.
// Retry only reads whose late completion cannot duplicate a user-visible act.
const READ_ONLY_RETRY_METHODS = new Set([
  "Target.getTargets",
  "Target.getBrowserContexts",
  "Browser.getWindowForTarget",
  "Browser.getWindowBounds",
  "Browser.getVersion",
  "Page.captureScreenshot",
  "DOMStorage.getDOMStorageItems",
  "Storage.getCookies",
]);

// The harness needs an attached session to capture passive pixels while a human
// owns the page. Everything else crosses the ownership boundary: Target.* can
// open, close, or focus tabs and Browser.* can resize or close the whole browser.
const USER_CONTROL_ALLOWED_METHODS = new Set([
  "Page.captureScreenshot",
  "Browser.getVersion",
  "Browser.getWindowForTarget",
  "Browser.getWindowBounds",
  "Target.getTargets",
  "Target.getTargetInfo",
  "Target.getBrowserContexts",
  "Target.attachToTarget",
  "Target.detachFromTarget",
]);

class CdpCallTimeoutError extends Error {
  constructor(method, timeoutMs) {
    super(`CDP request timed out after ${timeoutMs}ms: ${method}`);
    this.name = "CdpCallTimeoutError";
    this.code = "EGO_CDP_TIMEOUT";
    this.method = method;
    this.timeoutMs = timeoutMs;
  }
}

/** Longest a harness close waits for the visible-on-demand window check. */
const CLOSE_WINDOW_CHECK_MS = 1500;
/** Longest a harness navigation waits for its localStorage seed. */
const NAVIGATION_SEED_MS = 5000;
/** How long a sent close counts as in flight for the next close's check. */
const RECENT_CLOSE_MS = 2000;

function callPolicy(method, options = {}) {
  const configuredTimeout = Number(options.timeoutMs);
  const timeoutMs =
    Number.isFinite(configuredTimeout) && configuredTimeout > 0
      ? Math.round(configuredTimeout)
      : (METHOD_TIMEOUT_MS.get(method) ?? CALL_TIMEOUT_MS);
  const configuredRetries = Number(options.retries);
  const retries =
    Number.isInteger(configuredRetries) && configuredRetries >= 0
      ? configuredRetries
      : READ_ONLY_RETRY_METHODS.has(method)
        ? 1
        : 0;
  return {
    timeoutMs,
    retries,
    retryDelayMs: Number.isFinite(Number(options.retryDelayMs))
      ? Math.max(0, Number(options.retryDelayMs))
      : 25,
    signal: options.signal,
  };
}

function abortError() {
  return Object.assign(new Error("CDP request aborted"), {
    name: "AbortError",
    code: "ABORT_ERR",
  });
}

export async function connectCdp(
  wsUrl,
  { nativeDesktopViewport = false, visibleOnDemand = false } = {},
) {
  const socket = new WebSocket(wsUrl);
  socket.binaryType = "arraybuffer";

  const internalPending = new Map();
  let nextInternalId = INTERNAL_ID_BASE;
  let runtime = null;
  let closed = false;
  let activeTargetId = null;
  let attachedTargetId = null;
  let mouseWatcher = null;
  // Sessions the shim opened for its own reads. Their events belong to the
  // shim, not to the harness.
  const shimSessions = new Set();
  const shimEvents = new Map();
  let keyWatcher = null;
  let navWatcher = null;
  const sessionTargets = new Map();
  const pendingNavigations = new Map();
  const commandKey = ({ id, sessionId }) => `${sessionId ?? ""}:${id}`;
  let viewportWatcher = null;
  let activeTargetWatcher = null;
  let attachedTargetWatcher = null;
  let downloadContextResolver = null;
  let pageControlGuard = null;
  let beforeCloseTarget = null;
  let beforeNavigate = null;
  // Harness sends wait here only while a close is held on its window check,
  // so the browser still sees them in the harness's order.
  const harnessQueue = [];
  let harnessHeld = false;
  // Closes already sent whose tabs may still be listed by Target.getTargets.
  const recentCloses = new Set();
  let backgroundAgentTabs = false;

  /** Track which tab the harness last brought to the front, and which it drives. */
  function noteActivation(payload) {
    try {
      const message = JSON.parse(payload);
      if (message.method === "Input.dispatchMouseEvent") {
        // Where the agent's pointer actually is. The harness announces intent
        // through ego.animationHighlightMouseToPosition, but only these carry
        // the drag path and the press itself, which is what the cursor overlay
        // needs to look like a hand on the mouse rather than a teleport.
        mouseWatcher?.(message.params || {});
      } else if (
        message.method === "Input.dispatchKeyEvent" ||
        message.method === "Input.insertText"
      ) {
        // Typing is the one thing an agent does that leaves no trace until the
        // text appears. Both paths matter: keystrokes and fill()'s bulk insert.
        keyWatcher?.(message.params || {});
      } else if (message.method === "Page.navigate" && message.params?.url) {
        const targetId = message.sessionId
          ? sessionTargets.get(message.sessionId)
          : attachedTargetId;
        if (targetId && message.params.url !== "about:blank") {
          pendingNavigations.set(commandKey(message), {
            url: message.params.url,
            targetId,
          });
        }
      } else if (message.method === "Emulation.setDeviceMetricsOverride") {
        // Emulation resizes the page's viewport, never the OS window — so a
        // mobile layout renders as a narrow strip inside a desktop-sized window.
        viewportWatcher?.(message.params || {});
      } else if (message.method === "Emulation.clearDeviceMetricsOverride") {
        // Explicitly the other half: leaving emulation has to put the window
        // back, or it stays phone-shaped for the rest of the session.
        viewportWatcher?.({ width: 0, height: 0 });
      } else if (
        message.method === "Target.activateTarget" &&
        message.params?.targetId
      ) {
        activeTargetId = message.params.targetId;
        try {
          activeTargetWatcher?.(activeTargetId);
        } catch {
          // Selection tracking must never block the CDP request itself.
        }
      } else if (
        message.method === "Target.attachToTarget" &&
        message.params?.targetId
      ) {
        // ensureSession() attaches to whatever the harness considers current —
        // its preferredTargetId, which the shim cannot see any other way. The
        // shim's own page reads (snapshot) must target the same tab, or the
        // agent observes one page while acting on another.
        attachedTargetId = message.params.targetId;
        attachedTargetWatcher?.(attachedTargetId);
      } else if (
        message.method === "Target.closeTarget" &&
        message.params?.targetId === activeTargetId
      ) {
        activeTargetId = null;
      }
    } catch {
      // Not our concern: the send itself is what matters.
    }
  }

  await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () =>
        reject(
          new Error(`CDP WebSocket did not open within ${OPEN_TIMEOUT_MS}ms`),
        ),
      OPEN_TIMEOUT_MS,
    );
    socket.addEventListener(
      "open",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
    socket.addEventListener(
      "error",
      () => {
        clearTimeout(timer);
        reject(new Error(`failed to connect to CDP endpoint: ${wsUrl}`));
      },
      { once: true },
    );
  });

  socket.addEventListener("message", (event) => {
    const text =
      typeof event.data === "string"
        ? event.data
        : binaryDecoder.decode(event.data);

    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return;
    }

    const needsManualOpen =
      visibleOnDemand && /no browser is open/i.test(data.error?.message);
    if (needsManualOpen) {
      data.error.message +=
        ". Open a window for this profile (for the shared profile, run ego-browser --open), then retry.";
    }

    if (
      data.method === "Target.attachedToTarget" &&
      data.params?.sessionId &&
      data.params.targetInfo?.targetId
    ) {
      sessionTargets.set(
        data.params.sessionId,
        data.params.targetInfo.targetId,
      );
    } else if (
      data.method === "Target.detachedFromTarget" &&
      data.params?.sessionId
    ) {
      sessionTargets.delete(data.params.sessionId);
    }

    const navigationKey = commandKey(data);
    const navigation = pendingNavigations.get(navigationKey);
    if (navigation) {
      pendingNavigations.delete(navigationKey);
      if (
        !data.error &&
        data.result?.frameId &&
        !data.result.errorText &&
        !data.result.isDownload
      ) {
        try {
          navWatcher?.(navigation.url, navigation.targetId);
        } catch {
          // A watcher cannot block the response to the harness.
        }
      }
    }

    if (typeof data.id === "number" && data.id >= INTERNAL_ID_BASE) {
      const entry = internalPending.get(data.id);
      if (!entry) return;
      internalPending.delete(data.id);
      clearTimeout(entry.timer);
      entry.signal?.removeEventListener("abort", entry.abortHandler);
      if (data.error) {
        entry.reject(
          new Error(data.error.message || JSON.stringify(data.error)),
        );
      } else {
        entry.resolve(data.result ?? {});
      }
      return;
    }

    // Events from a session the shim opened are the shim's business. Forwarding
    // them would push them into the harness's event buffer, where drainEvents()
    // hands them to the agent — a screencast alone would bury a task's real
    // events under dozens of frames a second.
    //
    // Responses are not: an id below INTERNAL_ID_BASE answers a harness request.
    // The v2 runtime adopts any session it sees attached to its target — in a
    // later round that is often the one the shim opened first — and swallowing
    // the answers there left every page call hanging until its timeout
    // ("renderer is probably hung").
    if (
      data.sessionId &&
      shimSessions.has(data.sessionId) &&
      typeof data.id !== "number"
    ) {
      shimEvents.get(data.method)?.(data.params || {}, data.sessionId);
      return;
    }

    runtime?.onCDPMessage?.(needsManualOpen ? JSON.stringify(data) : text);
  });

  socket.addEventListener("close", () => {
    closed = true;
    for (const entry of internalPending.values()) {
      clearTimeout(entry.timer);
      entry.signal?.removeEventListener("abort", entry.abortHandler);
      entry.reject(new Error("browser connection closed"));
    }
    internalPending.clear();
    // Mirrors the native bridge's task-level failure: every in-flight harness
    // request fails the same way, so they are all rejected at once.
    runtime?.onSendCDPMessageError?.(
      "browser connection closed",
      "EGO_CDP_CHANNEL_UNAVAILABLE",
    );
  });

  function pumpHarness() {
    while (harnessQueue.length && !harnessHeld) {
      const request = harnessQueue.shift();
      const closing =
        visibleOnDemand && beforeCloseTarget && closeTargetId(request);
      const navigation = !closing && beforeNavigate && navigationOf(request);
      if (!closing && !navigation) {
        socket.send(aimDownloadsAtCurrentSpace(request));
        continue;
      }
      // Closing the last tab would close the only window, which agents may
      // not re-open in visible-on-demand mode. Let the space layer leave a
      // blank behind first — bounded, so a held state lock cannot stall the
      // close; the close goes out whatever that step does. A check that
      // finishes after the timeout can at worst add a blank with
      // newWindow:false — which fails rather than maps a window once the old
      // one is gone — and the next real tab retires it. Closes still in
      // flight count as closing too, or two back-to-back closes of the last
      // two tabs would each see the other as staying open.
      harnessHeld = true;
      let timer;
      Promise.race([
        Promise.resolve().then(() =>
          navigation
            ? beforeNavigate(navigation)
            : beforeCloseTarget([closing, ...recentCloses]),
        ),
        new Promise((resolve) => {
          timer = setTimeout(
            resolve,
            navigation ? NAVIGATION_SEED_MS : CLOSE_WINDOW_CHECK_MS,
          );
        }),
      ])
        .catch(() => {})
        .then(() => {
          clearTimeout(timer);
          harnessHeld = false;
          if (socket.readyState !== WebSocket.OPEN) {
            // Never sent, so never answered: fail them the way the socket's
            // own close fails every in-flight harness request.
            harnessQueue.length = 0;
            runtime?.onSendCDPMessageError?.(
              "browser connection closed",
              "EGO_CDP_CHANNEL_UNAVAILABLE",
            );
            return;
          }
          socket.send(aimDownloadsAtCurrentSpace(request));
          if (closing) {
            recentCloses.add(closing);
            const forget = setTimeout(
              () => recentCloses.delete(closing),
              RECENT_CLOSE_MS,
            );
            forget.unref?.();
          }
          pumpHarness();
        });
    }
  }

  function navigationOf(payload) {
    if (!payload.includes("Page.navigate")) return null;
    try {
      const { method, params, sessionId } = JSON.parse(payload);
      return method === "Page.navigate" && params?.url
        ? { url: params.url, sessionId }
        : null;
    } catch {
      return null;
    }
  }

  function closeTargetId(payload) {
    try {
      const message = JSON.parse(payload);
      return message.method === "Target.closeTarget" && !message.sessionId
        ? message.params?.targetId || null
        : null;
    } catch {
      return null;
    }
  }

  function backgroundTargetParams(params = {}) {
    const background = { ...params, background: true, focus: false };
    if (!visibleOnDemand) return background;
    // Omission lets Chrome map a window when there is no tab strip left.
    // Explicit false asks it to reuse one or fail, without a racy pre-check.
    for (const key of ["left", "top", "width", "height", "windowState"]) {
      delete background[key];
    }
    return { ...background, newWindow: false };
  }

  /**
   * Point the harness's download setup at the space the agent is working in.
   *
   * Browser.setDownloadBehavior with no browserContextId configures the DEFAULT
   * context. That was right when a task space was a plain window, but a space
   * now owns its own context — so the harness's call, which cannot know that,
   * would arm downloads on a context nothing is downloading in. No
   * Page.downloadWillBegin ever fires and page.waitForEvent("download") hangs
   * until it times out.
   *
   * Rewriting on the way out keeps the harness unmodified and keeps the
   * download path the harness chose, which download.path() then reads from.
   */
  function aimDownloadsAtCurrentSpace(payload) {
    if (!downloadContextResolver) return payload;
    if (!payload.includes("Browser.setDownloadBehavior")) return payload;
    try {
      const message = JSON.parse(payload);
      if (message.method !== "Browser.setDownloadBehavior") return payload;
      if (message.params?.browserContextId) return payload;
      const browserContextId = downloadContextResolver();
      if (!browserContextId) return payload;
      return JSON.stringify({
        ...message,
        params: { ...message.params, browserContextId },
      });
    } catch {
      // A payload we cannot parse is one we have no business rewriting.
      return payload;
    }
  }

  function assertOpen() {
    if (closed || socket.readyState !== WebSocket.OPEN) {
      throw new Error("CDP channel is not open");
    }
  }

  // Keep this allowlist exact. Every CDP domain contains commands that can alter
  // the page, tab, window, browser process, or ownership-visible presentation.
  function isUserControlObservationPayload(payload) {
    try {
      return USER_CONTROL_ALLOWED_METHODS.has(JSON.parse(payload)?.method);
    } catch {
      return false;
    }
  }

  function pageControlError(payload) {
    if (!pageControlGuard || isUserControlObservationPayload(payload)) {
      return null;
    }
    return pageControlGuard();
  }

  /**
   * Keep harness CDP requests from asking Chrome to take desktop focus.
   *
   * The harness follows Target.activateTarget with a fresh attachment to the
   * selected target. It does not need Chrome to paint that target in front; it
   * only needs the request to succeed and activeHint() to remember the target.
   * Explicit user presentation uses the shim's internal cdp.call path instead,
   * so Open still performs a real foreground activation.
   */
  function backgroundPayload(payload) {
    if (!backgroundAgentTabs) return payload;
    try {
      const message = JSON.parse(payload);
      if (message.method === "Target.createTarget") {
        return JSON.stringify({
          ...message,
          params: backgroundTargetParams(message.params),
        });
      }
      if (
        message.method !== "Target.activateTarget" &&
        message.method !== "Page.bringToFront" &&
        !(visibleOnDemand && message.method === "Browser.setWindowBounds")
      ) {
        return payload;
      }
      const response = JSON.stringify({
        id: message.id,
        result: {},
        ...(message.sessionId ? { sessionId: message.sessionId } : {}),
      });
      queueMicrotask(() => runtime?.onCDPMessage?.(response));
      return null;
    } catch {
      return payload;
    }
  }

  return {
    /** Policy-checked bridge for harness payloads (ids below the shim's base). */
    sendRaw(payload) {
      assertOpen();
      const blocked = pageControlError(payload);
      if (blocked) {
        runtime?.onSendCDPMessageError?.(blocked.error, blocked.error_code);
        return;
      }
      const exact = takeExactViewport(payload);
      const normalized =
        exact ?? normalizeHeadedDesktopViewport(payload, nativeDesktopViewport);
      // The window does not follow a size that is only there for a picture.
      if (exact === null) noteActivation(normalized);
      const request = backgroundPayload(normalized);
      if (request === null) return;
      harnessQueue.push(request);
      pumpHarness();
    },

    /** Run before a harness Target.closeTarget is sent (visible-on-demand only). */
    setBeforeCloseTarget(hook) {
      beforeCloseTarget = typeof hook === "function" ? hook : null;
    },

    /** Run before a harness Page.navigate is sent; bounded like a close. */
    setBeforeNavigate(hook) {
      beforeNavigate = typeof hook === "function" ? hook : null;
    },

    /** Keep harness-authored tab switches logical until the user asks to see one. */
    setBackgroundAgentTabs(enabled) {
      backgroundAgentTabs = enabled === true;
    },

    /** Select the target for this agent connection without foregrounding it. */
    selectTarget(targetId) {
      activeTargetId = targetId || null;
      try {
        activeTargetWatcher?.(activeTargetId);
      } catch {
        // Selection tracking is best-effort at this transport boundary.
      }
    },

    /** Observe which targets the harness attaches to, i.e. works in. */
    watchAttachedTarget(watcher) {
      attachedTargetWatcher = typeof watcher === "function" ? watcher : null;
    },

    /** Persist logical tab selection outside this short-lived connection. */
    watchActiveTarget(watcher) {
      activeTargetWatcher = typeof watcher === "function" ? watcher : null;
    },

    /**
     * Tell the transport which browser context downloads should be armed for.
     * Set by the shim to the selected task space; see the rewrite below.
     */
    setDownloadContext(resolver) {
      downloadContextResolver = resolver;
    },

    /**
     * Synchronous native-boundary ownership check for harness-authored page CDP.
     *
     * sendRaw cannot await: browser-runtime expects native send failures through
     * onSendCDPMessageError, not a later Promise. The task-space layer therefore
     * exposes a sync state-file read. Only exact passive observation and session
     * attach/detach methods bypass it; takeover itself uses the shim's internal
     * CDP path rather than this harness-authored passthrough.
     */
    setPageControlGuard(guard) {
      pageControlGuard = guard;
    },

    /**
     * The last target the harness explicitly activated, or null.
     * CDP cannot be asked which tab is focused, so the authoritative signal is
     * the harness's own Target.activateTarget call (what browser.switchTab and
     * openOrReuseTab issue). Without this, currentTab() does not follow
     * switchTab() and every helper that reads "the active tab" drifts.
     */
    activeHint: () => activeTargetId,

    /** The target the harness's own CDP session is attached to, or null. */
    attachedHint: () => attachedTargetId,

    /**
     * Observe the harness's mouse input as it goes out. Read-only: the callback
     * runs before the send and its errors are swallowed by noteActivation's
     * catch, so a watcher can never hold up or fail an action.
     */
    watchMouse(handler) {
      mouseWatcher = handler;
    },

    /** Observe the harness's keyboard input, on the same read-only terms. */
    watchKeys(handler) {
      keyWatcher = handler;
    },

    /**
     * Claim a session the shim opened, so its events stop at the shim.
     * Sessions the harness opens are untouched and keep flowing to it.
     */
    claimSession(sessionId) {
      if (sessionId) shimSessions.add(sessionId);
    },

    releaseSession(sessionId) {
      shimSessions.delete(sessionId);
    },

    /** Handle one CDP event method arriving on a claimed session. */
    onShimEvent(method, handler) {
      shimEvents.set(method, handler);
    },

    /** Observe viewport emulation, on the same read-only terms. */
    watchViewport(handler) {
      viewportWatcher = handler;
    },

    /** Observe navigations to real pages, on the same read-only terms. */
    watchNavigation(handler) {
      navWatcher = handler;
    },

    /**
     * The shim's own request/response calls.
     *
     * The fourth argument is deliberately separate from sessionId so every
     * existing three-argument call stays source-compatible.
     */
    async call(method, params = {}, sessionId = undefined, options = {}) {
      assertOpen();
      const needsOpenWindow =
        method === "Target.createTarget" &&
        visibleOnDemand &&
        params.background === true &&
        params.focus === false &&
        !params.hidden;
      if (needsOpenWindow) {
        params = backgroundTargetParams(params);
      }
      if (method === "Target.activateTarget" && params.targetId) {
        activeTargetId = params.targetId;
      }
      const policy = callPolicy(method, options);

      const sendOnce = () =>
        new Promise((resolve, reject) => {
          if (policy.signal?.aborted) {
            reject(abortError());
            return;
          }
          const id = ++nextInternalId;
          const payload = JSON.stringify({
            id,
            method,
            params,
            ...(sessionId ? { sessionId } : {}),
          });
          const abortHandler = () => {
            const entry = internalPending.get(id);
            if (!entry) return;
            clearTimeout(entry.timer);
            internalPending.delete(id);
            reject(abortError());
          };
          const timer = setTimeout(() => {
            internalPending.delete(id);
            policy.signal?.removeEventListener("abort", abortHandler);
            reject(new CdpCallTimeoutError(method, policy.timeoutMs));
          }, policy.timeoutMs);
          internalPending.set(id, {
            resolve,
            reject,
            timer,
            signal: policy.signal,
            abortHandler,
          });
          policy.signal?.addEventListener("abort", abortHandler, {
            once: true,
          });
          try {
            socket.send(payload);
          } catch (error) {
            clearTimeout(timer);
            internalPending.delete(id);
            policy.signal?.removeEventListener("abort", abortHandler);
            reject(error);
          }
        });

      for (let attempt = 0; ; attempt += 1) {
        try {
          return await sendOnce();
        } catch (error) {
          // The shared-profile advice cannot help here: an isolated space's
          // tabs need a window of their own, which --open never creates.
          if (
            needsOpenWindow &&
            params.browserContextId &&
            /no browser is open/i.test(String(error?.message))
          ) {
            error.message =
              "Failed to open new tab - an isolated space needs a window of its own, and visible-on-demand does not open one. " +
              "ego-browser --open does not help. Drop EGO_LINUX_TASK_SPACE_STORAGE and use a new task space name, or run a separate headless browser: " +
              "EGO_LINUX_HEADLESS=1 with its own EGO_LINUX_PROFILE and XDG_STATE_HOME.";
          }
          if (error?.code !== "EGO_CDP_TIMEOUT" || attempt >= policy.retries) {
            throw error;
          }
          if (policy.retryDelayMs > 0) {
            await new Promise((resolve) =>
              setTimeout(resolve, policy.retryDelayMs),
            );
          }
        }
      }
    },

    /** Route protocol traffic into the harness once its callbacks are installed. */
    bind(egoRuntime) {
      runtime = egoRuntime;
    },

    close() {
      runtime = null;
      try {
        socket.close();
      } catch {
        // already gone
      }
    },
  };
}
