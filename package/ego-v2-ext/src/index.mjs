/**
 * Port extensions for the v2 TaskSpace/Page runtime.
 *
 * `package/ego-browser-v2` tracks upstream with a small site-learning overlay.
 * The features this port carried in its v1 runtime — Playwright-style
 * locators, the fastObserve/fastAct loop, page.debug() and
 * task.requestUserAction() — are added here instead, onto the v2 objects at run
 * time.
 *
 * How they get there: v2 runs a script as `AsyncFunction(...helperNames, code)`,
 * so the TaskSpace factories are parameters of the script. PRELUDE wraps
 * them on the first line so reported line numbers do not move. It also installs
 * the v1 compatibility globals (page, taskSpaces, browser, cdp, site).
 * The first TaskSpace a wrapper sees has its prototype patched once: its
 * page-returning methods extend whatever Page they hand out, and the first Page
 * gets the page features on its prototype. Every later TaskSpace and Page —
 * popups included — shares those prototypes.
 */
import { createRequire } from "node:module";
import { join } from "node:path";

import { installPageLocators } from "./locator.mjs";
import { installFastLoop } from "./fast.mjs";
import { installPageDebug } from "./debug.mjs";
import { installUserAction } from "./user-action.mjs";
import { installAuthFlows } from "./auth.mjs";
import { installNetworkWaits } from "./network.mjs";
import { installRecording } from "./recording.mjs";
import { installCompat } from "./compat.mjs";
import { installDefaultTimeout } from "./timeout.mjs";
import { installSlowLoad } from "./slow-load.mjs";
import { installViewport } from "./viewport.mjs";
import { installCompareShots } from "./compare-shots.mjs";
import { installShots } from "./shots.mjs";

const GLOBAL_KEY = "__egoV2Ext";

const COMPAT_TASK_FACTORIES = [
  "taskSpace",
  "claimTaskSpace",
  "takeOverTaskSpace",
];

/** Helpers whose result is a TaskSpace. */
export const TASK_FACTORIES = [
  ...COMPAT_TASK_FACTORIES,
  "createTaskSpace",
  "useTaskSpace",
];

/** Optional v2 helpers that the v1 `site` and `fetch` facades forward to. */
const COMPAT_HELPERS = [
  "siteSkills",
  "siteSkillsForUrl",
  "runSiteTool",
  "runSiteBrowserTool",
  "learnContext",
  "serverFetch",
  "browserFetch",
];

/** One line, no newline: prepended to the script so line numbers are kept. */
export const PRELUDE =
  TASK_FACTORIES.map(
    (name) =>
      `if(typeof ${name}==="function")${name}=globalThis.${GLOBAL_KEY}.wrap(${name});`,
  ).join("") +
  `globalThis.${GLOBAL_KEY}.installCompat({${COMPAT_TASK_FACTORIES},listTaskSpaces,` +
  COMPAT_HELPERS.map(
    (n) => `${n}:typeof ${n}==="function"?${n}:void 0`,
  ).join() +
  "});";

/** TaskSpace methods that return a Page, or (pages) an array of Pages. */
const PAGE_RETURNING = ["page", "userPage", "newPage", "adopt", "pages"];

const patched = new WeakSet();
/** Page → name of the task space that handed it out, for the screenshot hook. */
const spaceNames = new WeakMap();

function isObject(value) {
  return value !== null && typeof value === "object";
}

function defineMethod(proto, name, fn) {
  // Never shadow something v2 already has: if upstream adds a method with the
  // same name, the upstream one wins.
  if (name in proto) return false;
  Object.defineProperty(proto, name, {
    value: fn,
    writable: true,
    configurable: true,
    enumerable: false,
  });
  return true;
}

export function extendPage(page) {
  if (!isObject(page)) return page;
  const proto = Object.getPrototypeOf(page);
  if (!proto || proto === Object.prototype || patched.has(proto)) return page;
  patched.add(proto);
  installPageLocators(proto, defineMethod);
  installFastLoop(proto, defineMethod);
  installPageDebug(proto, defineMethod);
  installNetworkWaits(proto, defineMethod);
  installRecording(proto, defineMethod);
  installViewport(proto, defineMethod);
  installShots(proto, defineMethod, reportScreenshot);
  installCompareShots(proto, defineMethod, reportScreenshot);
  // last: it wraps methods the installs above may have added (waitForRequest/Response)
  installDefaultTimeout(proto, defineMethod);
  installSlowLoad(proto);
  // after the timeout, so that telling the host never counts against it
  installScreenshotHook(proto);
  return page;
}

/** The host may want to hear of each screenshot (`onScreenshot`). */
async function reportScreenshot(page, path, options) {
  try {
    await globalThis[GLOBAL_KEY]?.onScreenshot?.(page, path, {
      options,
      space: spaceNames.get(page),
    });
  } catch {
    // The screenshot has succeeded whatever the host does with it.
  }
}

function installScreenshotHook(proto) {
  const screenshot = proto.screenshot;
  if (typeof screenshot !== "function") return;
  Object.defineProperty(proto, "screenshot", {
    value: async function (...args) {
      const path = await screenshot.apply(this, args);
      await reportScreenshot(this, path, args[0]);
      return path;
    },
    writable: true,
    configurable: true,
    enumerable: false,
  });
}

function extendResult(result, space) {
  for (const page of Array.isArray(result) ? result : [result]) {
    if (isObject(page) && space) spaceNames.set(page, space);
    extendPage(page);
  }
  return result;
}

export function extendTask(task) {
  if (!isObject(task)) return task;
  const proto = Object.getPrototypeOf(task);
  if (!proto || proto === Object.prototype || patched.has(proto)) return task;
  patched.add(proto);
  for (const name of PAGE_RETURNING) {
    const original = proto[name];
    if (typeof original !== "function") continue;
    Object.defineProperty(proto, name, {
      value: function (...args) {
        const result = original.apply(this, args);
        return result && typeof result.then === "function"
          ? result.then((value) => extendResult(value, this.name))
          : extendResult(result, this.name);
      },
      writable: true,
      configurable: true,
      enumerable: false,
    });
  }
  installFinishCleanup(proto);
  installUserAction(proto, defineMethod);
  installAuthFlows(proto, defineMethod);
  return task;
}

export function wrap(factory) {
  if (typeof factory !== "function") return factory;
  const wrapped = async (...args) => extendTask(await factory(...args));
  Object.defineProperty(wrapped, "name", { value: factory.name });
  return wrapped;
}

/**
 * finish({ keep: "all" }) reports the Pages it keeps, so clean up before it.
 * With labels, finish() itself closes every agent Page that is not named.
 */
function installFinishCleanup(proto) {
  const finish = proto.finish;
  if (typeof finish !== "function") return;
  Object.defineProperty(proto, "finish", {
    value: async function (...args) {
      if (args[0]?.keep === "all") {
        await globalThis[GLOBAL_KEY]?.beforeStatus?.();
      }
      return finish.apply(this, args);
    },
    writable: true,
    configurable: true,
    enumerable: false,
  });
}

/** Whether the script compiles the way v2 compiles it. */
function compiles(code) {
  const AsyncFunction = (async () => {}).constructor;
  try {
    new AsyncFunction(`"use strict";\n${code}`);
    return true;
  } catch {
    return false;
  }
}

/**
 * Make the wrappers reachable from PRELUDE and return the source to run.
 *
 * v2 prints its status line as soon as the script settles. `beforeStatus` runs
 * just ahead of that, from a `finally` around the script. A script that cannot
 * be wrapped is passed on as it is; the CLI cleans up after the status line.
 */
export function withExtensions(
  code,
  { target = globalThis, beforeStatus, onScreenshot } = {},
) {
  target[GLOBAL_KEY] = {
    wrap,
    extendTask,
    extendPage,
    installCompat,
    beforeStatus,
    onScreenshot,
  };
  // Agents write heredocs as CommonJS, where require is simply there.
  target.require ??= createRequire(join(process.cwd(), "script.js"));
  const plain = PRELUDE + code;
  if (!beforeStatus) return plain;
  const cleanup = `finally{await globalThis.${GLOBAL_KEY}.beforeStatus();}`;
  // Compile it alone too: a stray brace can make only the wrapped text valid.
  if (!compiles(code)) return plain;
  // In a scope of its own a script may reuse a helper's name (`const wait`).
  // A function declared twice is valid only in a function, not in a block.
  return (
    [
      `${PRELUDE}try{${code}\n}${cleanup}`,
      `${PRELUDE}try{await(async()=>{${code}\n})();}${cleanup}`,
    ].find(compiles) ?? plain
  );
}
