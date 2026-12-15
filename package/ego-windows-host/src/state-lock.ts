import { createHash } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

/** Both endpoint types are released by the OS even when the owner dies. */
export async function withStateLock<T>(
  stateDir: string,
  operation: () => T | Promise<T>,
): Promise<T> {
  mkdirSync(stateDir, { recursive: true });
  const path = realpathSync.native(stateDir);
  const windows = process.platform === "win32";
  const digest = createHash("sha256")
    .update(windows ? path.toLowerCase() : path)
    .digest("hex");
  const name = `ego-state-lock-${digest}`;
  const endpoint = windows ? `\\\\.\\pipe\\${name}` : `\0${name}`;
  const deadline = performance.now() + 3000;
  for (;;) {
    const server = createServer((socket) => socket.destroy());
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen({ path: endpoint, exclusive: true }, () => {
          server.removeListener("error", reject);
          resolve();
        });
      });
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== "EADDRINUSE" ||
        performance.now() >= deadline
      ) {
        throw error;
      }
      await delay(50);
      continue;
    }
    try {
      return await operation();
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  }
}
