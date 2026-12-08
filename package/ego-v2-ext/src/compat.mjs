/**
 * v1 Compatibility Layer
 *
 * Provides the v1-style globals (page, taskSpaces, browser, cdp, site, fetch)
 * on top of the v2 runtime. Installed via PRELUDE so scripts written for v1
 * continue to work without modification.
 *
 * The PRELUDE must remain a single line; this module exports an `installCompat`
 * function that the PRELUDE calls with the v2 script parameters.
 */

const GLOBAL_KEY = "__egoV2Ext";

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

/**
 * Create a compat instance with encapsulated state.
 */
function createCompatInstance({ taskSpace, claimTaskSpace, takeOverTaskSpace, listTaskSpaces }) {
  let currentTask = null;
  let currentTaskSpaceName = null;

  /**
   * Get or create the current task. If no task exists and nameOrId is not provided,
   * creates a default task space named "default".
   */
  async function getOrCreateCurrentTask(nameOrId) {
    if (currentTask && (!nameOrId || nameOrId === currentTaskSpaceName)) {
      return currentTask;
    }
    const task = await taskSpace(nameOrId ?? "default");
    currentTask = task;
    currentTaskSpaceName = nameOrId ?? "default";
    // Add task.id alias of spaceId if missing
    if (task.spaceId !== undefined && task.id === undefined) {
      Object.defineProperty(task, "id", {
        value: task.spaceId,
        writable: true,
        configurable: true,
        enumerable: true,
      });
    }
    return task;
  }

  /**
   * Create the lazy page proxy. Before useOrCreate, it auto-creates a default
   * task space on first method call.
   */
  function createPageProxy() {
    // Known Page methods that should be proxied (v2 Page API)
    const pageMethods = new Set([
      "goto", "reload", "waitForURL", "waitForEvent", "waitForSelector",
      "waitForLoadState", "waitForFunction", "waitForTimeout",
      "click", "dblclick", "hover", "dragAndDrop", "fill", "selectOption",
      "focus", "press", "setInputFiles", "waitForFileChooser", "close",
      "acceptDialog", "dismissDialog",
      "evaluate", "fetch", "cdp", "events",
      "snapshot", "screenshot", "url", "title", "info",
      "setDefaultTimeout", "setInputFiles",
      "mouse", "keyboard",
    ]);

    const handler = {
      get(target, prop, receiver) {
        // Allow inspection of the proxy itself
        if (prop === "then" || prop === Symbol.toStringTag || prop === "inspect") {
          return undefined;
        }
        // If the base target has this property, return it (bound methods)
        if (prop in target) {
          const value = target[prop];
          if (typeof value === "function") {
            return value.bind(target);
          }
          return value;
        }
        // For known page methods or any function-like access, return a wrapper
        // that auto-creates the task and delegates to the real page
        if (pageMethods.has(prop) || typeof prop === "string") {
          return async (...args) => {
            const task = await getOrCreateCurrentTask();
            const page = task.page("p1");
            const method = page[prop];
            if (typeof method === "function") {
              return method.apply(page, args);
            }
            // Property access (non-function)
            return method;
          };
        }
        return undefined;
      },
      set(target, prop, value) {
        if (currentTask) {
          const page = currentTask.page("p1");
          page[prop] = value;
          return true;
        }
        target[prop] = value;
        return true;
      },
      has(target, prop) {
        if (prop in target) return true;
        if (pageMethods.has(prop)) return true;
        if (currentTask) {
          const page = currentTask.page("p1");
          return prop in page;
        }
        return false;
      },
    };

    // Base object with methods that should exist on page even before task creation
    const basePage = {
      // evaluate - delegate to actual page
      async evaluate(...args) {
        const task = await getOrCreateCurrentTask();
        const page = task.page("p1");
        return page.evaluate(...args); // forward only given args: v2 rejects an explicit undefined arg for string expressions
      },
      // info - best effort {url, title}
      async info() {
        if (currentTask) {
          const page = currentTask.page("p1");
          try {
            const [url, title] = await Promise.all([
              page.url?.(),
              page.title?.(),
            ]);
            return { url, title };
          } catch {
            return { url: undefined, title: undefined };
          }
        }
        return { url: undefined, title: undefined };
      },
    };

    return new Proxy(basePage, handler);
  }

  /**
   * Create the browser global object.
   */
  function createBrowserObject() {
    return {
      async openOrReuseTab(url) {
        const task = await getOrCreateCurrentTask();
        const page = task.page("p1");
        await page.goto(url);
        return page;
      },
      currentTab() {
        if (currentTask) {
          return currentTask.page("p1");
        }
        return null;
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
        return task;
      },

      async run(nameOrId, fn, options = {}) {
        const { keep = [], timeout } = options;
        const task = await getOrCreateCurrentTask(nameOrId);

        // Apply timeout to page if provided and page has setDefaultTimeout
        if (timeout !== undefined) {
          const page = task.page("p1");
          if (typeof page.setDefaultTimeout === "function") {
            page.setDefaultTimeout(timeout);
          }
        }

        try {
          const result = await fn(task);
          await task.finish({ keep: toV2Keep(keep) });
          return result;
        } catch (err) {
          // On error, rethrow without finishing
          throw err;
        }
      },

      async complete(nameOrId, options = {}) {
        const { keep = [] } = options;
        // If nameOrId is provided and differs from current, switch to it
        let task = currentTask;
        if (nameOrId && nameOrId !== currentTaskSpaceName) {
          task = await getOrCreateCurrentTask(nameOrId);
        }
        if (!task) {
          throw new Error("No active task space to complete");
        }
        await task.finish({ keep: toV2Keep(keep) });
      },

      async list() {
        return listTaskSpaces();
      },

      handOff() {
        if (!currentTask) {
          throw new Error("No active task space to hand off");
        }
        return currentTask.handOff();
      },

      async takeOver(nameOrId) {
        const task = await takeOverTaskSpace(nameOrId);
        currentTask = task;
        currentTaskSpaceName = nameOrId;
        if (task.spaceId !== undefined && task.id === undefined) {
          Object.defineProperty(task, "id", {
            value: task.spaceId,
            writable: true,
            configurable: true,
            enumerable: true,
          });
        }
        return task;
      },

      async claim(nameOrId) {
        const task = await claimTaskSpace(nameOrId);
        currentTask = task;
        currentTaskSpaceName = nameOrId;
        if (task.spaceId !== undefined && task.id === undefined) {
          Object.defineProperty(task, "id", {
            value: task.spaceId,
            writable: true,
            configurable: true,
            enumerable: true,
          });
        }
        return task;
      },

      isHardStopError,
    };
  }

  // Create the globals
  const taskSpaces = createTaskSpacesObject();
  const page = createPageProxy();
  const browser = createBrowserObject();
  const cdp = createCdpFunction();

  // site and fetch - minimal stubs for v1 compatibility
  const site = {
    async goto(url) {
      const task = await getOrCreateCurrentTask();
      const page = task.page("p1");
      return page.goto(url);
    },
  };

  // Return the globals and a reset function for testing
  return {
    globals: { taskSpaces, page, browser, cdp, site, fetch: globalThis.fetch },
    _internals: {
      getCurrentTask: () => currentTask,
      reset: () => {
        currentTask = null;
        currentTaskSpaceName = null;
      },
    },
  };
}

// v1 took keep as a boolean; v2's task.finish wants "all" or an array of Page labels.
function toV2Keep(keep) {
  if (keep === true) return "all";
  if (keep === false || keep === undefined || keep === null) return [];
  return keep;
}

/**
 * Install the v1 compatibility globals.
 * Called from PRELUDE with the v2 script parameters.
 */
export function installCompat(params) {
  const target = globalThis;
  const { globals, _internals } = createCompatInstance(params);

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

  // Expose internals for testing
  target[GLOBAL_KEY] = target[GLOBAL_KEY] ?? {};
  target[GLOBAL_KEY]._compat = _internals;

  return globals;
}

// Export createCompatInstance for testing
export { createCompatInstance };
