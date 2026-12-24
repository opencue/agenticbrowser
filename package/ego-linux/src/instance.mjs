import { existsSync } from "node:fs";
import { join } from "node:path";

import { APP_DIR, dataRoot } from "./platform.mjs";

/** First argument of our own calls that must reach the background browser. */
export const BACKGROUND_FLAG = "--background-instance";

const ISOLATED_STORAGE_RE =
  /^(1|true|yes|on|isolated|isolated-sync|isolated-login|context|browser-context|cookie-copy)$/i;

export function wantsIsolatedStorage(env = process.env) {
  return ISOLATED_STORAGE_RE.test(env.EGO_LINUX_TASK_SPACE_STORAGE || "");
}

/**
 * Whether this script run belongs in the windowless background browser.
 *
 * An isolated space is a browser context of its own, and its first tab needs a
 * window of its own. visible-on-demand forbids exactly that, so in the shared
 * browser such a run can only fail. An explicit mode, profile or endpoint is
 * the caller's own answer and is left alone, as is every command that is not a
 * script: --open and --spaces are about the browser the person sees.
 */
export function wantsBackgroundInstance(
  argv,
  { env = process.env, dataDir = join(dataRoot(), APP_DIR) } = {},
) {
  const args = argv[0] === "nodejs" ? argv.slice(1) : argv;
  const isScript = args.every(
    (arg, index) =>
      arg === "--headless" || arg === "-e" || args[index - 1] === "-e",
  );
  return (
    isScript &&
    wantsIsolatedStorage(env) &&
    env.EGO_LINUX_HEADLESS === undefined &&
    !env.EGO_LINUX_PROFILE &&
    !env.EGO_LINUX_CDP_URL &&
    existsSync(join(dataDir, "visible-on-demand"))
  );
}

let background = false;

export function useBackgroundInstance() {
  background = true;
}

export function isBackgroundInstance() {
  return background;
}
