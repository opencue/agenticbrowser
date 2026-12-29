import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, extname, join, resolve } from "node:path";

import { detachedSpawnOptions } from "./platform.mjs";

/**
 * Hands each finished page.screenshot() to a picture gallery, so the person can
 * look at what an agent saw without asking for it. The gallery is a separate
 * program: it is started detached and never waited for, and nothing that goes
 * wrong here may fail the screenshot.
 */

const DEFAULT_SINK = "fcc-gallery";
const INFO_TIMEOUT_MS = 500;
const LEFTOVER_MS = 60 * 60 * 1000;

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
    // A short hash of the query still tells ?id=1 and ?id=2 apart.
    const variant = url.search
      ? createHash("sha256").update(url.search).digest("hex").slice(0, 12)
      : "";
    return { address: url.origin + url.pathname, host: url.host, variant };
  } catch {
    return null;
  }
}

export function sinkArguments({ path, info, space, options, env, consume }) {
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
    ...(page?.variant ? [`--variant=${page.variant}`] : []),
    ...(consume ? ["--consume"] : []),
    resolve(path),
  ];
}

/**
 * A private copy of the picture: the agent may delete or overwrite its file
 * before the detached gallery reads it. A copy and not a hard link, because the
 * next screenshot to the same path rewrites that file in place. The gallery
 * deletes the copy; what it never picked up goes after an hour. Null when no
 * safe folder or copy can be had.
 */
function handOver(path, env) {
  try {
    // The same rule as fcc-gallery's, which deletes only in this folder.
    const dir = join(
      env.TMPDIR || tmpdir(),
      `fcc-shots-${process.getuid?.() ?? "user"}`,
    );
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const folder = lstatSync(dir);
    // In a shared /tmp another user could have made it first.
    if (!folder.isDirectory()) return null;
    if (process.getuid && folder.uid !== process.getuid()) return null;
    if (folder.mode & 0o077) chmodSync(dir, 0o700);
    for (const name of readdirSync(dir)) {
      try {
        const file = join(dir, name);
        // ctime: when the copy was made, whatever times it took over.
        if (Date.now() - lstatSync(file).ctimeMs > LEFTOVER_MS)
          unlinkSync(file);
      } catch {
        // Already gone.
      }
    }
    const copy = join(dir, randomUUID() + extname(path));
    copyFileSync(path, copy, constants.COPYFILE_FICLONE);
    return copy;
  } catch {
    return null;
  }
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
      // Before the first await, while the file is certainly this screenshot.
      const copy = handOver(path, env);
      // Read now, while the page still shows what was captured: after the next
      // goto() the picture would get the next page's title.
      const info = (await pageInfo(page, infoTimeoutMs)) ?? {};
      const child = run(
        command,
        sinkArguments({
          path: copy ?? path,
          consume: Boolean(copy),
          info,
          space,
          options,
          env,
        }),
        detachedSpawnOptions({ env }),
      );
      child.on("error", () => {});
      child.unref();
    } catch {
      // The screenshot itself has succeeded.
    }
  };
}
