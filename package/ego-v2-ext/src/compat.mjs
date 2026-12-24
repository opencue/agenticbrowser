/**
 * v1 Compatibility Layer
 *
 * Provides the v1-style globals (page, taskSpaces, browser, cdp, site) on top
 * of the v2 runtime, and adds fetch.server / fetch.browser to Node's fetch.
 * Installed via PRELUDE so scripts written for v1 continue to work.
 *
 * Timeouts: page.setDefaultTimeout() and taskSpaces.run(..., { timeout }) set a
 * script-wide default that v2 Page methods receive as `{ timeout }` (see
 * timeout.mjs); v2 itself has no default-timeout setting.
 *
 * The PRELUDE must remain a single line; this module exports an `installCompat`
 * function that the PRELUDE calls with the v2 script parameters.
 */

import { createHash } from "node:crypto";
import { installPageLocators } from "./locator.mjs";
import { setDefaultTimeout } from "./timeout.mjs";

const GLOBAL_KEY = "__egoV2Ext";

/** Page members that are objects, not methods. */
const PAGE_NAMESPACES = new Set(["mouse", "keyboard", "screencast"]);

/** Page data properties: unknown until a Page exists. */
const PAGE_DATA = new Set(["label", "spaceId", "targetId", "openedBy"]);

/** Never forwarded: probing these must not create a task space. */
const PAGE_INERT = new Set(["then", "toJSON", "inspect", "constructor"]);

/**
 * Check if an error is a "hard stop" error (user took control, etc.)
 * Best-effort matching on error codes/messages.
 */
function isHardStopError(err) {
  if (!err) return false;
  const msg = String(err.message ?? err);
  const code = err.code ?? err?.cause?.code;
  return (
    msg.includes("user is controlling") ||
    msg.includes("EGO_TASK_SPACE") ||
    code === "EGO_TASK_SPACE_HARD_STOP" ||
    code === "EGO_USER_CONTROL"
  );
}

// v1 took keep as a boolean; v2's task.finish wants "all" or an array of Page labels.
function toV2Keep(keep) {
  if (keep === true) return "all";
  if (keep === false || keep === undefined || keep === null) return [];
  return keep;
}

function sameUrl(a, b) {
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return a === b;
  }
}

/**
 * Create a compat instance with encapsulated state.
 */
function createCompatInstance({
  codexThreadId,
  taskSpace,
  claimTaskSpace,
  takeOverTaskSpace,
  listTaskSpaces,
  prepareFailedTaskSpaceCleanup,
  presentTaskSpace,
  siteSkills,
  siteSkillsForUrl,
  runSiteTool,
  runSiteBrowserTool,
  learnContext,
}) {
  // Concurrent Codex sessions share a browser. Keep implicit tabs local to
  // the conversation without exposing its identifier in window titles.
  const defaultName = codexThreadId
    ? "codex-" +
      createHash("sha256").update(codexThreadId).digest("hex").slice(0, 16)
    : "default";
  let currentTask = null;
  let currentTaskSpaceName = null;
  // One Page object is kept: v2 holds mouse/keyboard state on the instance.
  let activePage = null;
  const pendingTasks = new Map();
  const failureCleanupOwners = new Map();
  const acquiredSpaceIds = new Set();
  const closingFailedSpaces = new Map();
  let pendingPage = null;

  function reset() {
    currentTask = null;
    currentTaskSpaceName = null;
    activePage = null;
  }

  /** Pick the Page the global `page` refers to, without creating a tab. */
  async function selectPage(task) {
    const userPage = task.userPage?.();
    if (typeof userPage?.goto === "function") return userPage;
    let pages;
    try {
      pages = await task.pages?.();
    } catch {
      // Inventory unavailable (e.g. user-owned space): fall back to p1.
    }
    if (!Array.isArray(pages)) return task.page("p1");
    return pages.find((p) => p.label === "p1") ?? pages[0] ?? null;
  }

  async function adopt(task, name) {
    // Add task.id alias of spaceId if missing
    if (task.spaceId !== undefined && task.id === undefined) {
      Object.defineProperty(task, "id", {
        value: task.spaceId,
        writable: true,
        configurable: true,
        enumerable: true,
      });
    }
    const page = await selectPage(task);
    currentTask = task;
    currentTaskSpaceName = name;
    activePage = page;
    return task;
  }

  /** Does `ref` (name or id; undefined means "current") point at the current task? */
  function refersToCurrent(ref) {
    return (
      currentTask !== null &&
      (ref === undefined ||
        ref === currentTaskSpaceName ||
        ref === currentTask.name ||
        ref === currentTask.spaceId)
    );
  }

  /**
   * Get or create the current task. If no task exists and nameOrId is not provided,
   * creates the caller's implicit task space.
   */
  async function getOrCreateCurrentTask(nameOrId) {
    // A caller arriving after failure cleanup has started must not receive the
    // cached handle for a space whose tabs could already be closing.
    let closing;
    while ((closing = pendingFailedCleanup(nameOrId))) {
      await closing;
    }
    if (refersToCurrent(nameOrId)) return currentTask;
    const name = nameOrId ?? defaultName;
    let pending = pendingTasks.get(name);
    if (!pending) {
      pending = Promise.resolve(taskSpace(name))
        .then((task) => adopt(task, name))
        .finally(() => pendingTasks.delete(name));
      pendingTasks.set(name, pending);
    }
    return pending;
  }

  function pendingFailedCleanup(nameOrId) {
    return closingFailedSpaces.get(nameOrId ?? currentTask?.id ?? defaultName);
  }

  async function ensurePage() {
    const task = await getOrCreateCurrentTask();
    if (activePage) return activePage;
    pendingPage ??= Promise.resolve(task.newPage())
      .then((page) => (activePage = page))
      .finally(() => (pendingPage = null));
    return pendingPage;
  }

  async function closePage(page) {
    await page.close();
    if (activePage && activePage.label === page.label) {
      activePage = await selectPage(currentTask);
    }
  }

  /** Forget a finished task so that the next call starts a fresh one. */
  function release(task) {
    if (
      currentTask === task ||
      (task.spaceId !== undefined && currentTask?.spaceId === task.spaceId)
    ) {
      reset();
    }
  }

  async function findSpace(nameOrId) {
    const spaces = await listTaskSpaces();
    const match = spaces.find((s) => s.id === nameOrId || s.name === nameOrId);
    if (!match) throw new Error(`task space not found: ${nameOrId}`);
    return match;
  }

  /**
   * Create the global page. With a Page selected, every property is read from
   * it. Before that, calls are deferred and create the default space on use.
   */
  function createPageProxy() {
    const locatorFactories = {};
    installPageLocators(locatorFactories, (target, name, fn) => {
      target[name] = fn;
    });

    const lazyNamespace = (namespace) =>
      new Proxy(
        {},
        {
          get(_target, method) {
            if (typeof method !== "string" || PAGE_INERT.has(method)) {
              return undefined;
            }
            return async (...args) => {
              const page = await ensurePage();
              return page[namespace][method](...args);
            };
          },
        },
      );

    const proxy = new Proxy(
      {},
      {
        get(_target, prop) {
          if (typeof prop !== "string" || PAGE_INERT.has(prop)) {
            return undefined;
          }
          // synchronous and page-independent: must not open a task space
          if (prop === "setDefaultTimeout")
            return (ms) => void setDefaultTimeout(ms);
          if (activePage) {
            const page = activePage;
            if (prop === "close") return () => closePage(page);
            const value = page[prop];
            return typeof value === "function" ? value.bind(page) : value;
          }
          if (PAGE_DATA.has(prop)) return undefined;
          if (PAGE_NAMESPACES.has(prop)) return lazyNamespace(prop);
          if (Object.hasOwn(locatorFactories, prop)) {
            return locatorFactories[prop].bind(proxy);
          }
          // forward only given args: v2 rejects an explicit undefined arg for string expressions
          return async (...args) => {
            const page = await ensurePage();
            return page[prop](...args);
          };
        },
        set(target, prop, value) {
          (activePage ?? target)[prop] = value;
          return true;
        },
        has(_target, prop) {
          return activePage ? prop in activePage : false;
        },
      },
    );
    return proxy;
  }

  /**
   * Create the browser global object.
   */
  function createBrowserObject() {
    async function findPage(ref) {
      const task = await getOrCreateCurrentTask();
      const key = typeof ref === "object" ? (ref.label ?? ref.targetId) : ref;
      const found = (await task.pages()).find(
        (p) => p.label === key || p.targetId === key,
      );
      if (!found) throw new Error(`tab not found: ${key}`);
      return found;
    }

    return {
      async openOrReuseTab(url) {
        const task = await getOrCreateCurrentTask();
        for (const page of (await task.pages?.()) ?? []) {
          if (sameUrl(await page.url(), url)) {
            activePage = page;
            return page;
          }
        }
        let page = await ensurePage();
        if ((await page.url()) !== "about:blank") {
          page = await task.newPage();
        }
        await page.goto(url);
        activePage = page;
        return page;
      },
      async newPage(url) {
        const task = await getOrCreateCurrentTask();
        activePage = await task.newPage();
        if (url !== undefined) await activePage.goto(url);
        return activePage;
      },
      currentTab() {
        return activePage;
      },
      async switchTab(ref) {
        activePage = await findPage(ref);
        return activePage;
      },
      async closeTab(ref) {
        await closePage(
          ref === undefined ? await ensurePage() : await findPage(ref),
        );
      },
      async listTabs() {
        const task = await getOrCreateCurrentTask();
        return task.tabs?.() ?? [];
      },
    };
  }

  /**
   * Create the cdp global function.
   */
  function createCdpFunction() {
    return async function cdp(method, params) {
      const task = await getOrCreateCurrentTask();
      return task.cdp(method, params);
    };
  }

  /**
   * Create the taskSpaces global object.
   */
  function createTaskSpacesObject() {
    return {
      async useOrCreate(nameOrId) {
        const task = await getOrCreateCurrentTask(nameOrId);
        const id = task.spaceId ?? task.id;
        acquiredSpaceIds.add(id);
        failureCleanupOwners.delete(id);
        return task;
      },

      async run(nameOrId, fn, options = {}) {
        if (typeof fn !== "function") {
          throw new Error("taskSpaces.run requires a callback function");
        }
        let closing;
        while ((closing = pendingFailedCleanup(nameOrId))) await closing;
        // v1: { timeout } narrows the page helpers' timeout for the callback only.
        const scoped =
          options.timeout !== undefined && options.timeout !== null;
        const previous = scoped
          ? setDefaultTimeout(options.timeout)
          : undefined;
        const run = Symbol();
        let task, result, id, cleanupFailedTaskSpace;
        const stillExclusive = () => failureCleanupOwners.get(id) === run;
        let restoreTimeout = () => {
          if (scoped) setDefaultTimeout(previous);
          restoreTimeout = () => {};
        };
        try {
          if (
            !refersToCurrent(nameOrId) &&
            !pendingTasks.has(nameOrId ?? defaultName)
          ) {
            cleanupFailedTaskSpace = prepareFailedTaskSpaceCleanup?.();
          }
          task = await getOrCreateCurrentTask(nameOrId);
          id = task.spaceId ?? task.id;
          // An explicit reuse makes the original run ineligible for cleanup.
          if (cleanupFailedTaskSpace && !acquiredSpaceIds.has(id)) {
            failureCleanupOwners.set(id, run);
          } else {
            failureCleanupOwners.delete(id);
          }
          acquiredSpaceIds.add(id);
          result = await fn(task);
        } catch (error) {
          restoreTimeout();
          if (
            !isHardStopError(error) &&
            task?.ownership === "agent" &&
            stillExclusive()
          ) {
            try {
              if (options.complete !== false) {
                const keep = toV2Keep(options.keep);
                if (Array.isArray(keep) && keep.length === 0) {
                  const cleanup = Promise.resolve()
                    .then(async () => {
                      // Partial closure also requires fresh page discovery.
                      if (await cleanupFailedTaskSpace(id, stillExclusive)) {
                        release(task);
                      }
                    })
                    .catch(() => release(task));
                  const keys = new Set([
                    id,
                    task.name,
                    nameOrId ?? defaultName,
                  ]);
                  for (const key of keys) closingFailedSpaces.set(key, cleanup);
                  try {
                    await cleanup;
                  } finally {
                    for (const key of keys) closingFailedSpaces.delete(key);
                  }
                }
              }
            } catch {
              // Never mask the browser failure with a cleanup error.
            }
          }
          throw error;
        } finally {
          if (stillExclusive()) failureCleanupOwners.delete(id);
          restoreTimeout();
        }

        let completion;
        if (options.complete === false) {
          completion = { done: false, skipped: "disabled" };
        } else if (task.ownership !== "agent") {
          completion = { done: false, skipped: "user-owned" };
        } else {
          const receipt = await task.finish({ keep: toV2Keep(options.keep) });
          release(task);
          completion = { done: true, ...receipt };
        }
        return { task, result, completion };
      },

      async complete(nameOrId, options = {}) {
        if (nameOrId === undefined && !currentTask) {
          throw new Error("No active task space to complete");
        }
        if (options.keep === undefined || options.keep === null) {
          throw new Error("taskSpaces.complete requires { keep: boolean }");
        }
        const keep = toV2Keep(options.keep);

        let task = refersToCurrent(nameOrId) ? currentTask : null;
        const space = task ?? (await findSpace(nameOrId));
        if (space.ownership === "user") {
          // v1: the user already has the page; closing needs a claim first.
          if (keep.length > 0) return { done: false, skipped: "user-owned" };
          task = await claimTaskSpace(space.spaceId ?? space.id);
        }
        task ??= await taskSpace(space.id);
        const receipt = await task.finish({ keep });
        release(task);
        return { done: true, ...receipt };
      },

      async list() {
        return listTaskSpaces();
      },

      async handOff(nameOrId) {
        let task = refersToCurrent(nameOrId) ? currentTask : null;
        if (!task) {
          if (nameOrId === undefined) {
            throw new Error("No active task space to hand off");
          }
          const space = await findSpace(nameOrId);
          if (space.ownership === "user") {
            return { done: false, skipped: "user-owned" };
          }
          task = await taskSpace(space.id);
        }
        await task.handOff();
        return { done: true };
      },

      /**
       * Select the space's tab for this run. Agents never raise a tab or window
       * over the user's work, so nothing moves on screen; `visible: false` says
       * that the user has no window to see it in.
       */
      async bringToFront(nameOrId) {
        if (nameOrId === undefined && !currentTask) {
          throw new Error("No active task space to bring to front");
        }
        const space = refersToCurrent(nameOrId)
          ? currentTask
          : await findSpace(nameOrId);
        const shown = await presentTaskSpace(space.spaceId ?? space.id, {
          keepPause: true,
        });
        if (shown?.error) throw new Error(shown.error);
        return shown;
      },

      async takeOver(nameOrId) {
        const ref = nameOrId ?? currentTask?.spaceId;
        if (ref === undefined) {
          throw new Error("No active task space to take over");
        }
        const name = nameOrId ?? currentTaskSpaceName;
        return adopt(await takeOverTaskSpace(ref), name);
      },

      async claim(nameOrId) {
        return adopt(await claimTaskSpace(nameOrId), nameOrId);
      },

      isHardStopError,
    };
  }

  // Create the globals
  const taskSpaces = createTaskSpacesObject();
  const page = createPageProxy();
  const browser = createBrowserObject();
  const cdp = createCdpFunction();

  const site = {
    async goto(url) {
      return (await ensurePage()).goto(url);
    },
    skills: siteSkills,
    skillsForUrl: siteSkillsForUrl,
    runTool: runSiteTool,
    runBrowserTool: runSiteBrowserTool,
    learnContext,
  };

  // Return the globals and a reset function for testing
  return {
    globals: { taskSpaces, page, browser, cdp, site },
    _internals: {
      getCurrentTask: () => currentTask,
      reset,
    },
  };
}

/**
 * Install the v1 compatibility globals.
 * Called from PRELUDE with the v2 script parameters.
 */
export function installCompat(params) {
  const target = globalThis;
  const { globals, _internals } = createCompatInstance({
    ...params,
    codexThreadId: process.env.CODEX_THREAD_ID,
    prepareFailedTaskSpaceCleanup:
      target.ego?.prepareFailedTaskSpaceCleanup?.bind(target.ego),
    presentTaskSpace: target.ego?.presentTaskSpace?.bind(target.ego),
  });

  // Only define globals if not already present (never shadow v2 names)
  for (const [name, value] of Object.entries(globals)) {
    if (!(name in target)) {
      Object.defineProperty(target, name, {
        value,
        writable: true,
        configurable: true,
        enumerable: true,
      });
    }
  }

  // v1 fetch.server / fetch.browser, added as members of Node's fetch.
  for (const [name, value] of [
    ["server", params.serverFetch],
    ["browser", params.browserFetch],
  ]) {
    if (
      value &&
      typeof target.fetch === "function" &&
      !(name in target.fetch)
    ) {
      Object.defineProperty(target.fetch, name, {
        value,
        writable: true,
        configurable: true,
      });
    }
  }

  // Expose internals for testing
  target[GLOBAL_KEY] = target[GLOBAL_KEY] ?? {};
  target[GLOBAL_KEY]._compat = _internals;

  return globals;
}

// Export createCompatInstance for testing
export { createCompatInstance };
