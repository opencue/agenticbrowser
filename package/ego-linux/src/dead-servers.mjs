import { readFile } from "node:fs/promises";
import { connect } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

import { processIsAlive } from "./platform.mjs";

/**
 * Notice when the local server behind an open page has stopped.
 *
 * An agent starts a dev server, opens it, and the server ends with the command
 * or the session. Its tab stays, showing "502 Bad Gateway", until the idle
 * sweep — which only runs when some other session selects a space.
 *
 * Only this machine's servers are judged, and only on proof: a refused
 * connection, or a name portless no longer routes. Anything unclear is "up".
 */

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

function refuses(host, port) {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (refused) => {
      socket.destroy();
      resolve(refused);
    };
    socket.setTimeout(500, () => done(false));
    socket.once("connect", () => done(false));
    socket.once("error", (error) =>
      // A machine without IPv6 has no ::1 for a server to be listening on.
      done(["ECONNREFUSED", "EADDRNOTAVAIL"].includes(error.code)),
    );
  });
}

async function portIsClosed(port) {
  const refused = await Promise.all([
    refuses("127.0.0.1", port),
    refuses("::1", port),
  ]);
  return refused.every(Boolean);
}

/** What the running portless proxy routes, or null when there is no such proxy. */
async function portlessProxy() {
  const dir = process.env.PORTLESS_STATE_DIR || join(homedir(), ".portless");
  try {
    const [port, pid, routes] = await Promise.all(
      ["proxy.port", "proxy.pid", "routes.json"].map((name) =>
        readFile(join(dir, name), "utf8"),
      ),
    );
    if (!processIsAlive(Number(pid))) return null;
    const parsed = JSON.parse(routes);
    return Array.isArray(parsed)
      ? { port: Number(port), routes: parsed }
      : null;
  } catch {
    return null;
  }
}

/** Whether `url` is a page of a server on this machine that is certainly gone. */
export async function localServerIsDown(url) {
  let page;
  try {
    page = new URL(url);
  } catch {
    return false;
  }
  if (!/^https?:$/.test(page.protocol)) return false;
  const host = page.hostname;
  const port = Number(page.port) || (page.protocol === "https:" ? 443 : 80);
  if (LOOPBACK.has(host)) return portIsClosed(port);
  if (!host.endsWith(".localhost")) return false;

  const proxy = await portlessProxy();
  if (proxy?.port !== port) return portIsClosed(port);
  // The longest name wins: a worktree's branch.shop.localhost has its own
  // server, whatever shop.localhost is doing.
  const [route] = proxy.routes
    .filter(
      ({ hostname }) => host === hostname || host.endsWith(`.${hostname}`),
    )
    .sort((a, b) => b.hostname.length - a.hostname.length);
  return route ? portIsClosed(route.port) : true;
}

const GRACE_SECONDS = Number(process.env.EGO_LINUX_DEAD_SERVER_SEC ?? 60);

/**
 * A check to call with the browser's targets on every poll. A tab is handed to
 * `closeTabs` once its server has been down on every poll for `graceMs`, so a
 * dev server that merely restarts keeps its page.
 */
export function watchDeadServers(
  closeTabs,
  {
    graceMs = GRACE_SECONDS > 0 ? GRACE_SECONDS * 1000 : 0,
    isDown = localServerIsDown,
    now = Date.now,
  } = {},
) {
  let downSince = new Map();
  let busy = false;
  return async (targets) => {
    if (!graceMs || busy) return;
    busy = true;
    try {
      const pages = targets.filter(
        ({ type, url }) => type === "page" && /^https?:/.test(url),
      );
      // One probe per server, however many tabs it has.
      const probes = new Map();
      const down = new Map();
      const due = new Map();
      for (const { targetId, url } of pages) {
        const { origin } = new URL(url);
        if (!probes.has(origin)) probes.set(origin, isDown(url));
        if (!(await probes.get(origin))) continue;
        const before = downSince.get(targetId);
        const since = before?.origin === origin ? before.since : now();
        // Restart the clock for a due tab: one that may not be closed (the
        // user's own) is then asked about once per window, not on every poll.
        if (now() - since >= graceMs) due.set(targetId, url);
        else down.set(targetId, { origin, since });
      }
      downSince = down;
      if (due.size > 0) await closeTabs(due, graceMs);
    } finally {
      busy = false;
    }
  };
}
