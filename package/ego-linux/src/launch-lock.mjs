import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, resolve } from "node:path";

import { IS_MAC, IS_WINDOWS } from "./platform.mjs";

const wait = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms));

/**
 * A deterministic kernel-owned endpoint for this user and logical lock path.
 *
 * Linux abstract sockets and Windows named pipes disappear with their owning
 * process. Binding one is atomic, so there is neither an ownerless publication
 * window nor a stale filesystem entry another contender has to delete.
 */
function lockEndpoint(lockDir) {
  const user =
    (typeof process.getuid === "function" && String(process.getuid())) ||
    process.env.USERNAME ||
    process.env.USER ||
    "unknown";
  const key = createHash("sha256")
    .update(`${user}\0${resolve(lockDir)}`)
    .digest("hex")
    .slice(0, 40);
  return IS_WINDOWS ? `\\\\.\\pipe\\ego-lite-${key}` : `\0ego-lite-${key}`;
}

function tryAcquire(endpoint) {
  return new Promise((resolveAttempt, reject) => {
    const server = createServer((socket) => socket.destroy());
    const onError = (error) => {
      if (error?.code === "EADDRINUSE") {
        resolveAttempt(null);
        return;
      }
      reject(error);
    };
    server.once("error", onError);
    server.listen(endpoint, () => {
      server.removeListener("error", onError);
      resolveAttempt(async () => {
        if (!server.listening) return;
        await new Promise((resolveClose, rejectClose) => {
          server.close((error) =>
            error ? rejectClose(error) : resolveClose(),
          );
        });
      });
    });
  });
}

// open(2) flags Node does not name: take an exclusive flock together with the
// open, and fail at once instead of waiting when somebody else holds it.
const O_EXLOCK = 0x20;

/**
 * macOS has neither abstract sockets nor named pipes, but its kernel drops a
 * flock with the process that held it, which is the same guarantee. The empty
 * file stays behind on purpose: deleting it would let two contenders lock two
 * different files of the same name.
 */
async function tryAcquireFile(lockDir) {
  const path = `${resolve(lockDir)}.flock`;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  try {
    const handle = await open(
      path,
      constants.O_RDWR | constants.O_CREAT | constants.O_NONBLOCK | O_EXLOCK,
      0o600,
    );
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      await handle.close();
    };
  } catch (error) {
    if (error?.code === "EAGAIN" || error?.code === "EWOULDBLOCK") return null;
    throw error;
  }
}

/**
 * Serialize processes with a kernel-owned lock that is released on process exit.
 *
 * `ownerGraceMs` remains accepted for compatibility with older callers but is
 * unnecessary: the operating system, rather than a stale-owner heuristic, owns
 * cleanup.
 */
export async function acquireDirectoryLock(
  lockDir,
  { timeoutMs = 30000, pollMs = 50 } = {},
) {
  const deadline = Date.now() + timeoutMs;
  const attempt = IS_MAC
    ? () => tryAcquireFile(lockDir)
    : tryAcquire.bind(null, lockEndpoint(lockDir));

  while (Date.now() < deadline) {
    const release = await attempt();
    if (release) return release;
    await wait(pollMs);
  }
  throw new Error(`timed out waiting for lock: ${lockDir}`);
}

// Kept as the intent-revealing public name used by the Spaces launcher.
export const acquireLaunchLock = acquireDirectoryLock;
