import test from "node:test";
import assert from "node:assert/strict";
import type { CdpBridge, CdpPageTarget } from "./cdp-bridge.js";
import { createEgoRuntime } from "./ego-runtime.js";
import { SpaceManager } from "./space-manager.js";

type FakeCdp = CdpBridge & {
  targets: CdpPageTarget[];
  rawSent: object[];
  calls: Array<{ method: string; params?: object; sessionId?: string }>;
  closedTargets: string[];
  messageHandlers: Set<(msg: any) => void>;
  eventHandlers: Set<(msg: any) => void>;
  deliverMessage(msg: any): void;
};

function makeFakeCdp(initial: CdpPageTarget[] = []): FakeCdp {
  let nextTarget = 1;
  let nextDiscoverySession = 1;
  const fake: FakeCdp = {
    targets: [...initial],
    rawSent: [],
    calls: [],
    closedTargets: [],
    messageHandlers: new Set(),
    eventHandlers: new Set(),
    deliverMessage(msg: any) {
      for (const h of fake.messageHandlers) h(msg);
      if (msg && typeof msg.method === "string") {
        for (const h of fake.eventHandlers) h(msg);
      }
    },
    async send(method: string, params?: object, sessionId?: string) {
      fake.calls.push({ method, params, sessionId });
      if (method === "Target.attachToBrowserTarget") {
        return { sessionId: `close-check-${nextDiscoverySession++}` };
      }
      if (
        method === "Target.setDiscoverTargets" &&
        sessionId?.startsWith("close-check-")
      ) {
        for (const targetInfo of fake.targets) {
          fake.deliverMessage({
            method: "Target.targetCreated",
            params: { targetInfo },
            sessionId,
          });
        }
      }
      if (method === "Page.getFrameTree") {
        return {
          frameTree: { frame: { id: sessionId?.slice("session-".length) } },
        };
      }
      if (method === "Page.createIsolatedWorld")
        return { executionContextId: 1 };
      const expression = (params as { expression?: string })?.expression ?? "";
      if (method === "Runtime.evaluate" && expression.startsWith("debugger;")) {
        fake.deliverMessage({
          sessionId,
          method: "Debugger.scriptParsed",
          params: {
            executionContextId: 1,
            scriptId: "guard-script",
            url: expression.split("sourceURL=")[1],
          },
        });
        fake.deliverMessage({
          sessionId,
          method: "Debugger.paused",
          params: {
            callFrames: [
              {
                location: { scriptId: "guard-script" },
                callFrameId: "guard-frame",
              },
            ],
          },
        });
        return {};
      }
      if (method === "DOM.getDocument") {
        assert.deepEqual(params, { depth: 2, pierce: true });
        const target = fake.targets.find(
          (tab) => `session-${tab.targetId}` === sessionId,
        ) as (CdpPageTarget & { closedShadow?: boolean }) | undefined;
        const head = { nodeName: "HEAD" };
        const body = {
          nodeName: "BODY",
          ...(target?.closedShadow
            ? { shadowRoots: [{ shadowRootType: "closed" }] }
            : {}),
        };
        return {
          root: { children: [{ nodeName: "HTML", children: [head, body] }] },
        };
      }
      if (
        method === "Debugger.evaluateOnCallFrame" &&
        sessionId?.startsWith("session-")
      ) {
        assert.equal(
          (params as { callFrameId: string }).callFrameId,
          "guard-frame",
        );
        const targetId = sessionId.slice("session-".length);
        const target = fake.targets.find((tab) => tab.targetId === targetId);
        const closed =
          target?.url === "about:blank" &&
          !(target.title && expression.includes("hasChildNodes"));
        if (closed) {
          fake.closedTargets.push(targetId);
          fake.targets = fake.targets.filter(
            (tab) => tab.targetId !== targetId,
          );
        }
        return { result: { value: closed } };
      }
      if (method === "Target.closeTarget") {
        const tid = (params as { targetId?: string })?.targetId;
        if (tid) fake.closedTargets.push(tid);
        fake.targets = fake.targets.filter(({ targetId }) => targetId !== tid);
        return { success: true };
      }
      if (method === "Target.getTargetInfo") {
        const { targetId } = params as { targetId: string };
        const targetInfo = fake.targets.find(
          (tab) => tab.targetId === targetId,
        );
        if (!targetInfo) {
          throw new Error(
            "CDP error for Target.getTargetInfo: No target with given id found",
          );
        }
        return { targetInfo };
      }
      if (method === "Accessibility.enable") return {};
      if (method === "Browser.getWindowForTarget") return { windowId: 7 };
      if (method === "Browser.getWindowBounds") {
        return { bounds: { windowState: "minimized" } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            {
              role: { value: "button" },
              name: { value: "Go" },
              backendDOMNodeId: 42,
            },
          ],
        };
      }
      return {};
    },
    sendRaw(payload: object) {
      fake.rawSent.push(payload);
    },
    onEvent(handler) {
      fake.eventHandlers.add(handler);
      return () => fake.eventHandlers.delete(handler);
    },
    onMessage(handler) {
      fake.messageHandlers.add(handler);
      return () => fake.messageHandlers.delete(handler);
    },
    async close() {},
    async listPageTargets() {
      return fake.targets.map((t) => ({ ...t }));
    },
    async createTarget(url: string) {
      const targetId = `T${nextTarget++}`;
      fake.targets.push({
        targetId,
        title: "",
        url,
        type: "page",
      });
      return targetId;
    },
    async attach(targetId: string) {
      return `session-${targetId}`;
    },
  };
  return fake;
}

function setup(opts?: { targets?: CdpPageTarget[]; headless?: boolean }) {
  const sm = new SpaceManager();
  const fakeCdp = makeFakeCdp(opts?.targets);
  const ensureSession = async () => "sess-1";
  const runtime = createEgoRuntime({
    spaceManager: sm,
    getCdp: () => fakeCdp,
    ensureSession,
    headless: opts?.headless ?? false,
  });
  return { sm, fakeCdp, runtime, ensureSession };
}

test("snapshot rejects under user control", async () => {
  const { sm, fakeCdp, runtime } = setup();
  sm.use(1); // user
  await assert.rejects(
    () => runtime.handle("snapshot", {}),
    (err: any) => err.error_code === "EGO_TASK_SPACE_USER_IN_CONTROL",
  );
  void fakeCdp;
});

test("snapshot rejects when no space selected", async () => {
  const { runtime } = setup();
  await assert.rejects(
    () => runtime.handle("snapshot", {}),
    (err: any) => err.error_code === "EGO_TASK_SPACE_USER_IN_CONTROL",
  );
});

test("snapshot works for agent-owned space", async () => {
  const { sm, runtime } = setup();
  const space = sm.createAgentSpace("job");
  sm.use(space.id);
  const result = await runtime.handle("snapshot", {
    includeActionMarks: true,
  });
  assert.ok(result.content.includes("button"));
  assert.ok(Array.isArray(result.refs));
  assert.equal(result.refs[0]?.backendNodeId, 42);
});

test("snapshot detaches the CDP session after snapshotPage completes", async () => {
  const { sm, fakeCdp, runtime } = setup();
  const space = sm.createAgentSpace("detach-test");
  sm.use(space.id);
  await runtime.handle("snapshot", {});
  const detachCall = fakeCdp.calls.find(
    ({ method }) => method === "Target.detachFromTarget",
  );
  assert.ok(
    detachCall,
    "Target.detachFromTarget must be called after snapshot",
  );
  assert.equal(
    (detachCall?.params as { sessionId?: string })?.sessionId,
    "sess-1",
  );
});

test("snapshot detaches the CDP session even when snapshotPage throws", async () => {
  const sm = new SpaceManager();
  const fakeCdp = makeFakeCdp();
  // Override Accessibility.enable to throw so snapshotPage fails early
  const origSend = fakeCdp.send.bind(fakeCdp);
  fakeCdp.send = async (
    method: string,
    params?: object,
    sessionId?: string,
  ) => {
    if (method === "Accessibility.enable") throw new Error("AX enable failed");
    return origSend(method, params, sessionId);
  };
  const runtime = createEgoRuntime({
    spaceManager: sm,
    getCdp: () => fakeCdp,
    ensureSession: async () => "sess-throw",
  });
  const space = sm.createAgentSpace("detach-on-error");
  sm.use(space.id);
  await assert.rejects(() => runtime.handle("snapshot", {}));
  const detachCall = fakeCdp.calls.find(
    ({ method }) => method === "Target.detachFromTarget",
  );
  assert.ok(
    detachCall,
    "Target.detachFromTarget must be called even on failure",
  );
  assert.equal(
    (detachCall?.params as { sessionId?: string })?.sessionId,
    "sess-throw",
  );
});

test("listTabs filters to selected space only", async () => {
  const { sm, fakeCdp, runtime } = setup({
    targets: [
      {
        targetId: "user-tab",
        title: "User",
        url: "https://u.example",
        type: "page",
      },
      {
        targetId: "agent-tab",
        title: "Agent",
        url: "https://a.example",
        type: "page",
      },
    ],
  });
  sm.adoptOrphanTargets(["user-tab"]);
  const agent = sm.createAgentSpace("agent-job");
  sm.use(agent.id);
  sm.assignTarget("agent-tab");

  const result = await runtime.handle("listTabs", {});
  assert.equal(result.tabs.length, 1);
  assert.equal(result.tabs[0].targetId, "agent-tab");
  assert.equal(result.tabs[0].url, "https://a.example");
  void fakeCdp;
});

test("listTabs reports the space's tracked active target instead of array order", async () => {
  const { sm, runtime } = setup({
    targets: [
      {
        targetId: "first",
        title: "First",
        url: "https://first.example",
        type: "page",
      },
      {
        targetId: "second",
        title: "Second",
        url: "https://second.example",
        type: "page",
      },
    ],
  });
  const space = sm.createAgentSpace("active-tab");
  sm.use(space.id);
  sm.assignTarget("first");
  sm.assignTarget("second");
  sm.setActiveTarget("first");

  const { tabs } = await runtime.handle("listTabs", {});
  assert.equal(tabs.find((tab: any) => tab.active)?.targetId, "first");
});

test("listTabs returns empty for agent space with no tabs (not user tabs)", async () => {
  const { sm, runtime } = setup({
    targets: [
      {
        targetId: "user-only",
        title: "Mine",
        url: "https://user.example",
        type: "page",
      },
    ],
  });
  sm.adoptOrphanTargets(["user-only"]);
  const agent = sm.createAgentSpace("empty-agent");
  sm.use(agent.id);

  const result = await runtime.handle("listTabs", {});
  assert.deepEqual(result.tabs, []);
});

test("createTab creates target and assigns to selected space", async () => {
  const { sm, runtime } = setup();
  const agent = sm.createAgentSpace("tabs");
  sm.use(agent.id);

  const created = await runtime.handle("createTab", {
    url: "https://example.com",
  });
  assert.ok(created.targetId);
  assert.equal(created.created, true);
  assert.deepEqual(sm.targetsForSelected(), [created.targetId]);

  const listed = await runtime.handle("listTabs", {});
  assert.equal(listed.verifiedScope, true);
  assert.equal(listed.tabs.length, 1);
  assert.equal(listed.tabs[0].targetId, created.targetId);
  assert.equal(listed.tabs[0].url, "https://example.com");
});

test("close waits until all concurrent Linux bridge tab creations are registered", async () => {
  const { sm, fakeCdp, runtime } = setup();
  const space = sm.createAgentSpace("creating");
  sm.use(space.id);
  const createTarget = fakeCdp.createTarget;
  const release: Array<() => void> = [];
  fakeCdp.createTarget = async (url) => {
    const targetId = await createTarget(url);
    await new Promise<void>((resolve) => release.push(resolve));
    return targetId;
  };
  const first = runtime.handle("createTab");
  const second = runtime.handle("createTab");
  await Promise.resolve();
  try {
    release[0]();
    const { targetId } = await first;
    assert.deepEqual(
      await runtime.handle("closeTaskSpaceIfUnchanged", {
        spaceId: space.id,
        targetIds: [targetId],
        blankTargetIds: [],
      }),
      { closed: false },
    );
    assert.equal(await runtime.closeSpace(space.id), false);
    assert.equal((await runtime.handle("listTabs")).verifiedScope, false);
    assert.deepEqual(fakeCdp.closedTargets, []);
  } finally {
    release[1]();
    await Promise.allSettled([first, second]);
  }
  assert.equal((await runtime.handle("listTabs")).tabs.length, 2);
  assert.equal(await runtime.closeSpace(space.id), true);
});

test("createTab fails without selected space", async () => {
  const { runtime } = setup();
  await assert.rejects(
    () => runtime.handle("createTab", { url: "https://x" }),
    (err: any) => err.error_code === "EGO_TASK_SPACE_NOT_SELECTED",
  );
});

test("repeated partial lists do not erase a tab from the verified scope", async () => {
  const { sm, fakeCdp, runtime } = setup();
  const space = sm.createAgentSpace("partial");
  sm.use(space.id);
  const page = await runtime.handle("createTab", { url: "about:blank" });
  const originalList = fakeCdp.listPageTargets;
  fakeCdp.listPageTargets = async () => [];
  assert.equal((await runtime.handle("listTabs")).verifiedScope, false);
  assert.equal((await runtime.handle("listTabs")).verifiedScope, false);
  assert.deepEqual(sm.targetsForSelected(), [page.targetId]);
  fakeCdp.listPageTargets = originalList;
  assert.equal((await runtime.handle("listTabs")).verifiedScope, true);
});

test("task space create / use / claim / handOff / takeOver", async () => {
  const { sm, runtime } = setup();

  const listed0 = await runtime.handle("listTaskSpaces", {});
  assert.ok(listed0.taskSpaces.some((s: any) => s.id === 1));

  const created = await runtime.handle("createTaskSpace", { name: "work" });
  assert.equal(created.name, "work");
  assert.equal(created.ownership, "agent");
  assert.equal("targetIds" in created, false);

  const used = await runtime.handle("useTaskSpace", { id: created.id });
  assert.equal(used.id, created.id);
  assert.equal(sm.selected()?.id, created.id);

  await runtime.handle("handOffTaskSpace", {});
  assert.equal(sm.selected()?.ownership, "agentDelegatedToUser");
  assert.equal(sm.isPageControlBlocked(), true);

  await runtime.handle("takeOverTaskSpace", {});
  assert.equal(sm.selected()?.ownership, "agent");
  assert.equal(sm.isPageControlBlocked(), false);

  sm.use(1);
  const claimed = await runtime.handle("claimTaskSpace", {
    id: 1,
    name: "claimed-user",
  });
  assert.equal(claimed.ownership, "agent");
  assert.equal(claimed.name, "claimed-user");
});

test("createTaskSpace reuses an existing agent goal by name", async () => {
  const { runtime } = setup();
  const first = await runtime.handle("createTaskSpace", { name: "same goal" });
  const second = await runtime.handle("createTaskSpace", { name: "same goal" });
  assert.equal(first.id, second.id);
  assert.equal(first.reused, false);
  assert.equal(second.reused, true);
});

test("presentTaskSpace raises the selected live tab and restores its window", async () => {
  const { sm, fakeCdp, runtime } = setup({
    targets: [
      {
        targetId: "present-me",
        title: "Settings",
        url: "https://business.example/settings",
        type: "page",
      },
    ],
  });
  const space = sm.createAgentSpace("handoff");
  sm.use(space.id);
  sm.assignTarget("present-me");

  const result = await runtime.handle("ego.presentTaskSpace", {});

  assert.deepEqual(result, { done: true, visible: true });
  assert.deepEqual(
    fakeCdp.calls.map(({ method }) => method),
    [
      "Target.activateTarget",
      "Browser.getWindowForTarget",
      "Browser.getWindowBounds",
      "Browser.setWindowBounds",
      "Page.bringToFront",
      "Target.detachFromTarget",
    ],
  );
  assert.equal(
    fakeCdp.calls.find(({ method }) => method === "Page.bringToFront")
      ?.sessionId,
    "session-present-me",
  );
});

test("presentTaskSpace reports headless mode without claiming visibility", async () => {
  const { sm, fakeCdp, runtime } = setup({
    headless: true,
    targets: [
      {
        targetId: "headless-tab",
        title: "",
        url: "https://example.com",
        type: "page",
      },
    ],
  });
  const space = sm.createAgentSpace("headless");
  sm.use(space.id);
  sm.assignTarget("headless-tab");

  const result = await runtime.handle("presentTaskSpace", {});

  assert.deepEqual(result, {
    done: true,
    visible: false,
    reason: "headless",
  });
  assert.equal(
    fakeCdp.calls.some(({ method }) => method === "Page.bringToFront"),
    false,
  );
});

test("useTaskSpace missing returns error object", async () => {
  const { runtime } = setup();
  const result = await runtime.handle("useTaskSpace", { id: 999 });
  assert.equal(result.error_code, "EGO_TASK_SPACE_NOT_FOUND");
  assert.ok(result.error);
});

test("completeTaskSpace keeps tabs under user ownership", async () => {
  const { sm, runtime } = setup({
    targets: [
      {
        targetId: "t-keep",
        title: "Result",
        url: "https://example.com/result",
        type: "page",
      },
    ],
  });
  const a = sm.createAgentSpace("done");
  sm.use(a.id);
  sm.assignTarget("t-keep");
  await runtime.handle("completeTaskSpace", {});
  assert.equal(sm.list().find((s) => s.id === a.id)?.ownership, "user");
  assert.deepEqual(sm.list().find((s) => s.id === a.id)?.targetIds, ["t-keep"]);
});

test("closeTaskSpace removes agent space and closes targets", async () => {
  const { sm, fakeCdp, runtime } = setup();
  const a = sm.createAgentSpace("close-me");
  sm.use(a.id);
  const { targetId } = await runtime.handle("createTab");
  await runtime.handle("closeTaskSpace", {});
  assert.equal(
    sm.list().find((s) => s.id === a.id),
    undefined,
  );
  assert.deepEqual(fakeCdp.closedTargets, [targetId]);
});

test("agent close and dashboard close preserve the personal browser space", async () => {
  const { sm, fakeCdp, runtime } = setup({
    targets: [
      { targetId: "personal", title: "", type: "page", url: "about:blank" },
    ],
  });
  sm.use(1);
  sm.assignTarget("personal");
  await assert.rejects(
    () => runtime.handle("closeTaskSpace"),
    /under user control/,
  );
  assert.equal(await runtime.closeSpace(1), false);
  assert.deepEqual(fakeCdp.closedTargets, []);
  assert.deepEqual(sm.get(1)?.targetIds, ["personal"]);
});

for (const guarded of [true, false]) {
  test(`${guarded ? "guarded finish" : "explicit close"} keeps a pending hidden tab registered`, async () => {
    const { sm, fakeCdp, runtime } = setup();
    const space = sm.createAgentSpace("pending-close");
    sm.use(space.id);
    const { targetId } = await runtime.handle("createTab");
    const guard = {
      spaceId: space.id,
      targetIds: [targetId],
      blankTargetIds: [],
    };
    const close = () =>
      guarded
        ? runtime.handle("closeTaskSpaceIfUnchanged", guard)
        : runtime.handle("closeTaskSpace");
    const { send, listPageTargets } = fakeCdp;
    let hidden = false;
    fakeCdp.send = async (method, ...args) => {
      if (method !== "Target.closeTarget") return send(method, ...args);
      hidden = true;
      return { success: true };
    };
    fakeCdp.listPageTargets = () =>
      hidden ? Promise.resolve([]) : listPageTargets();

    if (guarded) assert.deepEqual(await close(), { closed: false });
    else await assert.rejects(close, /could not be closed/);
    await runtime.handle("listTaskSpaces");
    assert.deepEqual(sm.selected()?.targetIds, [targetId]);
    assert.equal(fakeCdp.targets[0].targetId, targetId);
    fakeCdp.send = send;
    hidden = false;
    if (guarded) {
      const empty = { ...guard, targetIds: [] };
      assert.deepEqual(
        await runtime.handle("closeTaskSpaceIfUnchanged", empty),
        {
          closed: false,
        },
      );
      fakeCdp.targets.length = 0; // Chromium finishes the original request late.
      assert.deepEqual(await runtime.handle("listTabs"), {
        tabs: [],
        verifiedScope: true,
      });
      await runtime.handle("handOffTaskSpace");
      assert.deepEqual(
        await runtime.handle("closeTaskSpaceIfUnchanged", empty),
        {
          closed: false,
        },
      );
      await runtime.handle("takeOverTaskSpace");
      assert.deepEqual(
        await runtime.handle("closeTaskSpaceIfUnchanged", empty),
        {
          closed: true,
        },
      );
      assert.deepEqual(fakeCdp.closedTargets, []);
    } else {
      assert.deepEqual(await close(), { done: true });
    }
    assert.equal(
      sm.list().some(({ id }) => id === space.id),
      false,
    );
  });
}

test("guarded finish refuses a live untracked popup from a work tab", async () => {
  const { sm, fakeCdp, runtime } = setup();
  const space = sm.createAgentSpace("work");
  sm.use(space.id);
  const { targetId } = await runtime.handle("createTab");
  fakeCdp.targets.push({
    targetId: "popup",
    title: "Work in a new tab",
    url: "https://example.test/work",
    type: "page",
    openerId: targetId,
  });
  assert.deepEqual(
    await runtime.handle("closeTaskSpaceIfUnchanged", {
      spaceId: space.id,
      targetIds: [targetId],
      blankTargetIds: [],
    }),
    { closed: false },
  );
  assert.deepEqual(fakeCdp.closedTargets, []);
  assert.equal(sm.selected()?.id, space.id);
});

test("guarded finish refuses an unlisted target and never closes another space", async () => {
  const { sm, fakeCdp, runtime } = setup({
    targets: [
      {
        targetId: "user-tab",
        title: "User",
        url: "https://u.example",
        type: "page",
      },
    ],
  });
  sm.adoptOrphanTargets(["user-tab"]);
  const space = sm.createAgentSpace("guarded");
  sm.use(space.id);
  const { targetId } = await runtime.handle("createTab", {
    url: "about:blank",
  });
  const guard = {
    spaceId: space.id,
    targetIds: [targetId],
    blankTargetIds: [targetId],
  };
  const second = await runtime.handle("createTab", {
    url: "https://a.example",
  });
  assert.deepEqual(await runtime.handle("closeTaskSpaceIfUnchanged", guard), {
    closed: false,
  });
  assert.deepEqual(fakeCdp.closedTargets, []);

  const result = await runtime.handle("closeTaskSpaceIfUnchanged", {
    ...guard,
    targetIds: [targetId, second.targetId],
  });
  assert.deepEqual(result, { closed: true });
  assert.equal(
    sm.list().some(({ id }) => id === space.id),
    false,
  );
  assert.deepEqual(fakeCdp.closedTargets, [targetId, second.targetId]);
  assert.deepEqual(
    fakeCdp.targets.map(({ targetId }) => targetId),
    ["user-tab"],
  );
});

test("guarded finish does not act on a later partial inventory", async () => {
  const { sm, fakeCdp, runtime } = setup();
  const space = sm.createAgentSpace("partial");
  sm.use(space.id);
  const { targetId } = await runtime.handle("createTab");
  const { listPageTargets } = fakeCdp;
  let lists = 0;
  fakeCdp.listPageTargets = () =>
    ++lists === 1 ? listPageTargets() : Promise.resolve([]);
  assert.deepEqual(
    await runtime.handle("closeTaskSpaceIfUnchanged", {
      spaceId: space.id,
      targetIds: [targetId],
      blankTargetIds: [],
    }),
    { closed: false },
  );
  assert.deepEqual(fakeCdp.closedTargets, []);
  assert.deepEqual(sm.get(space.id)?.targetIds, [targetId]);
});

test("reconciliation remembers the space of an opener closed outside of finish", async () => {
  const { sm, fakeCdp, runtime } = setup();
  const space = sm.createAgentSpace("external-close");
  sm.use(space.id);
  const { targetId } = await runtime.handle("createTab");
  fakeCdp.targets.length = 0;
  assert.deepEqual((await runtime.handle("listTabs")).tabs, []);
  fakeCdp.targets.push({
    targetId: "popup",
    url: "https://example.test/work",
    title: "",
    type: "page",
    openerId: targetId,
  });
  assert.deepEqual(
    await runtime.handle("closeTaskSpaceIfUnchanged", {
      spaceId: space.id,
      targetIds: [],
      blankTargetIds: [],
    }),
    { closed: false },
  );
  assert.deepEqual(sm.get(space.id)?.targetIds, ["popup"]);
});

for (const outcome of ["partial", "failed"] as const) {
  test(`close protects a popup when its final inventory is ${outcome}`, async () => {
    const { sm, fakeCdp, runtime } = setup();
    const space = sm.createAgentSpace("late-popup-inventory");
    sm.use(space.id);
    const { targetId } = await runtime.handle("createTab");
    const finish = (targetIds: string[]) =>
      runtime.handle("closeTaskSpaceIfUnchanged", {
        spaceId: space.id,
        targetIds,
        blankTargetIds: [],
      });
    const { listPageTargets, send } = fakeCdp;
    let closing = false;
    fakeCdp.send = async (method, ...args) => {
      const result = await send(method, ...args);
      if (method === "Target.closeTarget") {
        closing = true;
        const targetInfo = {
          targetId: "late-popup",
          title: "",
          url: "https://example.test/work",
          type: "page",
          openerId: targetId,
        };
        fakeCdp.targets.push(targetInfo);
        if (outcome === "partial") {
          fakeCdp.deliverMessage({
            method: "Target.targetCreated",
            params: { targetInfo },
          });
        }
      }
      return result;
    };
    fakeCdp.listPageTargets = async () => {
      if (!closing) return listPageTargets();
      if (outcome === "failed") throw new Error("inventory disconnected");
      return [];
    };
    if (outcome === "failed")
      await assert.rejects(() => finish([targetId]), /inventory disconnected/);
    else assert.deepEqual(await finish([targetId]), { closed: false });
    fakeCdp.listPageTargets = listPageTargets;
    assert.deepEqual(await finish([]), { closed: false });
    assert.deepEqual(sm.get(space.id)?.targetIds, ["late-popup"]);
  });
}

test("guarded finish cannot close a navigated anchor from a stale direct reply", async () => {
  const { sm, fakeCdp, runtime } = setup();
  const space = sm.createAgentSpace("navigated-anchor");
  sm.use(space.id);
  const { targetId } = await runtime.handle("createTab");
  const { send } = fakeCdp;
  let probes = 0;
  fakeCdp.send = async (method, ...args) => {
    const result = await send(method, ...args);
    if (method === "Target.getTargetInfo" && ++probes === 2) {
      const stale = { ...result.targetInfo };
      fakeCdp.targets[0].url = "https://example.test/unsaved";
      return { targetInfo: stale };
    }
    return result;
  };
  assert.deepEqual(
    await runtime.handle("closeTaskSpaceIfUnchanged", {
      spaceId: space.id,
      targetIds: [targetId],
      blankTargetIds: [targetId],
    }),
    { closed: false },
  );
  assert.deepEqual(sm.get(space.id)?.targetIds, [targetId]);
  assert.deepEqual(fakeCdp.closedTargets, []);
});

for (const content of [
  "light DOM",
  "closed shadow DOM",
  "late closed shadow DOM",
]) {
  test(`guarded finish preserves about:blank with ${content}`, async () => {
    const { sm, fakeCdp, runtime } = setup();
    const space = sm.createAgentSpace("unsaved-anchor");
    sm.use(space.id);
    const { targetId } = await runtime.handle("createTab");
    if (content === "light DOM") fakeCdp.targets[0].title = "unsaved draft";
    else if (content === "closed shadow DOM") {
      Object.assign(fakeCdp.targets[0], { closedShadow: true });
    } else {
      const { send } = fakeCdp;
      fakeCdp.send = async (method, ...args) => {
        const probe =
          method === "Runtime.evaluate" &&
          (args[0] as { expression?: string })?.expression?.startsWith(
            "debugger;",
          );
        if (probe) {
          // The last opener task before the renderer pauses writes its draft.
          Object.assign(fakeCdp.targets[0], { closedShadow: true });
        }
        const result = await send(method, ...args);
        if (method === "DOM.getDocument") {
          // A separate opener can write to this blank page between CDP calls.
          if (
            !fakeCdp.calls.some(({ method }) => method === "Debugger.enable")
          ) {
            Object.assign(fakeCdp.targets[0], { closedShadow: true });
          }
        }
        return result;
      };
    }
    assert.deepEqual(
      await runtime.handle("closeTaskSpaceIfUnchanged", {
        spaceId: space.id,
        targetIds: [targetId],
        blankTargetIds: [targetId],
      }),
      { closed: false },
    );
    assert.deepEqual(sm.get(space.id)?.targetIds, [targetId]);
    assert.deepEqual(fakeCdp.closedTargets, []);
  });
}

test("guarded finish does not close after its renderer pause has ended", async () => {
  const { sm, fakeCdp, runtime } = setup();
  const space = sm.createAgentSpace("resumed");
  sm.use(space.id);
  const { targetId } = await runtime.handle("createTab");
  const { send } = fakeCdp;
  fakeCdp.send = async (method, params, sessionId) => {
    const result = await send(method, params, sessionId);
    if (method === "DOM.getDocument") {
      fakeCdp.deliverMessage({ method: "Debugger.resumed", sessionId });
    }
    return result;
  };
  assert.deepEqual(
    await runtime.handle("closeTaskSpaceIfUnchanged", {
      spaceId: space.id,
      targetIds: [targetId],
      blankTargetIds: [targetId],
    }),
    { closed: false },
  );
  assert.deepEqual(fakeCdp.closedTargets, []);
});

for (const source of [
  "replay",
  "earlier inventory",
  "earlier listTabs",
] as const) {
  test(`final discovery attributes out-of-order popup descendants from ${source}`, async () => {
    const { sm, fakeCdp, runtime } = setup();
    const space = sm.createAgentSpace("late-popup-replay");
    sm.use(space.id);
    const { targetId } = await runtime.handle("createTab");
    const { send, listPageTargets } = fakeCdp;
    const child = {
      targetId: "popup-child",
      title: "",
      url: "https://example.test/child",
      type: "page" as const,
      openerFrameId: "late-popup",
    };
    fakeCdp.send = async (method, ...args) => {
      const result = await send(method, ...args);
      if (method === "Target.closeTarget") {
        // Replaying the event later no longer has the live openerId.
        fakeCdp.targets.push(...(source === "replay" ? [child] : []), {
          targetId: "late-popup",
          title: "",
          url: "https://example.test/work",
          type: "page",
          openerFrameId: targetId,
        });
      }
      return result;
    };
    let childListed = false;
    fakeCdp.listPageTargets = async () => {
      if (fakeCdp.closedTargets.length > 0) return [];
      const includeChild = source !== "replay" && !childListed;
      if (includeChild) childListed = true;
      return [...(await listPageTargets()), ...(includeChild ? [child] : [])];
    };
    if (source === "earlier listTabs") await runtime.handle("listTabs");
    assert.deepEqual(
      await runtime.handle("closeTaskSpaceIfUnchanged", {
        spaceId: space.id,
        targetIds: [targetId],
        blankTargetIds: [],
      }),
      { closed: false },
    );
    assert.deepEqual(sm.get(space.id)?.targetIds, [
      "late-popup",
      "popup-child",
    ]);
    assert.deepEqual(
      fakeCdp.calls
        .filter(({ method }) => method === "Target.setDiscoverTargets")
        .map(({ sessionId }) => sessionId),
      ["close-check-1", "close-check-2"],
    );
    assert.deepEqual(
      fakeCdp.calls
        .filter(({ method }) => method === "Target.detachFromTarget")
        .map(({ params }) => (params as { sessionId?: string })?.sessionId),
      ["close-check-1", "close-check-2"],
    );
  });
}

for (const mode of ["guarded", "explicit", "prune"] as const) {
  test(`${mode} close keeps a late popup registered across retries`, async () => {
    const { sm, fakeCdp, runtime } = setup();
    const space = sm.createAgentSpace("late-popup");
    sm.use(space.id);
    const { targetId } = await runtime.handle("createTab");
    const { send } = fakeCdp;
    fakeCdp.send = async (method, ...args) => {
      const result = await send(method, ...args);
      if (method === "Target.closeTarget") {
        fakeCdp.targets.push({
          targetId: "late-popup",
          title: "",
          url: "https://example.test/work",
          type: "page",
          openerId: targetId,
        });
      }
      return result;
    };
    const guarded = (targetIds: string[]) =>
      runtime.handle("closeTaskSpaceIfUnchanged", {
        spaceId: space.id,
        targetIds,
        blankTargetIds: [],
      });
    if (mode === "guarded") {
      assert.deepEqual(await guarded([targetId]), { closed: false });
    } else if (mode === "explicit") {
      await assert.rejects(
        () => runtime.handle("closeTaskSpace"),
        /could not be closed/,
      );
    } else {
      sm.use(1);
      assert.equal(
        await runtime.closeSpace(space.id, () => true, "idle"),
        false,
      );
      sm.use(space.id);
    }
    assert.deepEqual(await guarded([]), { closed: false });
    assert.deepEqual(fakeCdp.closedTargets, [targetId]);
    assert.deepEqual(sm.get(space.id)?.targetIds, ["late-popup"]);
  });
}

test("sendCDPMessage forwards when agent controls space", async () => {
  const { sm, fakeCdp, runtime } = setup();
  const a = sm.createAgentSpace("cdp");
  sm.use(a.id);

  const ack = await runtime.handle("sendCDPMessage", {
    payload: JSON.stringify({
      id: 1,
      method: "Runtime.evaluate",
      params: { expression: "1" },
      sessionId: "s1",
    }),
  });
  assert.deepEqual(ack, { ok: true });
  assert.equal(fakeCdp.rawSent.length, 1);
  assert.equal((fakeCdp.rawSent[0] as any).method, "Runtime.evaluate");
});

test("sendCDPMessage page domain blocked under user control emits cdp.sendError", async () => {
  const { sm, fakeCdp, runtime } = setup();
  sm.use(1);

  const events: any[] = [];
  runtime.onEvent((ev) => events.push(ev));

  const ack = await runtime.handle("sendCDPMessage", {
    payload: JSON.stringify({
      id: 2,
      method: "Page.navigate",
      params: { url: "https://evil" },
      sessionId: "s1",
    }),
  });
  assert.deepEqual(ack, { ok: true });
  assert.equal(fakeCdp.rawSent.length, 0);
  assert.equal(events.length, 1);
  assert.equal(events[0].event, "cdp.sendError");
  assert.equal(events[0].params.error_code, "EGO_TASK_SPACE_USER_IN_CONTROL");
});

test("sendCDPMessage allows Target.* under user control", async () => {
  const { sm, fakeCdp, runtime } = setup();
  sm.use(1);

  await runtime.handle("sendCDPMessage", {
    payload: JSON.stringify({
      id: 3,
      method: "Target.getTargets",
      params: {},
    }),
  });
  assert.equal(fakeCdp.rawSent.length, 1);
  assert.equal((fakeCdp.rawSent[0] as any).method, "Target.getTargets");
});

test("attachCdpForwarding pushes cdp.message events", async () => {
  const { fakeCdp, runtime } = setup();
  const events: any[] = [];
  runtime.onEvent((ev) => events.push(ev));
  runtime.attachCdpForwarding();

  fakeCdp.deliverMessage({ id: 9, result: { value: 1 } });
  assert.equal(events.length, 1);
  assert.equal(events[0].event, "cdp.message");
  assert.equal(JSON.parse(events[0].params.payload).result.value, 1);
});

test("handle accepts ego. prefix methods", async () => {
  const { sm, runtime } = setup();
  const a = sm.createAgentSpace("prefixed");
  sm.use(a.id);
  const result = await runtime.handle("ego.listTabs", {});
  assert.deepEqual(result.tabs, []);
});
