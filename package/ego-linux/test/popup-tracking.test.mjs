import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Its own state dir, so the suite never touches the spaces of a real session.
const SANDBOX = await mkdtemp(join(tmpdir(), "ego-popup-test-"));
process.env.XDG_STATE_HOME = join(SANDBOX, "state");
process.env.EGO_LINUX_SPACE_IDLE_MIN = "0";
delete process.env.EGO_LINUX_KEEP_POPUPS;
delete process.env.EGO_LINUX_TASK_SPACE_STORAGE;

const { STATE_DIR, TASK_SPACE_FILE } = await import("../src/paths.mjs");
const { createTabsApi } = await import("../src/tabs.mjs");
const { createTaskSpacesApi } = await import("../src/task-spaces.mjs");

/** One browser shared by several runs; each run() is a fresh script process. */
function fakeBrowser() {
  const tabs = new Map();
  const windows = new Map();
  const activation = new Map();
  const cdp = {
    async call(method, params = {}, sessionId) {
      if (method === "Target.getTargets") {
        return { targetInfos: [...tabs.values()] };
      }
      if (method === "Target.getTargetInfo") {
        const targetInfo = tabs.get(params.targetId);
        if (!targetInfo) throw new Error("No target with given id found");
        return { targetInfo };
      }
      if (method === "Target.closeTarget") tabs.delete(params.targetId);
      if (method === "Target.attachToTarget") {
        return { sessionId: `s:${params.targetId}` };
      }
      if (method === "Runtime.evaluate") {
        const value = activation.get(sessionId.slice(2));
        if (value === "hangs") throw new Error("timed out");
        return { result: { value: value ?? false } };
      }
      if (method === "Browser.getWindowForTarget") {
        return { windowId: windows.get(params.targetId) ?? 1 };
      }
      return {};
    },
  };
  return {
    open(targetId, { openerId, windowId, activated } = {}) {
      tabs.set(targetId, {
        type: "page",
        targetId,
        url: `https://example.com/${targetId}`,
        title: targetId,
        ...(openerId ? { openerId } : {}),
      });
      if (windowId) windows.set(targetId, windowId);
      if (activated !== undefined) activation.set(targetId, activated);
    },
    openIds: () => [...tabs.keys()].sort(),
    async run(script, spaceId = 1) {
      const spaces = createTaskSpacesApi(cdp);
      const api = createTabsApi(cdp, {
        port: null,
        getScope: (live) => spaces.selectedScope(live),
      });
      await spaces.useTaskSpace(spaceId);
      await script?.({
        spaces,
        use: (id) => spaces.noteTargetUsed(id),
        list: async () =>
          (await api.listTabs()).tabs.map(({ targetId }) => targetId).sort(),
      });
      return spaces.settlePopups();
    },
  };
}

function space(id, targetId, ownership = "agent") {
  const at = Date.now();
  return {
    id,
    taskId: id,
    name: `space ${id}`,
    createdAt: at,
    touchedAt: at,
    lastContentAt: at,
    ownership,
    createdBy: "agent",
    targetIds: [targetId],
    activeTargetId: targetId,
  };
}

const stateNow = async () =>
  JSON.parse(await readFile(TASK_SPACE_FILE, "utf8"));

describe("popups opened by a task space's pages", () => {
  let browser;
  beforeEach(async () => {
    browser = fakeBrowser();
    browser.open("page");
    browser.open("other-page");
    browser.open("user-tab");
    await mkdir(STATE_DIR, { recursive: true });
    await writeFile(
      TASK_SPACE_FILE,
      JSON.stringify({
        spaces: [space(1, "page"), space(2, "other-page")],
        selectedId: null,
        nextId: 3,
      }),
    );
  });

  it("lists a popup, and a popup's popup, in the space that opened it", async () => {
    await browser.run(async ({ list }) => {
      browser.open("nested", { openerId: "popup" });
      browser.open("popup", { openerId: "page" });
      browser.open("user-popup", { openerId: "user-tab" });
      browser.open("other-popup", { openerId: "other-page" });
      assert.deepEqual(await list(), ["nested", "page", "popup"]);
    });
  });

  it("closes the popup with its space", async () => {
    await browser.run(async ({ list, spaces }) => {
      browser.open("popup", { openerId: "page" });
      await list();
      await spaces.closeTaskSpace(1);
    });
    assert.deepEqual(browser.openIds(), ["other-page", "user-tab"]);
  });

  it("does not pile up windows when every run opens another one", async () => {
    for (let run = 1; run <= 6; run += 1) {
      await browser.run(() =>
        browser.open(`popup${run}`, { openerId: "page", windowId: 10 + run }),
      );
      assert.ok(browser.openIds().includes(`popup${run}`), "the new one stays");
      assert.equal(
        browser.openIds().filter((id) => id.startsWith("popup")).length,
        1,
      );
    }
  });

  it("keeps an unused popup for one more run, then closes it", async () => {
    await browser.run(() => browser.open("popup", { openerId: "page" }));
    assert.ok(browser.openIds().includes("popup"));
    assert.deepEqual(await browser.run(), { closed: 1 });
    assert.deepEqual(browser.openIds(), ["other-page", "page", "user-tab"]);
    assert.equal((await stateNow()).spaces[0].popups, undefined);
  });

  it("keeps a popup the next run worked in", async () => {
    await browser.run(() => browser.open("popup", { openerId: "page" }));
    await browser.run(({ use }) => use("popup"));
    await browser.run();
    assert.ok(browser.openIds().includes("popup"));
  });

  it("replaces a used dialog window but not a used tab", async () => {
    await browser.run(async ({ list, use }) => {
      browser.open("dialog", { openerId: "page", windowId: 2 });
      browser.open("tab", { openerId: "page" });
      await list();
      await use("dialog");
      await use("tab");
    });
    await browser.run(() =>
      browser.open("dialog2", { openerId: "page", windowId: 3 }),
    );
    assert.deepEqual(browser.openIds(), [
      "dialog2",
      "other-page",
      "page",
      "tab",
      "user-tab",
    ]);
  });

  it("never closes a popup a person used, or one that cannot answer", async () => {
    await browser.run(() => {
      browser.open("typed-in", { openerId: "page", activated: true });
      browser.open("busy", { openerId: "page", activated: "hangs" });
    });
    assert.deepEqual(await browser.run(), { closed: 0 });
    assert.ok(browser.openIds().includes("typed-in"));
    assert.ok(browser.openIds().includes("busy"));
  });

  it("leaves popups alone once the space was handed to the user", async () => {
    await browser.run(async ({ list, spaces }) => {
      browser.open("popup", { openerId: "page" });
      await list();
      await spaces.handOffTaskSpace(1);
      browser.open("user-opened", { openerId: "page" });
    });
    await browser.run(({ spaces }) => spaces.takeOverTaskSpace(1));
    await browser.run();
    assert.ok(browser.openIds().includes("popup"));
  });

  it("does not touch popups of a space another run is using", async () => {
    await browser.run(() => browser.open("popup", { openerId: "page" }));
    await browser.run(undefined, 2);
    await browser.run(undefined, 2);
    assert.ok(browser.openIds().includes("popup"));
  });

  it("keeps a popup whose use was noted as the run ended", async () => {
    await browser.run(() => browser.open("popup", { openerId: "page" }));
    let noted;
    await browser.run(({ use }) => {
      noted = use("popup"); // not awaited by the run, as in the shim
    });
    await noted;
    await browser.run();
    assert.ok(browser.openIds().includes("popup"));
  });

  it("keeps a popup another run opened in the same space meanwhile", async () => {
    await browser.run(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      await browser.run(() => browser.open("popup", { openerId: "page" }));
    });
    assert.ok(browser.openIds().includes("popup"));
  });

  it("can be turned off", async () => {
    process.env.EGO_LINUX_KEEP_POPUPS = "1";
    try {
      await browser.run(() => browser.open("popup", { openerId: "page" }));
      assert.deepEqual(await browser.run(), { closed: 0 });
      assert.ok(browser.openIds().includes("popup"));
    } finally {
      delete process.env.EGO_LINUX_KEEP_POPUPS;
    }
  });
});
