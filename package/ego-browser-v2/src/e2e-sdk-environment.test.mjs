import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { createContext, runInContext } from "node:vm";
import {
  resetSdkEnvironmentSource,
  sdkEnvironmentSource,
} from "../scripts/real-browser-e2e/ego-source.mjs";

test("the E2E environment lease is reclaimed only after the owner has exited", () => {
  const env = {
    EGO_BROWSER_STATE_DIR: "/initial-state",
    EGO_BROWSER_PAGE_BUDGET: "8",
  };
  let firstExited = false;
  const context = createContext({
    join,
    cliLog() {},
    process: {
      env,
      kill(pid, signal) {
        assert.equal(pid, 12);
        assert.equal(signal, 0);
        if (firstExited) throw Object.assign(new Error(), { code: "ESRCH" });
      },
    },
  });
  const acquire = (taskName, ownerPid) =>
    runInContext(
      sdkEnvironmentSource({ taskName, tempDir: taskName, ownerPid }),
      context,
    );
  const reset = (taskName) =>
    runInContext(resetSdkEnvironmentSource(taskName), context);

  acquire("first", 12);
  env.EGO_BROWSER_RESPONSE_TIMEOUT_MS = "17";
  assert.throws(() => acquire("second", 13), /already owns/);
  assert.equal(env.EGO_BROWSER_STATE_DIR, join("first", "runtime-state"));
  firstExited = true;
  acquire("second", 13);
  reset("first");
  assert.equal(env.EGO_BROWSER_STATE_DIR, join("second", "runtime-state"));
  assert.equal(env.EGO_BROWSER_RESPONSE_TIMEOUT_MS, undefined);
  reset("second");
  assert.deepEqual(env, {
    EGO_BROWSER_STATE_DIR: "/initial-state",
    EGO_BROWSER_PAGE_BUDGET: "8",
  });
});
