import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import test from "node:test";
import { createContext, runInContext } from "node:vm";
import {
  resetSdkEnvironmentSource,
  sdkEnvironmentSource,
} from "../scripts/real-browser-e2e/ego-source.mjs";

test("the E2E environment lease is reclaimed after forced runner termination", async (t) => {
  const first = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
  t.after(() => first.kill("SIGKILL"));
  await once(first, "spawn");
  const env = {
    EGO_BROWSER_STATE_DIR: "/initial-state",
    EGO_BROWSER_PAGE_BUDGET: "8",
  };
  const context = createContext({
    join,
    cliLog() {},
    process: { env, kill: process.kill.bind(process) },
  });
  const acquire = (taskName, ownerPid) =>
    runInContext(
      sdkEnvironmentSource({ taskName, tempDir: taskName, ownerPid }),
      context,
    );
  const reset = (taskName) =>
    runInContext(resetSdkEnvironmentSource(taskName), context);

  acquire("first", first.pid);
  env.EGO_BROWSER_RESPONSE_TIMEOUT_MS = "17";
  assert.throws(() => acquire("second", process.pid), /already owns/);
  assert.equal(env.EGO_BROWSER_STATE_DIR, join("first", "runtime-state"));
  const terminated = once(first, "exit");
  assert.equal(first.kill("SIGKILL"), true);
  await terminated;
  acquire("second", process.pid);
  reset("first");
  assert.equal(env.EGO_BROWSER_STATE_DIR, join("second", "runtime-state"));
  assert.equal(env.EGO_BROWSER_RESPONSE_TIMEOUT_MS, undefined);
  reset("second");
  assert.deepEqual(env, {
    EGO_BROWSER_STATE_DIR: "/initial-state",
    EGO_BROWSER_PAGE_BUDGET: "8",
  });
});
