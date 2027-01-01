/**
 * Lifetime of the background browser (see instance.mjs).
 *
 * Nobody can see it, so nobody would notice one left running. Every script run
 * registers itself, and a small watcher process stops the browser once no run
 * needs it any more. Both sides decide under one lock, so a run never connects
 * to a browser that is just being stopped.
 */
import { spawn } from "node:child_process";
import {
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";

import { BACKGROUND_FLAG } from "./instance.mjs";
import { acquireDirectoryLock } from "./launch-lock.mjs";
import { STATE_DIR, TASK_SPACE_FILE } from "./paths.mjs";
import {
  detachedSpawnOptions,
  processArgv,
  processIsAlive,
} from "./platform.mjs";
import { ensurePrivateStateDir } from "./private-state.mjs";

export const WATCH_COMMAND = "--watch";
const USE_LOCK = join(STATE_DIR, "use.lock");
const RUNS_DIR = join(STATE_DIR, "runs");
const WATCHER_FILE = join(STATE_DIR, "watcher.pid");
// Its time tells the watcher about runs too short for any of its looks.
const LAST_USED_FILE = join(STATE_DIR, "last-used");

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function locked(operation) {
  await ensurePrivateStateDir();
  const release = await acquireDirectoryLock(USE_LOCK, { timeoutMs: 60000 });
  try {
    return await operation();
  } finally {
    await release();
  }
}

async function watcherIsAlive() {
  const pid = Number(await readFile(WATCHER_FILE, "utf8").catch(() => 0));
  if (!Number.isInteger(pid) || pid <= 1 || !processIsAlive(pid)) return false;
  // The number may belong to an unrelated process after a restart.
  return Boolean((await processArgv(pid))?.includes(WATCH_COMMAND));
}

/** Mark the browser as used by this process; returns how to undo that. */
export async function registerRun(cli) {
  const mark = join(RUNS_DIR, String(process.pid));
  await locked(async () => {
    await mkdir(RUNS_DIR, { recursive: true, mode: 0o700 });
    await writeFile(mark, "");
    await writeFile(LAST_USED_FILE, "");
    if (await watcherIsAlive()) return;
    const child = spawn(
      process.execPath,
      [cli, BACKGROUND_FLAG, WATCH_COMMAND],
      // Never hold the directory an agent happened to start in.
      detachedSpawnOptions({ cwd: STATE_DIR }),
    );
    child.unref();
    await writeFile(WATCHER_FILE, String(child.pid));
  });
  return async () => {
    await writeFile(LAST_USED_FILE, "");
    await rm(mark, { force: true });
  };
}

/** Runs still going; marks of processes that died are cleared on the way. */
async function liveRuns() {
  let live = 0;
  for (const name of await readdir(RUNS_DIR).catch(() => [])) {
    if (processIsAlive(Number(name))) live += 1;
    else await rm(join(RUNS_DIR, name), { force: true });
  }
  return live;
}

async function readSpaces() {
  try {
    const { spaces } = JSON.parse(await readFile(TASK_SPACE_FILE, "utf8"));
    return spaces.filter(Boolean);
  } catch {
    return [];
  }
}

/** Spaces an agent may still return to, and those with a lifetime of their own. */
async function openSpaces() {
  return (await readSpaces()).filter(
    (space) => space.ownership !== "user" || space.closeAfterMinutes,
  );
}

/** How long a finished space stays, for an agent that claims it once more. */
export const FINISHED_KEEP_MS = 60_000;

/**
 * finish() leaves an isolated space's last tab to the user, whom this browser
 * never shows it to. With agents working all day the browser itself is not
 * stopped either, so without this every finished space kept its page running.
 */
export function finishedSpaces(spaces, now = Date.now()) {
  return spaces.filter(
    (space) =>
      space.ownership === "user" &&
      // Its own lifetime goes through the sweep that looks at the page first.
      !space.closeAfterMinutes &&
      now - (space.touchedAt ?? space.createdAt ?? 0) >= FINISHED_KEEP_MS &&
      // The run that finished it may still claim it back.
      !(space.runPids || []).some((pid) => processIsAlive(pid)),
  );
}

/**
 * How long the browser may sit unused. With spaces open an agent may be
 * thinking between two rounds, so it gets the same window as a shared space;
 * 0 there means "never sweep". Without spaces there is nothing to return to.
 */
export function unusedLimitMs(spaces, env = process.env) {
  if (spaces === 0) return 60_000;
  const minutes = Number(env.EGO_LINUX_SPACE_IDLE_MIN ?? 30);
  return Number.isFinite(minutes) && minutes > 0 ? minutes * 60_000 : Infinity;
}

/** The watcher process: returns once the browser is stopped or gone. */
export async function watchBackgroundBrowser({
  isRunning,
  closeFinished = async () => {},
  closeSpaces,
  stop,
  pollMs = 10_000,
  limitMs = unusedLimitMs,
}) {
  let lastUsed = Date.now();
  for (;;) {
    await wait(pollMs);
    const done = await locked(async () => {
      if ((await liveRuns()) > 0) {
        lastUsed = Date.now();
        return false;
      }
      if (await isRunning()) {
        const { mtimeMs = 0 } = await stat(LAST_USED_FILE).catch(() => ({}));
        lastUsed = Math.max(lastUsed, mtimeMs);
        const spaces = await openSpaces();
        const limit = limitMs(spaces.length);
        const all = Date.now() - lastUsed >= limit;
        const due =
          Number.isFinite(limit) &&
          spaces.some(
            (space) =>
              space.closeAfterMinutes &&
              Date.now() - space.touchedAt >= space.closeAfterMinutes * 60_000,
          );
        if (!all && !due) return false;
        // A sweep that fails is a browser that does not answer: that one is stopped.
        const empty = await closeSpaces({ all }).catch(() => undefined);
        if (!all || empty === false) return false;
        await stop();
      }
      // Still under the lock: the next run must see that nobody watches.
      await rm(WATCHER_FILE, { force: true });
      return true;
    });
    if (done) return;
    // Not under the lock: a run that starts meanwhile need not wait for this.
    if (finishedSpaces(await readSpaces()).length > 0 && (await isRunning())) {
      await closeFinished().catch(() => {});
    }
  }
}
