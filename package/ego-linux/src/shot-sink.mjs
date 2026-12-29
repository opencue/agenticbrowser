import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";

import { detachedSpawnOptions } from "./platform.mjs";

/**
 * Hands each finished page.screenshot() to a picture gallery, so the person can
 * look at what an agent saw without asking for it. The gallery is a separate
 * program: it is started detached and never waited for, and nothing that goes
 * wrong here may fail the screenshot.
 */

const DEFAULT_SINK = "fcc-gallery";
const INFO_TIMEOUT_MS = 500;

function onPath(name, env) {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const file = join(dir, name);
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile()) return file;
    } catch {
      // Not here.
    }
  }
  return null;
}

/** The command to run, or null when screenshots stay where they are. */
export function sinkCommand(env = process.env) {
  if (env.EGO_SHOT_SINK === "off") return null;
  if (env.EGO_SHOT_SINK) return env.EGO_SHOT_SINK;
  // Tests and CI take screenshots nobody asked to see.
  if (env.NODE_TEST_CONTEXT || env.CI) return null;
  return onPath(DEFAULT_SINK, env);
}

function clean(text) {
  return String(text ?? "")
    .replace(/[\p{C}\s]+/gu, " ")
    .trim()
    .slice(0, 100);
}

/** Without query, fragment and login: those often carry tokens. */
function webAddress(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return { address: url.origin + url.pathname, host: url.host };
  } catch {
    return null;
  }
}

export function sinkArguments({ path, info, space, options, env }) {
  const page = webAddress(info.url);
  let title = clean(info.title) || page?.host || "screenshot";
  // Phone and desktop shots of one page, or two cut-outs, must not replace each other.
  const clip = options?.clip;
  if (clip) {
    const [x, y, width, height] = [clip.x, clip.y, clip.width, clip.height].map(
      Math.round,
    );
    title += ` · (${x},${y} ${width}×${height})`;
  } else {
    if (info.w) title += ` · ${info.w}px`;
    if (options?.fullPage) title += " (full)";
  }
  const session =
    env.FCC_SESSION_ID || env.CLAUDE_CODE_SESSION_ID || env.CODEX_THREAD_ID;
  // `--name=value`, so that a title starting with "-" stays a title.
  return [
    "add",
    "--source=browser",
    ...(session ? [`--session=${session}`] : []),
    ...(env.TMUX_PANE ? [`--pane=${env.TMUX_PANE}`] : []),
    `--group=${clean(space) || "ego-browser"}`,
    `--title=${title}`,
    ...(page ? [`--url=${page.address}`] : []),
    resolve(path),
  ];
}

/** The page's own words about itself; a busy or closed page just has none. */
async function pageInfo(page, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      page.info(),
      new Promise((done) => {
        timer = setTimeout(done, timeoutMs, {});
      }),
    ]);
  } catch {
    return {};
  } finally {
    clearTimeout(timer);
  }
}

/** The hook for the runtime's page.screenshot, or undefined when switched off. */
export function createShotSink({
  env = process.env,
  run = spawn,
  infoTimeoutMs = INFO_TIMEOUT_MS,
} = {}) {
  const command = sinkCommand(env);
  if (!command) return undefined;
  return async (page, path, { options, space } = {}) => {
    try {
      // Read now, while the page still shows what was captured: after the next
      // goto() the picture would get the next page's title.
      const info = (await pageInfo(page, infoTimeoutMs)) ?? {};
      const child = run(
        command,
        sinkArguments({ path, info, space, options, env }),
        detachedSpawnOptions({ env }),
      );
      child.on("error", () => {});
      child.unref();
    } catch {
      // The screenshot itself has succeeded.
    }
  };
}
