import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { withStateLock } from "../dist/src/state-lock.js";

test(
  "a second process waits for the registry lease, which survives no owner",
  { timeout: 8000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "ego-state-lock-"));
    const moduleUrl = new URL("../dist/src/state-lock.js", import.meta.url)
      .href;
    const owner = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
    import { withStateLock } from ${JSON.stringify(moduleUrl)};
    await withStateLock(process.argv[1], () => {
      console.log("ready");
      return new Promise(() => {});
    });
  `,
        dir,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    const exited = once(owner, "exit");
    let contender;
    try {
      const [ready] = await Promise.race([
        once(owner.stdout, "data"),
        exited.then(() => {
          throw new Error("Lease owner exited without acquiring the lock");
        }),
      ]);
      assert.equal(String(ready).trim(), "ready");
      let entered = false;
      contender = withStateLock(dir, () => {
        entered = true;
      });
      await delay(120);
      assert.equal(entered, false);
      owner.kill("SIGKILL");
      await exited;
      await contender;
      assert.equal(entered, true);
    } finally {
      owner.kill("SIGKILL");
      await exited.catch(() => {});
      await contender?.catch(() => {});
      await rm(dir, { recursive: true, force: true });
    }
  },
);
