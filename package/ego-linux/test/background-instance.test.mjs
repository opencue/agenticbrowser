import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SANDBOX = await mkdtemp(join(tmpdir(), "ego-background-test-"));
process.env.XDG_STATE_HOME = join(SANDBOX, "state");
process.env.XDG_DATA_HOME = join(SANDBOX, "data");
process.env.EGO_LINUX_PROFILE = join(SANDBOX, "profile");

const { wantsBackgroundInstance } = await import("../src/instance.mjs");
const {
  FINISHED_KEEP_MS,
  finishedSpaces,
  registerRun,
  unusedLimitMs,
  watchBackgroundBrowser,
} = await import("../src/background.mjs");
const { STATE_DIR, TASK_SPACE_FILE } = await import("../src/paths.mjs");

test.after(() => rm(SANDBOX, { recursive: true, force: true }));

test("only isolated script runs that may not open a window go to the background", async () => {
  const dataDir = join(SANDBOX, "on-demand");
  await mkdir(dataDir, { recursive: true });
  const env = { EGO_LINUX_TASK_SPACE_STORAGE: "isolated" };
  const wants = (argv, extra = {}) =>
    wantsBackgroundInstance(argv, { env: { ...env, ...extra }, dataDir });

  assert.equal(wants(["nodejs"]), false, "windows may open by themselves");
  await writeFile(join(dataDir, "visible-on-demand"), "");

  for (const argv of [[], ["nodejs"], ["nodejs", "-e", "--open"], ["-e", "1"]])
    assert.equal(wants(argv), true, argv.join(" "));
  for (const argv of [["--open"], ["--spaces"], ["--stop"], ["skill"]])
    assert.equal(wants(argv), false, argv.join(" "));

  for (const extra of [
    { EGO_LINUX_TASK_SPACE_STORAGE: "" },
    { EGO_LINUX_HEADLESS: "0" },
    { EGO_LINUX_PROFILE: "/somewhere" },
    { EGO_LINUX_CDP_URL: "ws://127.0.0.1:1" },
  ])
    assert.equal(wants(["nodejs"], extra), false, JSON.stringify(extra));
});

test("open spaces keep the browser as long as a shared space would live", () => {
  assert.equal(unusedLimitMs(0, {}), 60_000);
  assert.equal(unusedLimitMs(2, {}), 30 * 60_000);
  assert.equal(unusedLimitMs(2, { EGO_LINUX_SPACE_IDLE_MIN: "5" }), 300_000);
  assert.equal(unusedLimitMs(2, { EGO_LINUX_SPACE_IDLE_MIN: "0" }), Infinity);
});

test("the watcher waits for a live run, then closes the spaces and stops", async () => {
  await mkdir(join(STATE_DIR, "runs"), { recursive: true });
  await writeFile(
    TASK_SPACE_FILE,
    JSON.stringify({
      spaces: [
        { id: 900001, ownership: "agent" },
        { id: 900002, ownership: "user" },
      ],
    }),
  );
  const run = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"]);
  const mark = join(STATE_DIR, "runs", String(run.pid));
  await writeFile(mark, "");

  const calls = [];
  const counted = new Set();
  const watching = watchBackgroundBrowser({
    isRunning: async () => true,
    closeSpaces: async () => calls.push("spaces"),
    stop: async () => calls.push("stop"),
    pollMs: 20,
    limitMs: (spaces) => {
      counted.add(spaces);
      return 50;
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.deepEqual(calls, [], "a run is still using the browser");

  // Killed runs never remove their own mark.
  run.kill("SIGKILL");
  await watching;
  assert.deepEqual(calls, ["spaces", "stop"]);
  assert.deepEqual([...counted], [1], "a finished space does not count");
  await assert.rejects(access(mark), { code: "ENOENT" });
});

test("only a space that is finished for a minute and out of use is closed", () => {
  const now = Date.now();
  const old = now - FINISHED_KEEP_MS;
  const user = { ownership: "user", touchedAt: old };
  const closed = finishedSpaces(
    [
      { id: 1, ...user },
      { id: 2, ...user, touchedAt: now - 1000 },
      { id: 3, ...user, runPids: [process.pid] },
      { id: 4, ...user, ownership: "agent" },
      { id: 5, ...user, ownership: "agentDelegatedToUser" },
      { id: 6, ownership: "user", createdAt: old },
      { id: 7, ...user, closeAfterMinutes: 10 },
    ],
    now,
  );
  assert.deepEqual(
    closed.map(({ id }) => id),
    [1, 6],
  );
});

test("finished spaces are closed while other runs keep the browser busy", async () => {
  await mkdir(join(STATE_DIR, "runs"), { recursive: true });
  const finished = { id: 900001, ownership: "user", touchedAt: 1 };
  const working = { id: 900002, ownership: "agent", touchedAt: 1 };
  await writeFile(
    TASK_SPACE_FILE,
    JSON.stringify({ spaces: [finished, working] }),
  );
  const run = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"]);
  await writeFile(join(STATE_DIR, "runs", String(run.pid)), "");

  const calls = [];
  const watching = watchBackgroundBrowser({
    isRunning: async () => true,
    closeFinished: async () => {
      calls.push("finished");
      await writeFile(TASK_SPACE_FILE, JSON.stringify({ spaces: [working] }));
    },
    closeSpaces: async () => calls.push("spaces"),
    stop: async () => calls.push("stop"),
    pollMs: 20,
    limitMs: () => 50,
  });
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.deepEqual(calls, ["finished"], "once, and the browser stays");
  run.kill("SIGKILL");
  await watching;
  assert.deepEqual(calls, ["finished", "spaces", "stop"]);
});

test("a browser that no longer answers the sweep is stopped, not asked for ever", async () => {
  await writeFile(
    TASK_SPACE_FILE,
    JSON.stringify({ spaces: [{ id: 1, ownership: "agent", touchedAt: 1 }] }),
  );
  let tries = 0;
  let stops = 0;
  await watchBackgroundBrowser({
    isRunning: async () => true,
    closeSpaces: async () => {
      tries++;
      throw new Error("CDP timeout");
    },
    stop: async () => stops++,
    pollMs: 20,
    limitMs: () => 50,
  });
  assert.deepEqual([tries, stops], [1, 1]);
});

test("a run too short for the watcher to see still counts as use", async () => {
  await writeFile(TASK_SPACE_FILE, JSON.stringify({ spaces: [] }));
  let stoppedAt = 0;
  const watching = watchBackgroundBrowser({
    isRunning: async () => true,
    closeSpaces: async () => {},
    stop: async () => (stoppedAt = Date.now()),
    pollMs: 300,
    limitMs: () => 1000,
  });
  await new Promise((resolve) => setTimeout(resolve, 700));
  // What a run leaves behind when it is over before the next look.
  await writeFile(join(STATE_DIR, "last-used"), "");
  const used = Date.now();
  await watching;
  assert.ok(
    stoppedAt - used >= 990,
    `stopped ${stoppedAt - used} ms after use`,
  );
});

test("runs share one watcher, and a dead one is replaced", async () => {
  const cli = join(SANDBOX, "standin.mjs");
  await writeFile(cli, "setTimeout(() => {}, 60000);\n");
  const pidFile = join(STATE_DIR, "watcher.pid");
  const watcher = async () => Number(await readFile(pidFile, "utf8"));

  const unregister = await registerRun(cli);
  const first = await watcher();
  try {
    await registerRun(cli);
    assert.equal(await watcher(), first);
  } finally {
    process.kill(first, "SIGKILL");
  }
  await new Promise((resolve) => setTimeout(resolve, 300));
  await registerRun(cli);
  const second = await watcher();
  process.kill(second, "SIGKILL");
  assert.notEqual(second, first);

  await unregister();
  await assert.rejects(access(join(STATE_DIR, "runs", String(process.pid))), {
    code: "ENOENT",
  });
});
