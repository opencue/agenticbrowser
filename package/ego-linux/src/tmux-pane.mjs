import { execFile } from "node:child_process";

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
