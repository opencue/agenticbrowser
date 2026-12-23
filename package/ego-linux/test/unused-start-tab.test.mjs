import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SANDBOX = await mkdtemp(join(tmpdir(), "ego-start-tab-test-"));
process.env.XDG_STATE_HOME = join(SANDBOX, "state");
process.env.XDG_DATA_HOME = join(SANDBOX, "data");
process.env.EGO_LINUX_SPACE_IDLE_MIN = "0";
delete process.env.EGO_LINUX_TASK_SPACE_STORAGE;

const { STATE_DIR, TASK_SPACE_FILE } = await import("../src/paths.mjs");
const { createTabsApi } = await import("../src/tabs.mjs");
const { createTaskSpacesApi } = await import("../src/task-spaces.mjs");

/** One browser shared by several runs; each run() is a fresh script process. */
function fakeBrowser() {
  const tabs = new Map();
  let untouched = true;
  let next = 1;
  const cdp = {
    async call(method, params = {}) {
      if (method === "Target.getTargets") {
        return { targetInfos: [...tabs.values()] };
      }
      if (method === "Target.getTargetInfo") {
        const targetInfo = tabs.get(params.targetId);
        if (!targetInfo) throw new Error("No target with given id found");
        return { targetInfo };
      }
      if (method === "Target.createTarget") {
        const targetId = `tab-${next++}`;
        tabs.set(targetId, { type: "page", targetId, url: params.url });
        return { targetId };
      }
      if (method === "Target.closeTarget") tabs.delete(params.targetId);
      if (method === "Target.attachToTarget") return { sessionId: "s" };
      if (method === "Runtime.evaluate") {
        if (untouched === "hangs") throw new Error("timed out");
        return { result: { value: untouched } };
      }
      return {};
    },
  };
  return {
    goto: (targetId, url) => (tabs.get(targetId).url = url),
    answer: (value) => (untouched = value),
    openIds: () => [...tabs.keys()].sort(),
    start() {
      const spaces = createTaskSpacesApi(cdp);
      const tabsApi = createTabsApi(cdp, {
        port: null,
        getScope: (live) => spaces.selectedScope(live),
      });
      const open = async (options) =>
        (await spaces.createTabInSelectedSpace(tabsApi, "about:blank", options))
          .targetId;
      return {
        spaces,
        newPage: () => open(),
        async createSpace() {
          const { id } = await spaces.createTaskSpace("work");
          return { id, p1: await open({ startTab: true }) };
        },
      };
    },
  };
}

const exitedPid = spawnSync(process.execPath, ["--version"]).pid;

const stateNow = async () =>
  JSON.parse(await readFile(TASK_SPACE_FILE, "utf8"));

async function patchSpace(fields) {
  const state = await stateNow();
  Object.assign(state.spaces[0], fields);
  await writeFile(TASK_SPACE_FILE, JSON.stringify(state));
}

describe("the blank tab a task space starts with", () => {
  let browser, run, p1, p2, id;
  beforeEach(async () => {
    await rm(STATE_DIR, { recursive: true, force: true });
    browser = fakeBrowser();
    run = browser.start();
    ({ id, p1 } = await run.createSpace());
    p2 = await run.newPage();
  });

  it("closes when the work happened in another tab", async () => {
    browser.goto(p2, "https://example.com/");
    assert.deepEqual(await run.spaces.closeUnusedStartTabs(), { closed: 1 });
    assert.deepEqual(browser.openIds(), [p2]);
    const [space] = (await stateNow()).spaces;
    assert.deepEqual(space.targetIds, [p2]);
    assert.equal(space.activeTargetId, p2);
    assert.equal(space.startTargetId, undefined);
  });

  it("closes in a space this run has just handed to the user", async () => {
    browser.goto(p2, "https://example.com/");
    await patchSpace({ ownership: "user" });
    assert.deepEqual(await run.spaces.closeUnusedStartTabs(), { closed: 1 });
  });

  it("stays while no other tab has content", async () => {
    assert.deepEqual(await run.spaces.closeUnusedStartTabs(), { closed: 0 });
    assert.deepEqual(browser.openIds(), [p1, p2]);
  });

  it("stays when it holds a page, was touched, or cannot answer", async () => {
    browser.goto(p2, "https://example.com/");
    for (const value of [false, "hangs"]) {
      browser.answer(value);
      assert.deepEqual(await run.spaces.closeUnusedStartTabs(), { closed: 0 });
    }
    browser.answer(true);
    browser.goto(p1, "https://example.com/first");
    assert.deepEqual(await run.spaces.closeUnusedStartTabs(), { closed: 0 });
    assert.deepEqual(browser.openIds(), [p1, p2]);
  });

  it("never closes another blank tab", async () => {
    browser.goto(p1, "https://example.com/");
    assert.deepEqual(await run.spaces.closeUnusedStartTabs(), { closed: 0 });
    assert.deepEqual(browser.openIds(), [p1, p2]);
  });

  it("closes in a later run, but not once the user has the space", async () => {
    browser.goto(p2, "https://example.com/");
    const later = browser.start();
    await later.spaces.useTaskSpace(id);
    await patchSpace({ ownership: "user" });
    assert.deepEqual(await later.spaces.closeUnusedStartTabs(), { closed: 0 });
    await patchSpace({ ownership: "agent" });
    assert.deepEqual(await later.spaces.closeUnusedStartTabs(), { closed: 1 });
    assert.deepEqual(browser.openIds(), [p2]);
  });

  it("stays while any other run is working in the space", async () => {
    browser.goto(p2, "https://example.com/");
    const later = browser.start();
    // The parent process stands in for another run that is still going.
    await patchSpace({ runPids: [process.ppid, exitedPid] });
    await later.spaces.useTaskSpace(id);
    assert.deepEqual((await stateNow()).spaces[0].runPids, [
      process.ppid,
      process.pid,
    ]);
    for (const { spaces } of [run, later]) {
      assert.deepEqual(await spaces.closeUnusedStartTabs(), { closed: 0 });
    }
    await patchSpace({ runPids: [exitedPid, process.pid] });
    assert.deepEqual(await later.spaces.closeUnusedStartTabs(), { closed: 1 });
  });

  it("is closed by whichever run leaves last", async () => {
    browser.goto(p2, "https://example.com/");
    await patchSpace({ runPids: [process.ppid, process.pid] });
    const leave = () => run.spaces.closeUnusedStartTabs({ leaving: true });
    assert.deepEqual(await leave(), { closed: 0 });
    assert.deepEqual((await stateNow()).spaces[0].runPids, [process.ppid]);
    await patchSpace({ runPids: [process.pid] });
    assert.deepEqual(await leave(), { closed: 1 });
  });

  it("stays when a run that joined later handed the space over", async () => {
    browser.goto(p2, "https://example.com/");
    await browser.start().spaces.useTaskSpace(id);
    await patchSpace({ ownership: "user" });
    assert.deepEqual(await run.spaces.closeUnusedStartTabs(), { closed: 0 });
  });
});
