import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SANDBOX = await mkdtemp(join(tmpdir(), "ego-anchor-test-"));
process.env.XDG_DATA_HOME = join(SANDBOX, "data");
process.env.XDG_STATE_HOME = join(SANDBOX, "state");
process.env.EGO_LINUX_SPACE_IDLE_MIN = "0";

const { DATA_DIR, STATE_DIR, TASK_SPACE_FILE } =
  await import("../src/paths.mjs");
const { createTaskSpacesApi } = await import("../src/task-spaces.mjs");

/** A browser holding one tab for the space, at whatever url the test sets. */
function fakeCdp(anchorUrl) {
  const calls = [];
  return {
    calls,
    async call(method, params) {
      calls.push({ method, params });
      if (method === "Target.getTargets") {
        return {
          targetInfos: [
            {
              type: "page",
              targetId: "anchor",
              url: anchorUrl,
              browserContextId: "ctx",
            },
          ],
        };
      }
      if (method === "Target.attachToTarget") return { sessionId: "s1" };
      if (method === "Target.createTarget") return { targetId: "fresh-tab" };
      return {};
    },
  };
}

function fakeCreateSpaceCdp() {
  const calls = [];
  return {
    calls,
    async call(method, params) {
      calls.push({ method, params });
      if (method === "Target.createBrowserContext") {
        return { browserContextId: "ctx" };
      }
      if (method === "Storage.getCookies") {
        return { cookies: [] };
      }
      if (method === "Target.createTarget") {
        return { targetId: "anchor" };
      }
      if (method === "Target.attachToTarget") {
        return { sessionId: "s1" };
      }
      return {};
    },
  };
}

function fakeSyncedStorageCdp() {
  const calls = [];
  let session = 0;
  return {
    calls,
    claimSession() {},
    releaseSession() {},
    selectTarget() {},
    async call(method, params, sessionId, options) {
      calls.push({ method, params, sessionId, options });
      if (method === "Target.createBrowserContext") {
        return { browserContextId: "ctx" };
      }
      if (method === "Storage.getCookies") return { cookies: [] };
      if (method === "Target.getTargets") {
        return {
          targetInfos: [
            { type: "page", targetId: "default-page", url: "about:blank" },
          ],
        };
      }
      if (method === "Target.attachToTarget") {
        session += 1;
        return { sessionId: `session-${session}` };
      }
      if (method === "DOMStorage.getDOMStorageItems") {
        return { entries: [["auth-token", "secret-value"]] };
      }
      if (
        method === "Runtime.evaluate" &&
        params.expression === "location.origin"
      ) {
        return { result: { value: "https://example.com" } };
      }
      if (method === "Target.createTarget") {
        return { targetId: "synced-target" };
      }
      return {};
    },
  };
}

function fakeLauncherAnchorCdp(anchorUrl) {
  const calls = [];
  return {
    calls,
    async call(method, params) {
      calls.push({ method, params });
      if (method === "Target.createTarget") {
        return { targetId: "agent-target" };
      }
      if (method === "Target.getTargets") {
        return {
          targetInfos: [
            {
              type: "page",
              targetId: "launcher-anchor",
              url: anchorUrl,
            },
            {
              type: "page",
              targetId: "agent-target",
              url: "https://example.com/work",
            },
          ],
        };
      }
      return {};
    },
  };
}

function fakeLiveTargetsCdp(initial) {
  const calls = [];
  const live = [...initial];
  return {
    calls,
    live,
    async call(method, params) {
      calls.push({ method, params });
      if (
        method === "Target.getTargetInfo" &&
        !live.includes(params.targetId)
      ) {
        throw new Error("No target with given id found");
      }
      if (method === "Target.getTargets") {
        return {
          targetInfos: live.map((targetId) => ({
            type: "page",
            targetId,
            url:
              targetId === "launcher-anchor"
                ? "about:blank"
                : "https://example.com/" + targetId,
          })),
        };
      }
      if (method === "Target.createTarget") {
        const targetId =
          params.url === "about:blank" && params.newWindow === false
            ? "kept-blank"
            : "agent-target";
        live.push(targetId);
        return { targetId };
      }
      if (method === "Target.closeTarget") {
        const at = live.indexOf(params.targetId);
        if (at !== -1) live.splice(at, 1);
      }
      return {};
    },
  };
}

const tabsApi = (cdp) => ({
  async createTab(url, browserContextId) {
    return cdp.call("Target.createTarget", { url, browserContextId });
  },
});

async function seed(space, windowAnchorTargetId) {
  await mkdir(STATE_DIR, { recursive: true });
  await writeFile(
    TASK_SPACE_FILE,
    JSON.stringify({
      spaces: [space],
      selectedId: 1,
      nextId: 2,
      windowAnchorTargetId,
    }),
  );
}

const baseSpace = {
  id: 1,
  taskId: 1,
  name: "work",
  createdAt: Date.now(),
  touchedAt: Date.now(),
  ownership: "agent",
  browserContextId: "ctx",
  targetIds: ["anchor"],
};

describe("the space's blank anchor tab is used, not stranded", () => {
  it("rejects a guarded close whose tracked IDs repeat and omit a live target", async () => {
    await seed({
      ...baseSpace,
      browserContextId: undefined,
      targetIds: ["anchor", "anchor"],
    });
    const live = new Map(
      ["anchor", "outside"].map((targetId) => [
        targetId,
        { type: "page", targetId, url: "about:blank" },
      ]),
    );
    const closed = [];
    const api = createTaskSpacesApi({
      async call(method, params) {
        if (method === "Target.getTargets") {
          return { targetInfos: [...live.values()] };
        }
        if (method === "Target.getTargetInfo") {
          if (!live.has(params.targetId))
            throw new Error("No target with given id found");
          return { targetInfo: live.get(params.targetId) };
        }
        if (method === "Target.closeTarget") {
          closed.push(params.targetId);
          live.delete(params.targetId);
        }
        return {};
      },
    });
    const result = await api.closeTaskSpaceIfUnchanged({
      spaceId: 1,
      targetIds: ["anchor", "outside"],
      blankTargetIds: [],
    });
    assert.deepEqual(closed, []);
    assert.deepEqual(result, { closed: false });
  });

  it("rechecks every guarded anchor before closing other tabs", async () => {
    await seed({
      ...baseSpace,
      browserContextId: undefined,
      targetIds: ["work", "anchor"],
    });
    const live = ["work", "anchor"].map((targetId) => ({
      type: "page",
      targetId,
      url: targetId === "anchor" ? "about:blank" : "https://example.test/work",
    }));
    const closed = [];
    const api = createTaskSpacesApi({
      async call(method, params) {
        if (method === "Target.getTargets") return { targetInfos: live };
        if (method === "Target.getTargetInfo") {
          if (params.targetId === "anchor")
            return { targetInfo: { url: "https://example.test/user" } };
          if (closed.includes(params.targetId))
            throw new Error("No target with given id found");
          return { targetInfo: live[0] };
        }
        if (method === "Target.closeTarget") closed.push(params.targetId);
        return {};
      },
    });
    const result = await api.closeTaskSpaceIfUnchanged({
      spaceId: 1,
      targetIds: ["work", "anchor"],
      blankTargetIds: ["anchor"],
    });
    assert.deepEqual(result, { closed: false });
    assert.deepEqual(closed, []);
  });

  for (const change of [
    "navigate anchor",
    "close pending",
    "close delayed",
    "unchanged",
  ]) {
    it(`guards a shared space close: ${change}`, async () => {
      await seed({ ...baseSpace, browserContextId: undefined });
      const live = new Map([
        [
          "anchor",
          {
            type: "page",
            targetId: "anchor",
            url: "about:blank",
            browserContextId: "ctx",
          },
        ],
      ]);
      if (change === "navigate anchor")
        live.get("anchor").url = "https://example.com/user";
      const calls = [];
      let closing = false;
      let closingReads = 0;
      const api = createTaskSpacesApi({
        async call(method, params) {
          calls.push(method);
          if (method === "Target.getTargets")
            return { targetInfos: closing ? [] : [...live.values()] };
          if (method === "Target.getTargetInfo") {
            if (closing && change === "close delayed" && ++closingReads === 2) {
              live.delete(params.targetId);
            }
            const targetInfo = live.get(params.targetId);
            if (!targetInfo) throw new Error("No target with given id found");
            return { targetInfo };
          }
          if (method === "Target.closeTarget") {
            if (change === "close pending" || change === "close delayed") {
              closing = true;
              return { success: true };
            }
            return { success: live.delete(params.targetId) };
          }
          return {};
        },
      });
      const receipt = await api.closeTaskSpaceIfUnchanged({
        spaceId: 1,
        targetIds: ["anchor"],
        blankTargetIds: ["anchor"],
      });
      assert.equal(
        receipt.closed,
        ["unchanged", "close delayed"].includes(change),
      );
      if (change === "close delayed") assert.equal(closingReads, 2);
      assert.ok(!calls.includes("Target.disposeBrowserContext"));
      if (change === "navigate anchor") {
        assert.ok(!calls.includes("Target.closeTarget"));
        assert.equal(live.has("anchor"), true);
      }
      if (change === "close pending") {
        assert.ok(calls.includes("Target.closeTarget"));
        assert.deepEqual((await api.listTaskSpaces()).taskSpaces[0].targetIds, [
          "anchor",
        ]);
        live.delete("anchor");
        assert.deepEqual((await api.listTaskSpaces()).taskSpaces, []);
      }
    });
  }

  it("persists surviving IDs after an anchor changes during a guarded close", async () => {
    await seed({
      ...baseSpace,
      browserContextId: undefined,
      targetIds: ["work", "anchor"],
      activeTargetId: "work",
    });
    const targets = new Map(
      ["work", "anchor"].map((targetId) => [
        targetId,
        { type: "page", targetId, url: "about:blank" },
      ]),
    );
    const closed = [];
    const api = createTaskSpacesApi({
      async call(method, params) {
        if (method === "Target.getTargets") {
          return { targetInfos: [...targets.values()] };
        }
        if (method === "Target.getTargetInfo") {
          const targetInfo = targets.get(params.targetId);
          if (!targetInfo) throw new Error("No target with given id found");
          return { targetInfo };
        }
        if (method === "Target.closeTarget") {
          closed.push(params.targetId);
          targets.delete(params.targetId);
          targets.get("anchor").url = "https://example.test/user";
        }
        return {};
      },
    });
    assert.deepEqual(
      await api.closeTaskSpaceIfUnchanged({
        spaceId: 1,
        targetIds: ["work", "anchor"],
        blankTargetIds: ["anchor"],
      }),
      { closed: false },
    );
    assert.deepEqual(closed, ["work"]);
    const disk = JSON.parse(await readFile(TASK_SPACE_FILE, "utf8"));
    assert.deepEqual(disk.spaces[0].targetIds, ["anchor"]);
    assert.equal(disk.spaces[0].activeTargetId, "anchor");
  });

  it("uses the original guard even if its caller changes it during close", async () => {
    await seed({
      ...baseSpace,
      browserContextId: undefined,
      targetIds: ["live"],
      activeTargetId: "live",
    });
    const page = { type: "page", targetId: "live", url: "about:blank" };
    const guard = { spaceId: 1, targetIds: ["live"], blankTargetIds: [] };
    const api = createTaskSpacesApi({
      async call(method) {
        if (method === "Target.getTargets") return { targetInfos: [page] };
        if (method === "Target.getTargetInfo") return { targetInfo: page };
        if (method === "Target.closeTarget") guard.targetIds.length = 0;
        // Chrome may acknowledge the close while a Page is still alive.
        return { success: true };
      },
    });
    assert.deepEqual(await api.closeTaskSpaceIfUnchanged(guard), {
      closed: false,
    });
    const disk = JSON.parse(await readFile(TASK_SPACE_FILE, "utf8"));
    assert.deepEqual(disk.spaces[0].targetIds, ["live"]);
  });

  it("keeps an isolated context registered and tracks late user tabs until explicit close", async () => {
    await seed(baseSpace);
    const calls = [];
    const page = (targetId, url) => ({
      type: "page",
      targetId,
      url,
      browserContextId: "ctx",
    });
    const live = [page("anchor", "about:blank")];
    let omitNewTab = false;
    const api = createTaskSpacesApi({
      async call(method, params) {
        calls.push(method);
        if (method === "Target.getTargets")
          return { targetInfos: omitNewTab ? [] : live };
        if (method === "Target.getTargetInfo") {
          const targetInfo = live.find(
            (tab) => tab.targetId === params.targetId,
          );
          if (!targetInfo) throw new Error("No target with given id found");
          return { targetInfo };
        }
        if (method === "Target.closeTarget") {
          live.splice(
            live.findIndex((tab) => tab.targetId === params.targetId),
            1,
          );
          return { success: true };
        }
        return {};
      },
    });
    const receipt = await api.closeTaskSpaceIfUnchanged({
      spaceId: 1,
      targetIds: ["anchor"],
      blankTargetIds: ["anchor"],
    });
    assert.equal(receipt.closed, false);
    assert.ok(!calls.includes("Target.closeTarget"));
    assert.ok(!calls.includes("Target.disposeBrowserContext"));

    await api.completeTaskSpace();
    live.splice(0, 1, page("late-user", "https://example.com/unsaved"));
    omitNewTab = true;
    assert.deepEqual((await api.listTaskSpaces()).taskSpaces[0]?.targetIds, []);
    assert.ok(!calls.includes("Target.disposeBrowserContext"));
    omitNewTab = false;
    const { taskSpaces } = await api.listTaskSpaces();
    assert.deepEqual(taskSpaces[0].targetIds, ["late-user"]);
    assert.equal(taskSpaces[0].ownership, "user");
    assert.ok(!calls.includes("Target.createTarget"));
    assert.ok(!calls.includes("Target.disposeBrowserContext"));
    assert.equal((await api.closeTaskSpace()).done, true);
    assert.ok(calls.includes("Target.disposeBrowserContext"));
  });

  it("does not take over a finished task space without an explicit claim", async () => {
    await seed({ ...baseSpace, ownership: "user" });
    const api = createTaskSpacesApi(fakeCdp("about:blank"));
    assert.equal(
      (await api.takeOverTaskSpace()).error_code,
      "EGO_TASK_SPACE_INACTIVE",
    );
    const state = JSON.parse(await readFile(TASK_SPACE_FILE, "utf8"));
    assert.equal(state.spaces[0].ownership, "user");
  });

  it("reuses another window's tab when the selected space has none", async () => {
    await seed({ ...baseSpace, targetIds: [], pendingFirstTab: true });
    const cdp = fakeLiveTargetsCdp(["user-tab"]);
    assert.equal(
      await createTaskSpacesApi(cdp).ensureWindowTarget(),
      "user-tab",
    );
    assert.ok(!cdp.calls.some((call) => call.method === "Target.createTarget"));
    const state = JSON.parse(await readFile(TASK_SPACE_FILE, "utf8"));
    assert.equal(state.windowAnchorTargetId, undefined);
  });

  it("creates just one placeholder for concurrent launcher calls", async () => {
    await seed({ ...baseSpace, targetIds: [] });
    const cdp = fakeLiveTargetsCdp([]);
    const ids = await Promise.all([
      createTaskSpacesApi(cdp).ensureWindowTarget(),
      createTaskSpacesApi(cdp).ensureWindowTarget(),
    ]);
    assert.equal(ids[0], ids[1]);
    assert.equal(
      cdp.calls.filter(({ method }) => method === "Target.createTarget").length,
      1,
    );
    const state = JSON.parse(await readFile(TASK_SPACE_FILE, "utf8"));
    assert.equal(state.windowAnchorTargetId, ids[0]);
  });

  it("closes the launcher-created blank after the first real agent tab opens", async () => {
    await seed(
      {
        ...baseSpace,
        browserContextId: null,
        targetIds: [],
        pendingFirstTab: true,
      },
      "launcher-anchor",
    );
    const cdp = fakeLauncherAnchorCdp("about:blank");
    const api = createTaskSpacesApi(cdp);

    await api.createTabInSelectedSpace(
      tabsApi(cdp),
      "https://example.com/work",
    );

    assert.ok(
      cdp.calls.some(
        (call) =>
          call.method === "Target.closeTarget" &&
          call.params.targetId === "launcher-anchor",
      ),
      "the temporary visible anchor no longer keeps an idle window mapped",
    );
    const state = JSON.parse(await readFile(TASK_SPACE_FILE, "utf8"));
    assert.equal(state.windowAnchorTargetId, undefined);
    assert.deepEqual(state.spaces[0].targetIds, ["agent-target"]);
  });

  it("retires the launcher blank in visible-on-demand mode once a real tab shares its window", async () => {
    await seed(
      {
        ...baseSpace,
        browserContextId: null,
        targetIds: [],
        pendingFirstTab: true,
      },
      "launcher-anchor",
    );
    const cdp = fakeLauncherAnchorCdp("about:blank");
    const api = createTaskSpacesApi(cdp);
    await mkdir(DATA_DIR, { recursive: true });
    const preference = join(DATA_DIR, "visible-on-demand");
    await writeFile(preference, "");
    try {
      await api.createTabInSelectedSpace(
        tabsApi(cdp),
        "https://example.com/work",
      );
      assert.ok(
        cdp.calls.some(
          (call) =>
            call.method === "Target.closeTarget" &&
            call.params.targetId === "launcher-anchor",
        ),
        "the blank is not left beside a real tab",
      );
      const state = JSON.parse(await readFile(TASK_SPACE_FILE, "utf8"));
      assert.equal(state.windowAnchorTargetId, undefined);
      assert.deepEqual(state.spaces[0].targetIds, ["agent-target"]);
    } finally {
      await rm(preference, { force: true });
    }
  });

  it("leaves a blank behind before closing the window's last tab in visible-on-demand mode", async () => {
    await seed({
      ...baseSpace,
      browserContextId: null,
      targetIds: ["work-tab"],
    });
    const cdp = fakeLiveTargetsCdp(["work-tab"]);
    const api = createTaskSpacesApi(cdp);
    await mkdir(DATA_DIR, { recursive: true });
    const preference = join(DATA_DIR, "visible-on-demand");
    await writeFile(preference, "");
    try {
      await api.closeTaskSpace(1);
      const create = cdp.calls.findIndex(
        (call) => call.method === "Target.createTarget",
      );
      const close = cdp.calls.findIndex(
        (call) =>
          call.method === "Target.closeTarget" &&
          call.params.targetId === "work-tab",
      );
      assert.ok(create !== -1 && close !== -1 && create < close);
      assert.equal(cdp.calls[create].params.newWindow, false);
      assert.equal(cdp.calls[create].params.url, "about:blank");
      const state = JSON.parse(await readFile(TASK_SPACE_FILE, "utf8"));
      assert.equal(state.windowAnchorTargetId, "kept-blank");
    } finally {
      await rm(preference, { force: true });
    }
  });

  it("does not add a blank when another tab keeps the window open", async () => {
    await seed({
      ...baseSpace,
      browserContextId: null,
      targetIds: ["work-tab"],
    });
    const cdp = fakeLiveTargetsCdp(["work-tab", "user-tab"]);
    const api = createTaskSpacesApi(cdp);
    await mkdir(DATA_DIR, { recursive: true });
    const preference = join(DATA_DIR, "visible-on-demand");
    await writeFile(preference, "");
    try {
      await api.closeTaskSpace(1);
      assert.ok(
        !cdp.calls.some((call) => call.method === "Target.createTarget"),
      );
    } finally {
      await rm(preference, { force: true });
    }
  });

  it("does not add a default-context blank for an isolated space's last tab", async () => {
    await seed({
      ...baseSpace,
      browserContextId: "ctx",
      targetIds: ["work-tab"],
    });
    const cdp = fakeLiveTargetsCdp(["work-tab"]);
    const api = createTaskSpacesApi(cdp);
    await mkdir(DATA_DIR, { recursive: true });
    const preference = join(DATA_DIR, "visible-on-demand");
    await writeFile(preference, "");
    try {
      await api.closeTaskSpace(1);
      assert.ok(
        !cdp.calls.some((call) => call.method === "Target.createTarget"),
      );
    } finally {
      await rm(preference, { force: true });
    }
  });

  it("keeps the launcher blank when the only other tab is in an isolated context", async () => {
    await seed(
      { ...baseSpace, browserContextId: "iso", targetIds: [] },
      "launcher-anchor",
    );
    const calls = [];
    const cdp = {
      calls,
      async call(method, params) {
        calls.push({ method, params });
        if (method === "Target.getTargets") {
          return {
            targetInfos: [
              {
                type: "page",
                targetId: "launcher-anchor",
                url: "about:blank",
                browserContextId: "default",
              },
              {
                type: "page",
                targetId: "agent-target",
                url: "https://example.com/",
                browserContextId: "iso",
              },
            ],
          };
        }
        if (method === "Target.createTarget")
          return { targetId: "agent-target" };
        return {};
      },
    };
    const api = createTaskSpacesApi(cdp);
    await mkdir(DATA_DIR, { recursive: true });
    const preference = join(DATA_DIR, "visible-on-demand");
    await writeFile(preference, "");
    try {
      await api.createTabInSelectedSpace(tabsApi(cdp), "https://example.com/");
      assert.ok(
        !calls.some(
          (call) =>
            call.method === "Target.closeTarget" &&
            call.params.targetId === "launcher-anchor",
        ),
      );
    } finally {
      await rm(preference, { force: true });
    }
  });

  it("never adds a blank outside visible-on-demand mode", async () => {
    await seed({
      ...baseSpace,
      browserContextId: null,
      targetIds: ["work-tab"],
    });
    const cdp = fakeLiveTargetsCdp(["work-tab"]);
    const api = createTaskSpacesApi(cdp);
    await api.closeTaskSpace(1);
    assert.ok(!cdp.calls.some((call) => call.method === "Target.createTarget"));
  });

  it("keeps a launcher-created tab after the user navigates it", async () => {
    await seed(
      {
        ...baseSpace,
        browserContextId: null,
        targetIds: [],
        pendingFirstTab: true,
      },
      "launcher-anchor",
    );
    const cdp = fakeLauncherAnchorCdp("https://example.com/user-page");
    const api = createTaskSpacesApi(cdp);

    await api.createTabInSelectedSpace(
      tabsApi(cdp),
      "https://example.com/work",
    );

    assert.ok(
      !cdp.calls.some(
        (call) =>
          call.method === "Target.closeTarget" &&
          call.params.targetId === "launcher-anchor",
      ),
      "a person-owned page is never inferred to be disposable",
    );
    const state = JSON.parse(await readFile(TASK_SPACE_FILE, "utf8"));
    assert.equal(state.windowAnchorTargetId, undefined);
  });

  it("defers the shared profile's first tab until the destination is known", async () => {
    const previous = process.env.EGO_LINUX_TASK_SPACE_STORAGE;
    delete process.env.EGO_LINUX_TASK_SPACE_STORAGE;
    const cdp = fakeCreateSpaceCdp();
    try {
      const api = createTaskSpacesApi(cdp);
      const space = await api.createTaskSpace("work");

      assert.ok(
        !cdp.calls.some(
          (call) => call.method === "Target.createBrowserContext",
        ),
        "shared storage is the default, so no isolated context is created",
      );
      assert.equal(
        cdp.calls.some((call) => call.method === "Target.createTarget"),
        false,
        "no ready page is opened before the requested URL is known",
      );
      assert.deepEqual(space.targetIds, []);
      assert.equal(space.pendingFirstTab, true);

      await api.createTabInSelectedSpace(
        tabsApi(cdp),
        "https://example.com/requested",
      );
      const create = cdp.calls.find(
        (call) => call.method === "Target.createTarget",
      );
      assert.deepEqual(create?.params, {
        url: "https://example.com/requested",
        browserContextId: null,
      });
    } finally {
      if (previous === undefined)
        delete process.env.EGO_LINUX_TASK_SPACE_STORAGE;
      else process.env.EGO_LINUX_TASK_SPACE_STORAGE = previous;
    }
  });

  it("defers an isolated context's first tab until the destination is known", async () => {
    const previous = process.env.EGO_LINUX_TASK_SPACE_STORAGE;
    process.env.EGO_LINUX_TASK_SPACE_STORAGE = "isolated";
    const cdp = fakeCreateSpaceCdp();
    try {
      const api = createTaskSpacesApi(cdp);
      const space = await api.createTaskSpace("work");

      assert.ok(
        cdp.calls.some((call) => call.method === "Storage.getCookies"),
        "the default jar is read for the isolated cookie-copy mode",
      );
      assert.equal(
        cdp.calls.some((call) => call.method === "Target.createTarget"),
        false,
        "no ready-page window is opened before the requested URL is known",
      );
      assert.deepEqual(space.targetIds, []);
      const listed = await api.listTaskSpaces();
      assert.equal(
        listed.taskSpaces.some((candidate) => candidate.id === space.id),
        true,
        "the targetless space remains selectable until its first navigation",
      );

      await api.createTabInSelectedSpace(
        tabsApi(cdp),
        "https://example.com/requested",
      );
      const create = cdp.calls.find(
        (call) => call.method === "Target.createTarget",
      );
      assert.deepEqual(create?.params, {
        url: "https://example.com/requested",
        browserContextId: "ctx",
      });
    } finally {
      if (previous === undefined)
        delete process.env.EGO_LINUX_TASK_SPACE_STORAGE;
      else process.env.EGO_LINUX_TASK_SPACE_STORAGE = previous;
    }
  });

  it("seeds localStorage before an isolated-sync space loads the site", async () => {
    const previous = process.env.EGO_LINUX_TASK_SPACE_STORAGE;
    process.env.EGO_LINUX_TASK_SPACE_STORAGE = "isolated-sync";
    const cdp = fakeSyncedStorageCdp();
    try {
      const api = createTaskSpacesApi(cdp);
      const space = await api.createTaskSpace("signed-in work");
      assert.equal(space.storageSeed, "localStorage");

      const result = await api.createTabInSelectedSpace(
        tabsApi(cdp),
        "https://example.com/dashboard",
      );
      assert.equal(result.targetId, "synced-target");

      const storageRead = cdp.calls.find(
        (call) => call.method === "DOMStorage.getDOMStorageItems",
      );
      assert.deepEqual(storageRead?.params.storageId, {
        securityOrigin: "https://example.com",
        isLocalStorage: true,
      });

      const created = cdp.calls.find(
        (call) =>
          call.method === "Target.createTarget" &&
          call.params.browserContextId === "ctx",
      );
      assert.equal(created?.params.url, "about:blank");
      assert.equal(created?.params.browserContextId, "ctx");
      const injection = cdp.calls.find(
        (call) => call.method === "Page.addScriptToEvaluateOnNewDocument",
      );
      assert.match(injection?.params.source, /auth-token/);
      assert.match(injection?.params.source, /secret-value/);
      assert.ok(
        cdp.calls.some(
          (call) =>
            call.method === "Page.navigate" &&
            call.params.url === "https://example.com/dashboard",
        ),
        "the destination is loaded only after the storage seed is installed",
      );
    } finally {
      if (previous === undefined)
        delete process.env.EGO_LINUX_TASK_SPACE_STORAGE;
      else process.env.EGO_LINUX_TASK_SPACE_STORAGE = previous;
    }
  });

  it("does not focus a never-used blank anchor when selecting a space", async () => {
    await seed({ ...baseSpace });
    const cdp = fakeCdp("about:blank");

    await createTaskSpacesApi(cdp).useTaskSpace(1);

    assert.ok(
      !cdp.calls.some((call) => call.method === "Target.activateTarget"),
      "selecting a new blank space is enough for CDP scope but should not flash a blank page",
    );
  });

  it("keeps a used space in the background when the overview owns focus", async () => {
    await seed({ ...baseSpace, lastContentAt: Date.now() });
    const cdp = fakeCdp("https://example.com");

    await createTaskSpacesApi(cdp, {
      shouldAutoFocus: async () => false,
    }).useTaskSpace(1);

    assert.ok(
      !cdp.calls.some((call) => call.method === "Target.activateTarget"),
      "selecting agent work must not replace the Spaces overview",
    );
  });

  it("navigates the anchor instead of opening a second tab", async () => {
    await seed({ ...baseSpace });
    const cdp = fakeCdp("about:blank");
    const api = createTaskSpacesApi(cdp);

    const result = await api.createTabInSelectedSpace(
      tabsApi(cdp),
      "https://example.com",
    );

    assert.equal(result.targetId, "anchor", "the anchor is what comes back");
    assert.ok(
      cdp.calls.some(
        (c) =>
          c.method === "Page.navigate" &&
          c.params.url === "https://example.com",
      ),
      "the anchor is navigated",
    );
    assert.ok(
      !cdp.calls.some((c) => c.method === "Target.createTarget"),
      "and no second tab is opened — this is the blank tab people were seeing",
    );
    assert.ok(
      cdp.calls.some((c) => c.method === "Target.detachFromTarget"),
      "the temporary navigation session is always detached",
    );
  });

  it("navigates the first tab in the background while Spaces is open", async () => {
    await seed({ ...baseSpace });
    const cdp = fakeCdp("about:blank");
    const api = createTaskSpacesApi(cdp, {
      shouldAutoFocus: async () => false,
    });

    await api.createTabInSelectedSpace(tabsApi(cdp), "https://example.com");

    assert.ok(
      cdp.calls.some((call) => call.method === "Page.navigate"),
      "the background tab still navigates",
    );
    assert.ok(
      !cdp.calls.some((call) => call.method === "Target.activateTarget"),
      "background navigation does not steal the foreground",
    );
  });

  it("opens a new tab once the space has started work", async () => {
    // A tab is about:blank for a moment during every navigation, so reusing on
    // url alone would hijack a tab already carrying work. lastContentAt is what
    // separates "not started" from "between pages".
    await seed({ ...baseSpace, lastContentAt: Date.now() });
    const cdp = fakeCdp("about:blank");
    const api = createTaskSpacesApi(cdp);

    const result = await api.createTabInSelectedSpace(
      tabsApi(cdp),
      "https://example.com",
    );

    assert.equal(result.targetId, "fresh-tab");
    assert.ok(!cdp.calls.some((c) => c.method === "Page.navigate"));
  });

  it("opens a new tab when the anchor already holds a page", async () => {
    await seed({ ...baseSpace });
    const cdp = fakeCdp("https://already.example");
    const api = createTaskSpacesApi(cdp);

    const result = await api.createTabInSelectedSpace(
      tabsApi(cdp),
      "https://example.com",
    );

    assert.equal(
      result.targetId,
      "fresh-tab",
      "an occupied tab is never taken",
    );
  });
});
