/**
 * page.setDefaultTimeout(ms) for the v2 runtime.
 *
 * v2 has no default-timeout setting: every Page method takes its own
 * `{ timeout }` and otherwise uses a built-in value (3 s for actions, 10-15 s
 * for waits and navigation). The v1 skill tells agents to call
 * `page.setDefaultTimeout(8000)` and `taskSpaces.run(name, fn, { timeout })`,
 * so both must work.
 *
 * The default lives for the whole script (one heredoc = one process), not per
 * Page: the v1 `page` global follows the current tab, so a per-Page value would
 * silently vanish after a tab switch. Each wrapped method gets
 * `{ timeout: default }` merged into its options argument, unless the call
 * already passes a timeout. With no default set, calls go through unchanged.
 */

/** Page method → index of its options argument (only methods whose v2 options accept `timeout`). */
export const TIMEOUT_OPTION_INDEX = {
  goto: 1,
  reload: 0,
  waitForURL: 1,
  waitForEvent: 1,
  waitForFunction: 2,
  waitForSelector: 1,
  waitForLoadState: 1,
  click: 1,
  dblclick: 1,
  hover: 1,
  focus: 1,
  dragAndDrop: 2,
  fill: 2,
  press: 2,
  selectOption: 2,
  // added by network.mjs
  waitForRequest: 1,
  waitForResponse: 1,
};

let defaultTimeout;

/** The script-wide default in ms, or undefined when none is set. */
export function getDefaultTimeout() {
  return defaultTimeout;
}

/** Set (or with undefined/null, clear) the script-wide default. Returns the previous value. */
export function setDefaultTimeout(ms) {
  if (
    ms !== undefined &&
    ms !== null &&
    !(typeof ms === "number" && Number.isFinite(ms) && ms > 0)
  ) {
    throw new TypeError(
      `page.setDefaultTimeout expects a positive number of milliseconds, got ${String(ms)}`,
    );
  }
  const previous = defaultTimeout;
  defaultTimeout = ms ?? undefined;
  return previous;
}

const isPlainObject = (v) =>
  v !== null &&
  typeof v === "object" &&
  !Array.isArray(v) &&
  Object.getPrototypeOf(v) === Object.prototype;

/** Copy of `args` with the default timeout merged into the options argument at `index`. */
export function withDefaultTimeout(name, args, index) {
  if (defaultTimeout === undefined) return args;
  // waitForFunction(fn, { timeout }) is a v2 usage error (options are the third
  // argument) that v2 reports itself; leave that call as written.
  if (
    name === "waitForFunction" &&
    args.length === 2 &&
    isPlainObject(args[1]) &&
    ("timeout" in args[1] || "polling" in args[1])
  )
    return args;
  // waitForLoadState({ timeout }) puts options where v2 expects the state; v2
  // reports that itself, so do not add a second options object behind it.
  if (name === "waitForLoadState" && isPlainObject(args[0])) return args;
  const options = args[index];
  if (options !== undefined && !isPlainObject(options)) return args;
  if (options && options.timeout !== undefined) return args;
  const next = args.slice();
  while (next.length < index) next.push(undefined);
  next[index] = { ...(options || {}), timeout: defaultTimeout };
  return next;
}

/** Install setDefaultTimeout and the timeout-forwarding wrappers on a Page prototype. */
export function installDefaultTimeout(proto, define) {
  define(proto, "setDefaultTimeout", function (ms) {
    setDefaultTimeout(ms);
  });
  for (const [name, index] of Object.entries(TIMEOUT_OPTION_INDEX)) {
    const original = proto[name];
    if (typeof original !== "function") continue;
    Object.defineProperty(proto, name, {
      value: function (...args) {
        return original.apply(this, withDefaultTimeout(name, args, index));
      },
      writable: true,
      configurable: true,
      enumerable: false,
    });
  }
}
