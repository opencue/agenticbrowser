import { join } from "node:path";

import { isBackgroundInstance } from "./instance.mjs";
import {
  APP_DIR,
  dataRoot,
  stateRoot,
  stockBrowserProfileDirs,
} from "./platform.mjs";

/** Persistent browser profile — the local stand-in for the ego lite app's profile. */
export const DATA_DIR = join(dataRoot(), APP_DIR);

/** Runtime state shared across heredoc invocations (each run is its own process). */
export const SHARED_STATE_DIR = join(stateRoot(), APP_DIR);
export const BACKGROUND_STATE_DIR = join(SHARED_STATE_DIR, "background");
export const STATE_DIR = isBackgroundInstance()
  ? BACKGROUND_STATE_DIR
  : SHARED_STATE_DIR;

/** The browser the person sees; the background one seeds its logins from it. */
export const SHARED_PROFILE_DIR = join(DATA_DIR, "profile");
export const SHARED_BROWSER_STATE_FILE = join(SHARED_STATE_DIR, "browser.json");

export const PROFILE_DIR = isBackgroundInstance()
  ? join(DATA_DIR, "background-profile")
  : process.env.EGO_LINUX_PROFILE || SHARED_PROFILE_DIR;
export const BROWSER_STATE_FILE = join(STATE_DIR, "browser.json");
export const SPACES_STATE_FILE = join(STATE_DIR, "spaces-server.json");
export const TASK_SPACE_FILE = join(STATE_DIR, "task-spaces.json");
export const COLLABORATION_REQUEST_FILE = join(
  STATE_DIR,
  "collaboration-requests.json",
);

/** Where a stock Chrome keeps the profile we can import logins from. */
export const CHROME_CONFIG_CANDIDATES = stockBrowserProfileDirs();
