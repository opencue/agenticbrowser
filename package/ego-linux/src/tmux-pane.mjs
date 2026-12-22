import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";

import { activateWindowById } from "./platform.mjs";

/**
 * The tmux pane an agent runs in, so the Spaces overview can say which terminal
 * opened a space. Only the pane id and socket are stored; the position and title
 * are looked up when the overview is drawn, because both change over time.
 */
export function currentPane(env = process.env) {
  // The panel's daemon inherits the pane of whichever session started it.
  if (env.EGO_LINUX_PANEL === "1") return null;
  const socket = (env.TMUX || "").split(",")[0];
  const id = env.TMUX_PANE || "";
  return /^%\d+$/.test(id) && socket.startsWith("/") ? { id, socket } : null;
}

const LOOKUP_TIMEOUT_MS = 400;
const CACHE_MS = 3_000;
const FORMAT =
  "#{pane_id} #{session_name}:#{window_index}.#{pane_index} #{pane_title}";

function listPanes(socket) {
  return new Promise((resolve) => {
    execFile(
      "tmux",
      ["-S", socket, "list-panes", "-a", "-F", FORMAT],
      { timeout: LOOKUP_TIMEOUT_MS },
      // No tmux, or its server is gone: the card simply has no terminal label.
      (error, stdout) => resolve(error ? "" : stdout),
    );
  });
}

/** Returns pane → "1:1.2 title", or null once the pane is closed. */
export function createPaneLabels({ list = listPanes, now = Date.now } = {}) {
  const cache = new Map();
  return async function paneLabel(pane) {
    if (!pane?.id || !pane.socket) return null;
    let entry = cache.get(pane.socket);
    if (!entry || now() - entry.at > CACHE_MS) {
      const panes = list(pane.socket).then(
        (text) =>
          new Map(
            text
              .split("\n")
              .filter(Boolean)
              .map((line) => {
                const cut = line.indexOf(" ");
                return [line.slice(0, cut), line.slice(cut + 1).trim()];
              }),
          ),
      );
      entry = { at: now(), panes };
      cache.set(pane.socket, entry);
    }
    return (await entry.panes).get(pane.id) || null;
  };
}

function runTmux(socket, args) {
  return new Promise((resolve) => {
    execFile(
      "tmux",
      ["-S", socket, ...args],
      { timeout: LOOKUP_TIMEOUT_MS },
      (error, stdout) => resolve(error ? null : stdout),
    );
  });
}

/** The X11/XWayland window of the terminal a tmux client runs in. */
async function terminalWindow(clientPid) {
  try {
    const env = await readFile(`/proc/${clientPid}/environ`, "utf8");
    const entry = env.split("\0").find((line) => line.startsWith("WINDOWID="));
    return entry ? entry.slice("WINDOWID=".length) : null;
  } catch {
    return null;
  }
}

const rows = (text) =>
  (text || "")
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split(" "));

/**
 * Selects a pane in tmux and raises the terminal window that shows it.
 * `message` says what the user has to do when that was not fully possible.
 */
export async function showPane(
  pane,
  {
    tmux = runTmux,
    windowOf = terminalWindow,
    activate = (windowId) => activateWindowById({ windowId }),
  } = {},
) {
  if (!pane?.id || !pane.socket) {
    return { done: false, message: "this space was not opened from tmux" };
  }
  const homes = rows(
    await tmux(pane.socket, [
      "list-panes",
      "-a",
      "-F",
      "#{pane_id} #{session_id} #{window_id}",
    ]),
  ).filter(([id]) => id === pane.id);
  if (homes.length === 0) {
    return { done: false, message: "that tmux pane is closed" };
  }

  // Grouped sessions share a pane; the client used last is the one on screen.
  const clients = rows(
    await tmux(pane.socket, [
      "list-clients",
      "-F",
      "#{client_activity} #{client_pid} #{session_id}",
    ]),
  )
    .filter(([, , session]) => homes.some((home) => home[1] === session))
    .sort((a, b) => Number(b[0]) - Number(a[0]));
  const client = clients[0];
  const [, session, window] = client
    ? homes.find((home) => home[1] === client[2])
    : homes[0];

  const selected =
    (await tmux(pane.socket, [
      "select-window",
      "-t",
      `${session}:${window}`,
    ])) !== null &&
    (await tmux(pane.socket, ["select-pane", "-t", pane.id])) !== null;
  if (!selected) {
    return { done: false, message: "tmux could not select that pane" };
  }
  if (!client) {
    return {
      done: true,
      message:
        "pane selected, but no terminal shows its tmux session; attach to it",
    };
  }
  const windowId = await windowOf(client[1]);
  if (windowId && (await activate(windowId))) return { done: true };
  return {
    done: true,
    message:
      "pane selected, but its terminal window could not be raised; switch to it yourself",
  };
}
