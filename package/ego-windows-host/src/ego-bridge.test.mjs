import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createEgoBridge } from "../dist/src/ego-bridge.js";
import {
  CdpCommandError,
  CdpDispatchError,
} from "../dist/src/cdp-connection.js";
import { TaskSpaceRegistry } from "../dist/src/task-spaces.js";

function fakeConnection(handler = async () => ({})) {
  const connection = {
    requests: [],
    sentRaw: [],
    handlers: new Set(),
    async request(method, params = {}, sessionId = undefined) {
      connection.requests.push({ method, params, sessionId });
      return handler(method, params, sessionId, connection.emit);
    },
    sendRaw(payload) {
      connection.sentRaw.push(payload);
    },
    onMessage(listener) {
      connection.handlers.add(listener);
      return () => connection.handlers.delete(listener);
    },
    emit(raw) {
      for (const listener of [...connection.handlers]) {
        listener(raw);
      }
    },
    close() {},
  };
  return connection;
}

let targetCounter = 0;
function hostHandler(targets = []) {
  const sessions = new Map();
  return async (method, params, sessionId, emit) => {
    if (method === "Target.getTargets") {
      return { targetInfos: targets };
    }
    if (method === "Target.getTargetInfo") {
      const targetInfo = targets.find(
        (target) => target.targetId === params.targetId,
      );
      if (!targetInfo) throw new Error("No target with given id found");
      return { targetInfo };
    }
    if (method === "Target.createTarget") {
      const targetId = `target-${++targetCounter}`;
      targets.push({ targetId, type: "page", url: params.url, title: "" });
      return { targetId };
    }
    if (method === "Target.closeTarget") {
      const index = targets.findIndex((t) => t.targetId === params.targetId);
      if (index >= 0) targets.splice(index, 1);
      return { success: index >= 0 };
    }
    if (method === "Target.attachToTarget") {
      const sessionId = `host-${params.targetId}`;
      sessions.set(sessionId, params.targetId);
      return { sessionId };
    }
    if (method === "Page.getFrameTree") {
      return { frameTree: { frame: { id: sessions.get(sessionId) } } };
    }
    if (method === "Page.createIsolatedWorld") {
      assert.equal(params.frameId, sessions.get(sessionId));
      return { executionContextId: 1 };
    }
    if (method === "DOM.getDocument") {
      assert.deepEqual(params, { depth: 2, pierce: true });
      const target = targets.find(
        (t) => t.targetId === sessions.get(sessionId),
      );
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
      method === "Runtime.evaluate" &&
      params.expression?.startsWith("debugger;")
    ) {
      emit(
        JSON.stringify({
          sessionId,
          method: "Debugger.scriptParsed",
          params: {
            executionContextId: 1,
            scriptId: "guard-script",
            url: params.expression.split("sourceURL=")[1],
          },
        }),
      );
      emit(
        JSON.stringify({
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
        }),
      );
      return {};
    }
    if (method === "Debugger.evaluateOnCallFrame") {
      assert.equal(params.callFrameId, "guard-frame");
      assert.match(
        params.expression,
        /location.href === "about:blank"[\s\S]*window.close\(\), window.closed/,
      );
      const index = targets.findIndex(
        (t) => t.targetId === sessions.get(sessionId),
      );
      const closed =
        index !== -1 &&
        targets[index].url === "about:blank" &&
        !(targets[index].title && params.expression.includes("hasChildNodes"));
      if (closed) targets.splice(index, 1);
      return { result: { value: closed } };
    }
    if (method === "Target.detachFromTarget") {
      sessions.delete(params.sessionId);
      return {};
    }
    if (method === "Accessibility.getFullAXTree") {
      return {
        nodes: [
          {
            nodeId: "1",
            role: { value: "RootWebArea" },
            name: { value: "Page" },
            backendDOMNodeId: 1,
            childIds: ["2"],
          },
          {
            nodeId: "2",
            role: { value: "button" },
            name: { value: "Go" },
            backendDOMNodeId: 2,
            childIds: [],
          },
        ],
      };
    }
    return {};
  };
}

async function withBridge(run, shared = false) {
  const dir = await mkdtemp(join(tmpdir(), "ego-host-bridge-"));
  try {
    const targets = [];
    const hostConnection = fakeConnection(hostHandler(targets));
    const agentConnection = fakeConnection();
    const registry = new TaskSpaceRegistry(dir, undefined, shared);
    const ego = createEgoBridge({
      hostConnection,
      agentConnection,
      registry,
      browserVersion: "FakeBrowser/1.0 (ego-windows-host)",
    });
    await run({ ego, registry, hostConnection, agentConnection, targets });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function selectFreshSpace(ego, name = "research") {
  const created = await ego.createTaskSpace(name);
  await ego.useTaskSpace(created.id);
  return created;
}

test("parallel CLIs cannot close a handed-off space from stale registry state", async () => {
  await withBridge(async ({ ego, registry, hostConnection, targets }) => {
    const { id } = await selectFreshSpace(ego);
    const peer = createEgoBridge({
      registry: new TaskSpaceRegistry(registry.stateDir, undefined, true),
      hostConnection,
      agentConnection: fakeConnection(),
    });

    await peer.handOffTaskSpace();
    assert.equal(
      (await ego.closeTaskSpace()).error_code,
      "EGO_TASK_SPACE_USER_IN_CONTROL",
    );
    assert.equal(targets.length, 1);
    assert.equal(
      new TaskSpaceRegistry(registry.stateDir).get(id).ownership,
      "agentDelegatedToUser",
    );
  }, true);
});

test("parallel CLI creation invalidates a guarded close without changing the local selection", async () => {
  await withBridge(async ({ ego, registry, hostConnection, targets }) => {
    const { id } = await selectFreshSpace(ego);
    const peer = createEgoBridge({
      registry: new TaskSpaceRegistry(registry.stateDir, undefined, true),
      hostConnection,
      agentConnection: fakeConnection(),
    });
    const before = registry.get(id).targetIds.slice();
    await peer.createTab("https://example.test/");
    await selectFreshSpace(peer, "different CLI's selection");

    assert.deepEqual(
      await ego.closeTaskSpaceIfUnchanged({
        spaceId: id,
        targetIds: before,
        blankTargetIds: [],
      }),
      { closed: false },
    );
    assert.equal((await ego.listTabs()).tabs.length, 2);
    assert.equal(targets.length, 3);
  }, true);
});

test("shared raw CDP reports a dispatch failure when no callback is installed", async () => {
  await withBridge(async ({ ego }) => {
    const request = JSON.stringify({ id: 1, method: "Target.getTargets" });
    await assert.rejects(
      async () => ego.sendCDPMessage(request),
      (error) => error?.error_code === "EGO_TASK_SPACE_NOT_SELECTED",
    );
    await selectFreshSpace(ego);
    await ego.sendCDPMessage(request);
    await assert.rejects(
      async () => ego.sendCDPMessage(request),
      (error) => error?.error_code === "EGO_INVALID_ARGUMENT",
    );
  }, true);
});

test("a pending Windows tab creation does not hold the lease across handoff", async () => {
  await withBridge(
    async ({ ego, registry, hostConnection, agentConnection, targets }) => {
      const { id } = await selectFreshSpace(ego);
      const peer = createEgoBridge({
        registry: new TaskSpaceRegistry(registry.stateDir, undefined, true),
        hostConnection,
        agentConnection,
      });
      const request = hostConnection.request;
      let started;
      let release;
      const creationSent = new Promise((resolve) => {
        started = resolve;
      });
      const wait = new Promise((resolve) => {
        release = resolve;
      });
      hostConnection.request = async (...args) => {
        if (args[0] === "Target.createTarget") {
          started();
          await wait;
        }
        return request(...args);
      };
      const opening = ego.createTab("https://example.test/");
      try {
        await creationSent;
        await peer.handOffTaskSpace();
        assert.equal(
          (await peer.listTaskSpaces()).taskSpaces[0].ownership,
          "agentDelegatedToUser",
        );
      } finally {
        release();
        await opening;
      }
      assert.equal(targets.length, 2);
      assert.equal(
        new TaskSpaceRegistry(registry.stateDir).get(id).targetIds.length,
        2,
      );
    },
    true,
  );
});

for (const guarded of [false, true]) {
  test(`pending raw CDP creation defers ${guarded ? "guarded" : "explicit"} close until retry`, async () => {
    await withBridge(
      async ({ ego, registry, hostConnection, agentConnection, targets }) => {
        const { id } = await selectFreshSpace(ego);
        const [original] = registry.get(id).targetIds;
        const close = (targetIds) =>
          guarded
            ? ego.closeTaskSpaceIfUnchanged({
                spaceId: id,
                targetIds,
                blankTargetIds: [],
              })
            : ego.closeTaskSpace();

        ego.sendCDPMessage(
          JSON.stringify({
            id: 0,
            method: "Target.createTarget",
            params: { url: "about:blank" },
          }),
        );
        const deferred = await close([original]);
        if (guarded) assert.deepEqual(deferred, { closed: false });
        else assert.match(deferred.error, /could not be closed/);
        assert.equal(
          hostConnection.requests.some(
            ({ method }) => method === "Target.closeTarget",
          ),
          false,
        );
        assert.deepEqual(registry.get(id).targetIds, [original]);

        targets.push({
          targetId: "raw-result",
          type: "page",
          url: "about:blank",
          title: "",
        });
        agentConnection.emit(
          JSON.stringify({ id: 0, result: { targetId: "raw-result" } }),
        );
        assert.deepEqual(
          await close([original, "raw-result"]),
          guarded ? { closed: true } : {},
        );
        assert.equal(registry.get(id), undefined);
        assert.deepEqual(targets, []);
      },
    );
  });
}

test("a session-not-found reply without a session ID settles only the matching creation", async () => {
  await withBridge(async ({ ego, registry, agentConnection, targets }) => {
    const first = await selectFreshSpace(ego, "first");
    const [original] = registry.get(first.id).targetIds;
    const send = (sessionId) =>
      ego.sendCDPMessage(
        JSON.stringify({
          id: 7,
          sessionId,
          method: "Target.createTarget",
          params: { url: "about:blank" },
        }),
      );
    send("first-session");
    const second = await selectFreshSpace(ego, "second");
    const [other] = registry.get(second.id).targetIds;
    send("second-session");
    const [firstRequest, secondRequest] = agentConnection.sentRaw.map(
      JSON.parse,
    );
    assert.notEqual(firstRequest.id, secondRequest.id);
    const forwarded = [];
    ego.onCDPMessage = (raw) => forwarded.push(JSON.parse(raw));
    agentConnection.emit(
      JSON.stringify({
        id: secondRequest.id,
        error: { code: -32001, message: "Session with given id not found." },
      }),
    );
    assert.equal((await ego.listTabs()).verifiedScope, true);
    assert.equal(forwarded[0].id, 7);
    assert.equal(forwarded[0].sessionId, "second-session");
    await ego.useTaskSpace(first.id);
    assert.match((await ego.closeTaskSpace()).error, /could not be closed/);
    targets.push({
      targetId: "first-result",
      type: "page",
      url: "about:blank",
    });
    agentConnection.emit(
      JSON.stringify({
        id: firstRequest.id,
        sessionId: "first-session",
        result: { targetId: "first-result" },
      }),
    );
    assert.deepEqual(registry.get(first.id).targetIds, [
      original,
      "first-result",
    ]);
    assert.deepEqual(registry.get(second.id).targetIds, [other]);
    assert.deepEqual(await ego.closeTaskSpace(), {});
  });
});

test("direct tab creation protects the space until every creation settles", async () => {
  await withBridge(async ({ ego, registry, hostConnection }) => {
    const { id } = await selectFreshSpace(ego);
    const request = hostConnection.request;
    const resume = [];
    hostConnection.request = async (method, ...args) => {
      if (method === "Target.createTarget") {
        await new Promise((resolve) => resume.push(resolve));
      }
      return request(method, ...args);
    };
    const first = ego.createTab();
    const second = ego.createTab();
    assert.equal(resume.length, 2);
    const assertDeferred = async () => {
      assert.deepEqual(
        await ego.closeTaskSpaceIfUnchanged({
          spaceId: id,
          targetIds: [...registry.get(id).targetIds],
          blankTargetIds: [],
        }),
        { closed: false },
      );
      assert.match((await ego.closeTaskSpace()).error, /could not be closed/);
      assert.equal(
        hostConnection.requests.some(
          ({ method }) => method === "Target.closeTarget",
        ),
        false,
      );
    };
    await assertDeferred();
    resume[0]();
    await first;
    await assertDeferred();
    resume[1]();
    await second;
    assert.deepEqual(await ego.closeTaskSpace(), {});
    assert.equal(registry.get(id), undefined);
  });
});

test("guarded finish checks a late anchor before closing an earlier work tab", async () => {
  await withBridge(async ({ ego, registry, hostConnection }) => {
    const { id } = await selectFreshSpace(ego);
    const [work] = registry.get(id).targetIds;
    const { targetId: anchor } = await ego.createTab();
    const request = hostConnection.request;
    hostConnection.request = async (method, ...args) =>
      method === "Target.getTargetInfo" && args[0].targetId === anchor
        ? {
            targetInfo: {
              targetId: anchor,
              url: "https://example.test/unsaved",
            },
          }
        : request(method, ...args);
    assert.deepEqual(
      await ego.closeTaskSpaceIfUnchanged({
        spaceId: id,
        targetIds: [work, anchor],
        blankTargetIds: [anchor],
      }),
      { closed: false },
    );
    assert.deepEqual(registry.get(id).targetIds, [work, anchor]);
  });
});

test("guarded finish checks all remaining anchors before closing a work tab", async () => {
  await withBridge(async ({ ego, registry, hostConnection, targets }) => {
    const { id } = await selectFreshSpace(ego);
    const [seed] = registry.get(id).targetIds;
    const { targetId: work } = await ego.createTab("https://example.test/work");
    const { targetId: first } = await ego.createTab();
    const { targetId: second } = await ego.createTab();
    const request = hostConnection.request;
    hostConnection.request = async (method, ...args) => {
      if (method === "Target.getTargetInfo" && args[0].targetId === second) {
        targets.find((tab) => tab.targetId === first).url =
          "https://example.test/unsaved";
      }
      return request(method, ...args);
    };
    assert.deepEqual(
      await ego.closeTaskSpaceIfUnchanged({
        spaceId: id,
        targetIds: [work, seed, first, second],
        blankTargetIds: [first, second],
      }),
      { closed: false },
    );
    assert.equal(
      hostConnection.requests.some(
        ({ method }) => method === "Target.closeTarget",
      ),
      false,
    );
  });
});

test("a hung blank-tab check yields the registry before a peer handoff times out", async () => {
  await withBridge(
    async ({ ego, registry, hostConnection, agentConnection, targets }) => {
      const { id } = await selectFreshSpace(ego);
      const [anchor] = registry.get(id).targetIds;
      const peer = createEgoBridge({
        registry: new TaskSpaceRegistry(registry.stateDir, undefined, true),
        hostConnection,
        agentConnection,
      });
      const request = hostConnection.request;
      let checking;
      const started = new Promise((resolve) => {
        checking = resolve;
      });
      hostConnection.request = async (method, ...args) => {
        if (method !== "Page.getFrameTree") return request(method, ...args);
        const timeout = args[2];
        checking(timeout);
        await new Promise((resolve) => setTimeout(resolve, timeout));
        throw new Error("Page.getFrameTree timed out");
      };
      const close = ego.closeTaskSpaceIfUnchanged({
        spaceId: id,
        targetIds: [anchor],
        blankTargetIds: [anchor],
      });
      const requestTimeout = await started;
      assert.ok(requestTimeout > 0 && requestTimeout <= 500);
      await peer.handOffTaskSpace();
      assert.deepEqual(await close, { closed: false });
      assert.equal(targets.length, 1);
      assert.equal(
        new TaskSpaceRegistry(registry.stateDir).get(id).ownership,
        "agentDelegatedToUser",
      );
    },
    true,
  );
});

test("guarded finish rechecks a blank anchor after a stale inventory reply", async () => {
  await withBridge(async ({ ego, hostConnection, registry, targets }) => {
    const { id } = await selectFreshSpace(ego);
    const [anchor] = registry.get(id).targetIds;
    const request = hostConnection.request;
    let inventories = 0;
    hostConnection.request = async (method, ...args) => {
      const reply = await request(method, ...args);
      if (method === "Target.getTargets" && ++inventories === 2) {
        const stale = reply.targetInfos.map((tab) => ({ ...tab }));
        targets.find((tab) => tab.targetId === anchor).url =
          "https://example.test/unsaved";
        return { targetInfos: stale };
      }
      return reply;
    };
    assert.deepEqual(
      await ego.closeTaskSpaceIfUnchanged({
        spaceId: id,
        targetIds: [anchor],
        blankTargetIds: [anchor],
      }),
      { closed: false },
    );
    assert.equal(
      hostConnection.requests.some(
        ({ method }) => method === "Target.closeTarget",
      ),
      false,
    );
  });
});

test("guarded finish cannot close an anchor after a stale direct URL reply", async () => {
  await withBridge(async ({ ego, hostConnection, registry, targets }) => {
    const { id } = await selectFreshSpace(ego);
    const [anchor] = registry.get(id).targetIds;
    const request = hostConnection.request;
    let directReads = 0;
    hostConnection.request = async (method, ...args) => {
      const reply = await request(method, ...args);
      if (method === "Target.getTargetInfo" && ++directReads === 2) {
        const stale = { ...reply.targetInfo };
        targets[0].url = "https://example.test/unsaved";
        return { targetInfo: stale };
      }
      return reply;
    };
    assert.deepEqual(
      await ego.closeTaskSpaceIfUnchanged({
        spaceId: id,
        targetIds: [anchor],
        blankTargetIds: [anchor],
      }),
      { closed: false },
    );
    assert.equal(targets[0].url, "https://example.test/unsaved");
    assert.deepEqual(registry.get(id).targetIds, [anchor]);
  });
});

for (const content of [
  "light DOM",
  "closed shadow DOM",
  "late closed shadow DOM",
]) {
  test(`guarded finish preserves about:blank with ${content}`, async () => {
    await withBridge(async ({ ego, registry, targets, hostConnection }) => {
      const { id } = await selectFreshSpace(ego);
      const [anchor] = registry.get(id).targetIds;
      if (content === "light DOM") targets[0].title = "unsaved draft";
      else if (content === "closed shadow DOM") targets[0].closedShadow = true;
      else {
        const { request } = hostConnection;
        hostConnection.request = async (method, params, sessionId) => {
          if (
            method === "Runtime.evaluate" &&
            params?.expression?.startsWith("debugger;")
          ) {
            targets[0].closedShadow = true;
          }
          const result = await request(method, params, sessionId);
          if (
            method === "DOM.getDocument" &&
            !hostConnection.requests.some(
              ({ method }) => method === "Debugger.enable",
            )
          ) {
            targets[0].closedShadow = true;
          }
          return result;
        };
      }
      assert.deepEqual(
        await ego.closeTaskSpaceIfUnchanged({
          spaceId: id,
          targetIds: [anchor],
          blankTargetIds: [anchor],
        }),
        { closed: false },
      );
      assert.deepEqual(registry.get(id).targetIds, [anchor]);
      assert.equal(targets[0].targetId, anchor);
    });
  });
}

test("malformed finish guards cannot close tabs or remove an empty space", async () => {
  await withBridge(async ({ ego, hostConnection, registry }) => {
    const { id } = await selectFreshSpace(ego);
    const targetIds = registry.get(id).targetIds;
    for (const blankTargetIds of [undefined, null, ""]) {
      assert.deepEqual(
        await ego.closeTaskSpaceIfUnchanged({
          spaceId: id,
          targetIds,
          blankTargetIds,
        }),
        { closed: false },
      );
    }
    registry.untrackTarget(targetIds[0]);
    assert.deepEqual(
      await ego.closeTaskSpaceIfUnchanged({ spaceId: id, blankTargetIds: [] }),
      { closed: false },
    );
    assert.ok(registry.get(id));
    assert.equal(
      hostConnection.requests.some(
        ({ method }) => method === "Target.closeTarget",
      ),
      false,
    );
  });
});

test("reuse of an outstanding raw creation request ID does not move its scope", async () => {
  await withBridge(async ({ ego, registry, agentConnection, targets }) => {
    const first = await selectFreshSpace(ego, "first");
    const second = await ego.createTaskSpace("second");
    const request = '{"id":7,"method":"Target.createTarget"}';
    const otherCommand = '{"id":7,"method":"Target.getTargets"}';
    ego.sendCDPMessage(otherCommand);
    assert.throws(
      () => ego.sendCDPMessage(request),
      /request ID is already in use/,
    );
    agentConnection.emit('{"id":7,"result":{"targetInfos":[]}}');
    ego.sendCDPMessage(request);
    await ego.useTaskSpace(second.id);
    assert.throws(
      () => ego.sendCDPMessage(request),
      /request ID is already in use/,
    );
    assert.throws(
      () => ego.sendCDPMessage(otherCommand),
      /request ID is already in use/,
    );
    assert.equal(agentConnection.sentRaw.length, 2);
    assert.equal((await ego.listTabs()).verifiedScope, true);
    await ego.useTaskSpace(first.id);
    assert.equal((await ego.listTabs()).verifiedScope, false);
    targets.push({ targetId: "result", type: "page", url: "about:blank" });
    agentConnection.emit('{"id":7,"result":{"targetId":"result"}}');
    assert.equal((await ego.listTabs()).verifiedScope, true);
    assert.ok(registry.get(first.id).targetIds.includes("result"));
    assert.ok(!registry.get(second.id).targetIds.includes("result"));
  });
});

test("a synchronous send failure does not leave a pending raw creation", async () => {
  await withBridge(async ({ ego, registry, agentConnection }) => {
    const { id } = await selectFreshSpace(ego);
    agentConnection.sendRaw = () => {
      throw new Error("transport closed");
    };
    assert.throws(
      () =>
        ego.sendCDPMessage(
          JSON.stringify({ id: 1, method: "Target.createTarget" }),
        ),
      /transport closed/,
    );
    assert.deepEqual(await ego.closeTaskSpace(), {});
    assert.equal(registry.get(id), undefined);
  });
});

test("createTaskSpace returns the shape the runtime normalizes", async () => {
  await withBridge(async ({ ego }) => {
    const created = await ego.createTaskSpace("research");
    assert.equal(typeof created.id, "number");
    assert.equal(created.name, "research");
    assert.equal(created.ownership, "agent");
    assert.equal(created.taskId, String(created.id));
  });
});

test("createTaskSpace opens an initial blank tab for the session", async () => {
  await withBridge(async ({ ego, registry }) => {
    const created = await ego.createTaskSpace("research");
    const space = registry.get(created.id);
    assert.equal(space.targetIds.length, 1);
    assert.equal(space.activeTargetId, space.targetIds[0]);
  });
});

test("createTaskSpace rejects an empty name with EGO_INVALID_ARGUMENT", async () => {
  await withBridge(async ({ ego }) => {
    const result = await ego.createTaskSpace("");
    assert.equal(result.error_code, "EGO_INVALID_ARGUMENT");
  });
});

test("listTaskSpaces wraps spaces in { taskSpaces }", async () => {
  await withBridge(async ({ ego }) => {
    await ego.createTaskSpace("research");
    const result = await ego.listTaskSpaces();
    assert.equal(result.taskSpaces.length, 1);
    assert.equal(result.taskSpaces[0].name, "research");
  });
});

test("useTaskSpace resolves not-found for unknown ids", async () => {
  await withBridge(async ({ ego }) => {
    const result = await ego.useTaskSpace(42);
    assert.equal(result.error_code, "EGO_TASK_SPACE_NOT_FOUND");
  });
});

test("listTabs scopes tabs to the selected space", async () => {
  await withBridge(async ({ ego, targets }) => {
    await selectFreshSpace(ego, "research");
    targets.push({
      targetId: "other-tab",
      type: "page",
      url: "https://outside.example",
      title: "outside",
    });
    const { tabs } = await ego.listTabs();
    assert.equal(tabs.length, 1);
    assert.notEqual(tabs[0].targetId, "other-tab");
    assert.equal(tabs[0].active, true);
  });
});

test("listTabs without a selected space resolves EGO_TASK_SPACE_NOT_SELECTED", async () => {
  await withBridge(async ({ ego }) => {
    const result = await ego.listTabs();
    assert.equal(result.error_code, "EGO_TASK_SPACE_NOT_SELECTED");
  });
});

test("a partial inventory cannot erase a tracked tab that reappears", async () => {
  await withBridge(async ({ ego, hostConnection, registry, targets }) => {
    const space = await selectFreshSpace(ego);
    const { targetId } = await ego.createTab(
      "https://example.test/temporary-omission",
    );
    const request = hostConnection.request.bind(hostConnection);
    let hide = true;
    hostConnection.request = async (method, ...args) => {
      const result = await request(method, ...args);
      if (hide && method === "Target.getTargets") {
        return {
          targetInfos: result.targetInfos.filter(
            (target) => target.targetId !== targetId,
          ),
        };
      }
      return result;
    };

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const partial = await ego.listTabs();
      assert.equal(partial.verifiedScope, false);
      assert.equal(partial.tabs.length, 1);
      assert.ok(registry.get(space.id).targetIds.includes(targetId));
    }
    hide = false;
    const complete = await ego.listTabs();
    assert.equal(complete.verifiedScope, true);
    assert.ok(complete.tabs.some((tab) => tab.targetId === targetId));

    targets.splice(
      targets.findIndex((tab) => tab.targetId === targetId),
      1,
    );
    const closed = await ego.listTabs();
    assert.equal(closed.verifiedScope, true);
    assert.ok(!registry.get(space.id).targetIds.includes(targetId));
  });
});

test("listTabs is unverified while ego.createTab is outstanding", async () => {
  await withBridge(async ({ ego, registry, hostConnection }) => {
    const { id } = await selectFreshSpace(ego);
    const [original] = registry.get(id).targetIds;

    const request = hostConnection.request;
    const resume = [];
    hostConnection.request = async (method, ...args) => {
      if (method === "Target.createTarget") {
        await new Promise((resolve) => resume.push(resolve));
      }
      return request(method, ...args);
    };

    const pending = ego.createTab("https://example.com");
    assert.equal(resume.length, 1, "createTab awaits its host reply");

    const unverified = await ego.listTabs();
    assert.equal(unverified.verifiedScope, false);
    assert.deepEqual(
      unverified.tabs.map((tab) => tab.targetId),
      [original],
    );

    resume[0]();
    await pending;

    const space = registry.get(id);
    assert.equal(space.targetIds.length, 2);
    assert.ok(space.targetIds.includes(original));

    const verified = await ego.listTabs();
    assert.equal(verified.verifiedScope, true);
    assert.equal(verified.tabs.length, 2);
    assert.ok(verified.tabs.some((tab) => tab.targetId !== original));
  });
});

test("listTabs is unverified while a raw Target.createTarget is outstanding", async () => {
  await withBridge(async ({ ego, registry, agentConnection, targets }) => {
    const { id } = await selectFreshSpace(ego);
    const [original] = registry.get(id).targetIds;

    ego.sendCDPMessage(
      JSON.stringify({
        id: 17,
        method: "Target.createTarget",
        params: { url: "about:blank" },
      }),
    );

    // No reply has landed yet: not verified, and no timer clears it.
    const unverified = await ego.listTabs();
    assert.equal(unverified.verifiedScope, false);
    assert.deepEqual(
      unverified.tabs.map((tab) => tab.targetId),
      [original],
    );

    agentConnection.emit('{"id":17,"result":{"targetId":"raw-sniffed-tab"}}');
    targets.push({
      targetId: "raw-sniffed-tab",
      type: "page",
      url: "about:blank",
      title: "",
    });

    const verified = await ego.listTabs();
    assert.equal(verified.verifiedScope, true);
    assert.equal(verified.tabs.length, 2);
    assert.deepEqual(
      verified.tabs.map((tab) => tab.targetId).sort(),
      [original, "raw-sniffed-tab"].sort(),
    );
    assert.equal(registry.get(id).activeTargetId, "raw-sniffed-tab");
  });
});

test("an outstanding create only unverifies its own space", async () => {
  await withBridge(async ({ ego, registry, hostConnection }) => {
    const first = await selectFreshSpace(ego, "first");
    const [firstTab] = registry.get(first.id).targetIds;
    const second = await ego.createTaskSpace("second");
    await ego.useTaskSpace(second.id);

    const request = hostConnection.request;
    const resume = [];
    hostConnection.request = async (method, ...args) => {
      if (method === "Target.createTarget") {
        await new Promise((resolve) => resume.push(resolve));
      }
      return request(method, ...args);
    };
    const pending = ego.createTab(); // outstanding in "second"

    await ego.useTaskSpace(first.id);
    const unaffected = await ego.listTabs();
    assert.equal(unaffected.verifiedScope, true);
    assert.deepEqual(
      unaffected.tabs.map((tab) => tab.targetId),
      [firstTab],
    );

    await ego.useTaskSpace(second.id);
    assert.equal((await ego.listTabs()).verifiedScope, false);

    resume[0]();
    await pending;
    assert.equal((await ego.listTabs()).verifiedScope, true);
  });
});

for (const definite of [true, false]) {
  test(`a ${definite ? "rejected" : "timed-out"} creation keeps the correct inventory status`, async () => {
    await withBridge(async ({ ego, hostConnection, registry }) => {
      const { id } = await selectFreshSpace(ego);
      const request = hostConnection.request;
      hostConnection.request = async (method, ...args) => {
        if (method === "Target.createTarget") {
          throw definite
            ? new CdpCommandError("creation rejected")
            : new Error("creation timed out");
        }
        return request(method, ...args);
      };
      await assert.rejects(
        () => ego.createTab(),
        /creation (rejected|timed out)/,
      );
      assert.equal((await ego.listTabs()).verifiedScope, definite);
      if (!definite) {
        assert.match((await ego.closeTaskSpace()).error, /could not be closed/);
        assert.equal(registry.get(id).targetIds.length, 1);
      }
    });
  });
}

for (const rejected of [false, true]) {
  test(`an exact late ${rejected ? "rejection" : "result"} unblocks only its own creation`, async () => {
    await withBridge(async ({ ego, hostConnection, registry, targets }) => {
      const { id } = await selectFreshSpace(ego);
      const request = hostConnection.request;
      const settle = [];
      hostConnection.request = async (method, ...args) => {
        if (method === "Target.createTarget") {
          settle.push(args[3]);
          throw new Error("creation timed out");
        }
        return request(method, ...args);
      };
      await assert.rejects(() => ego.createTab(), /timed out/);
      await assert.rejects(() => ego.createTab(), /timed out/);
      assert.equal((await ego.listTabs()).verifiedScope, false);
      settle[0]({ error: new CdpCommandError("creation rejected") });
      assert.equal((await ego.listTabs()).verifiedScope, false);
      if (rejected) {
        settle[1]({ error: new CdpCommandError("creation rejected") });
      } else {
        targets.push({
          targetId: "late-target",
          type: "page",
          url: "about:blank",
        });
        settle[1]({ result: { targetId: "late-target" } });
        assert.ok(registry.get(id).targetIds.includes("late-target"));
      }
      assert.equal((await ego.listTabs()).verifiedScope, true);
    });
  });
}

test("a local failure before dispatch does not block a verified retry", async () => {
  await withBridge(async ({ ego, hostConnection }) => {
    await selectFreshSpace(ego);
    const request = hostConnection.request;
    hostConnection.request = async (method, ...args) => {
      if (method === "Target.createTarget") {
        throw new CdpDispatchError(method, new Error("not sent"));
      }
      return request(method, ...args);
    };
    await assert.rejects(() => ego.createTab(), { name: "CdpDispatchError" });
    assert.equal((await ego.listTabs()).verifiedScope, true);
  });
});

test("listTabs is unverified when a create starts during inventory", async () => {
  await withBridge(async ({ ego, hostConnection, agentConnection }) => {
    await selectFreshSpace(ego);
    const request = hostConnection.request;
    let resume;
    hostConnection.request = async (method, ...args) => {
      if (method === "Target.getTargets") {
        await new Promise((resolve) => (resume = resolve));
      }
      return request(method, ...args);
    };
    const inventory = ego.listTabs();
    ego.sendCDPMessage(
      JSON.stringify({ id: 21, method: "Target.createTarget" }),
    );
    resume();
    assert.equal((await inventory).verifiedScope, false);
    agentConnection.emit('{"id":21,"error":{"message":"creation rejected"}}');
    hostConnection.request = request;
    assert.equal((await ego.listTabs()).verifiedScope, true);
  });
});

test("createTab tracks and activates the new tab in the space", async () => {
  await withBridge(async ({ ego, registry }) => {
    const created = await selectFreshSpace(ego);
    const result = await ego.createTab("https://example.com");
    const space = registry.get(created.id);
    assert.ok(space.targetIds.includes(result.targetId));
    assert.equal(space.activeTargetId, result.targetId);
  });
});

for (const removeOriginal of [false, true]) {
  test(`createTab ${removeOriginal ? "does not reassign a tab after its space is removed" : "keeps the originating space when selection changes"}`, async () => {
    await withBridge(async ({ ego, registry, hostConnection }) => {
      const original = await selectFreshSpace(ego);
      const other = await ego.createTaskSpace("other");
      let resolveCreate;
      hostConnection.request = () =>
        new Promise((resolve) => {
          resolveCreate = resolve;
        });

      const pending = ego.createTab("https://example.com");
      if (removeOriginal) registry.remove(original.id);
      await ego.useTaskSpace(other.id);
      resolveCreate({ targetId: "delayed-tab" });
      await pending;

      assert.equal(
        registry.get(other.id).targetIds.includes("delayed-tab"),
        false,
      );
      if (!removeOriginal) {
        assert.equal(registry.get(original.id).activeTargetId, "delayed-tab");
        assert.ok(registry.get(original.id).targetIds.includes("delayed-tab"));
      }
    });
  });
}

test("sendCDPMessage forwards traffic verbatim for an agent-owned space", async () => {
  await withBridge(async ({ ego, agentConnection }) => {
    await selectFreshSpace(ego);
    const payload = '{"id":1,"method":"Runtime.evaluate","params":{}}';
    ego.sendCDPMessage(payload);
    assert.deepEqual(agentConnection.sentRaw, [payload]);
  });
});

test("sendCDPMessage without a space reports EGO_TASK_SPACE_NOT_SELECTED", async () => {
  await withBridge(async ({ ego, agentConnection }) => {
    const failures = [];
    ego.onSendCDPMessageError = (message, code) =>
      failures.push({ message, code });
    ego.sendCDPMessage('{"id":1,"method":"Runtime.evaluate"}');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(failures.length, 1);
    assert.equal(failures[0].code, "EGO_TASK_SPACE_NOT_SELECTED");
    assert.equal(agentConnection.sentRaw.length, 0, "nothing is forwarded");
  });
});

test("a handed-off space pauses commands with EGO_TASK_SPACE_USER_IN_CONTROL", async () => {
  await withBridge(async ({ ego, agentConnection }) => {
    await selectFreshSpace(ego);
    await ego.handOffTaskSpace();
    const failures = [];
    ego.onSendCDPMessageError = (message, code) =>
      failures.push({ message, code });
    ego.sendCDPMessage('{"id":1,"method":"Runtime.evaluate"}');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(failures[0].code, "EGO_TASK_SPACE_USER_IN_CONTROL");
    assert.equal(agentConnection.sentRaw.length, 0);

    await ego.takeOverTaskSpace();
    ego.sendCDPMessage('{"id":2,"method":"Runtime.evaluate"}');
    assert.equal(agentConnection.sentRaw.length, 1, "commands resume");
  });
});

test("snapshot rejects with the user-control code during a handoff", async () => {
  await withBridge(async ({ ego }) => {
    await selectFreshSpace(ego);
    await ego.handOffTaskSpace();
    await assert.rejects(ego.snapshot({ maxResultLength: 1 }), (error) => {
      assert.equal(error.error_code, "EGO_TASK_SPACE_USER_IN_CONTROL");
      return true;
    });
  });
});

test("claimTaskSpace returns ownership to the agent", async () => {
  await withBridge(async ({ ego }) => {
    const created = await selectFreshSpace(ego);
    await ego.handOffTaskSpace();
    const claimed = await ego.claimTaskSpace(created.id, created.name);
    assert.equal(claimed.ownership, "agent");
  });
});

test("snapshot renders the AX tree with refs from the active tab", async () => {
  await withBridge(async ({ ego }) => {
    await selectFreshSpace(ego);
    const result = await ego.snapshot();
    assert.match(result.content, /button "Go" \[@2\]/);
    assert.deepEqual(result.refs, [
      { backendNodeId: 2, role: "button", name: "Go" },
    ]);
  });
});

test("snapshot honors maxResultLength for the control probe", async () => {
  await withBridge(async ({ ego }) => {
    await selectFreshSpace(ego);
    const result = await ego.snapshot({ maxResultLength: 1 });
    assert.equal(result.content.length, 1);
  });
});

test("closeTaskSpace closes every tracked tab and removes the space", async () => {
  await withBridge(async ({ ego, registry, hostConnection }) => {
    const created = await selectFreshSpace(ego);
    await ego.createTab("https://example.com");
    await ego.closeTaskSpace();
    const closes = hostConnection.requests.filter(
      (request) => request.method === "Target.closeTarget",
    );
    assert.equal(closes.length, 2);
    assert.equal(registry.get(created.id), undefined);
  });
});

test("guarded finish refuses an anchor that is no longer blank", async () => {
  await withBridge(async ({ ego, registry, targets, hostConnection }) => {
    const space = await selectFreshSpace(ego);
    const [targetId] = registry.get(space.id).targetIds;
    targets.find((tab) => tab.targetId === targetId).url =
      "https://example.com/user";
    assert.deepEqual(
      await ego.closeTaskSpaceIfUnchanged({
        spaceId: space.id,
        targetIds: [targetId],
        blankTargetIds: [targetId],
      }),
      { closed: false },
    );
    assert.equal(
      hostConnection.requests.some(
        ({ method }) => method === "Target.closeTarget",
      ),
      false,
    );
    assert.ok(registry.get(space.id));
    targets.find((tab) => tab.targetId === targetId).url = "about:blank";
    assert.deepEqual(
      await ego.closeTaskSpaceIfUnchanged({
        spaceId: space.id,
        targetIds: [targetId],
        blankTargetIds: [targetId],
      }),
      { closed: true },
    );
    assert.equal(registry.get(space.id), undefined);
  });
});

for (const guarded of [true, false]) {
  test(`${guarded ? "guarded finish" : "explicit close"} keeps ownership when an acknowledged close is pending`, async () => {
    await withBridge(async ({ ego, registry, targets, hostConnection }) => {
      const space = await selectFreshSpace(ego);
      const [targetId] = registry.get(space.id).targetIds;
      const guard = {
        spaceId: space.id,
        targetIds: [targetId],
        blankTargetIds: [],
      };
      const close = () =>
        guarded ? ego.closeTaskSpaceIfUnchanged(guard) : ego.closeTaskSpace();
      const request = hostConnection.request;
      hostConnection.request = (method, ...args) =>
        method === "Target.closeTarget"
          ? Promise.resolve({ success: true })
          : request(method, ...args);
      const pending = await close();
      if (guarded) assert.deepEqual(pending, { closed: false });
      else assert.match(pending.error, /could not be closed/);
      assert.deepEqual(registry.get(space.id).targetIds, [targetId]);
      assert.equal(targets[0].targetId, targetId);
      hostConnection.request = request;
      if (guarded) {
        const empty = { ...guard, targetIds: [] };
        assert.deepEqual(await ego.closeTaskSpaceIfUnchanged(empty), {
          closed: false,
        });
        targets.length = 0; // Chromium finishes the original request late.
        assert.deepEqual(await ego.listTabs(), {
          tabs: [],
          verifiedScope: true,
        });
        await ego.handOffTaskSpace();
        assert.deepEqual(await ego.closeTaskSpaceIfUnchanged(empty), {
          closed: false,
        });
        await ego.takeOverTaskSpace();
        assert.deepEqual(
          await ego.closeTaskSpaceIfUnchanged({
            ...empty,
            blankTargetIds: [targetId],
          }),
          { closed: false },
        );
        assert.deepEqual(await ego.closeTaskSpaceIfUnchanged(empty), {
          closed: true,
        });
        assert.ok(
          !hostConnection.requests.some(
            ({ method }) => method === "Target.closeTarget",
          ),
        );
      } else {
        assert.deepEqual(await close(), {});
      }
      assert.equal(registry.get(space.id), undefined);
    });
  });
}

test("guarded finish does not close an anchor moved to another space during verification", async () => {
  await withBridge(async ({ ego, registry, hostConnection }) => {
    const space = await selectFreshSpace(ego);
    const other = await ego.createTaskSpace("other");
    const [targetId] = registry.get(space.id).targetIds;
    const request = hostConnection.request;
    hostConnection.request = async (method, ...args) => {
      const result = await request(method, ...args);
      if (method === "Target.getTargetInfo") {
        registry.untrackTarget(targetId);
        registry.trackTarget(targetId, other.id);
      }
      return result;
    };
    assert.deepEqual(
      await ego.closeTaskSpaceIfUnchanged({
        spaceId: space.id,
        targetIds: [targetId],
        blankTargetIds: [targetId],
      }),
      { closed: false },
    );
    assert.ok(registry.get(other.id).targetIds.includes(targetId));
    assert.ok(
      !hostConnection.requests.some(
        ({ method }) => method === "Target.closeTarget",
      ),
    );
  });
});

test("guarded finish does not close an anchor when another guarded tab moves", async () => {
  await withBridge(async ({ ego, registry, hostConnection }) => {
    const space = await selectFreshSpace(ego);
    const other = await ego.createTaskSpace("other");
    const [anchor] = registry.get(space.id).targetIds;
    const { targetId: moved } = await ego.createTab("https://a.example");
    const request = hostConnection.request;
    hostConnection.request = async (method, ...args) => {
      const result = await request(method, ...args);
      if (method === "Target.getTargetInfo" && args[0].targetId === anchor) {
        registry.untrackTarget(moved);
        registry.trackTarget(moved, other.id);
      }
      return result;
    };
    assert.deepEqual(
      await ego.closeTaskSpaceIfUnchanged({
        spaceId: space.id,
        targetIds: [anchor, moved],
        blankTargetIds: [anchor],
      }),
      { closed: false },
    );
    assert.deepEqual(registry.get(space.id).targetIds, [anchor]);
    assert.ok(registry.get(other.id).targetIds.includes(moved));
    assert.ok(
      !hostConnection.requests.some(
        ({ method }) => method === "Target.closeTarget",
      ),
    );
  });
});

test("explicit close stops on handoff and blocks retries until takeover", async () => {
  await withBridge(async ({ ego, registry, hostConnection }) => {
    const space = await selectFreshSpace(ego);
    const { targetId: remaining } = await ego.createTab("https://a.example");
    const request = hostConnection.request;
    hostConnection.request = async (method, ...args) => {
      const result = await request(method, ...args);
      if (method === "Target.closeTarget") await ego.handOffTaskSpace();
      return result;
    };
    assert.match((await ego.closeTaskSpace()).error, /could not be closed/);
    assert.equal(registry.get(space.id).ownership, "agentDelegatedToUser");
    assert.deepEqual(registry.get(space.id).targetIds, [remaining]);

    hostConnection.request = request;
    assert.equal(
      (await ego.closeTaskSpace()).error_code,
      "EGO_TASK_SPACE_USER_IN_CONTROL",
    );
    assert.deepEqual(registry.get(space.id).targetIds, [remaining]);
    assert.ok(
      !hostConnection.requests.some(
        ({ method, params }) =>
          method === "Target.closeTarget" && params.targetId === remaining,
      ),
    );

    await ego.takeOverTaskSpace();
    assert.deepEqual(await ego.closeTaskSpace(), {});
    assert.equal(registry.get(space.id), undefined);
  });
});

test("completeTaskSpace keeps the tabs and hands the space to the user", async () => {
  await withBridge(async ({ ego, registry, hostConnection }) => {
    const created = await selectFreshSpace(ego);
    await ego.completeTaskSpace();
    assert.equal(registry.get(created.id).ownership, "user");
    assert.equal(
      (await ego.handOffTaskSpace()).error_code,
      "EGO_TASK_SPACE_USER_IN_CONTROL",
    );
    assert.equal(
      (await ego.closeTaskSpace()).error_code,
      "EGO_TASK_SPACE_USER_IN_CONTROL",
    );
    assert.equal(
      (await ego.takeOverTaskSpace()).error_code,
      "EGO_TASK_SPACE_INACTIVE",
    );
    assert.equal(registry.get(created.id).ownership, "user");
    const closes = hostConnection.requests.filter(
      (request) => request.method === "Target.closeTarget",
    );
    assert.equal(closes.length, 0);
  });
});

test("a raw Target.createTarget through the bridge is tracked into the space", async () => {
  await withBridge(async ({ ego, registry, agentConnection }) => {
    const created = await selectFreshSpace(ego);
    ego.sendCDPMessage(
      '{"id":7,"method":"Target.createTarget","params":{"url":"about:blank"}}',
    );
    agentConnection.emit('{"id":7,"result":{"targetId":"raw-created-tab"}}');
    const space = registry.get(created.id);
    assert.ok(space.targetIds.includes("raw-created-tab"));
    assert.equal(space.activeTargetId, "raw-created-tab");
  });
});

for (const removeOriginal of [false, true]) {
  test(`raw Target.createTarget ${removeOriginal ? "does not reassign a tab after its space is removed" : "keeps the originating space and consumes its response"}`, async () => {
    await withBridge(async ({ ego, registry, agentConnection }) => {
      const original = await selectFreshSpace(ego);
      const other = await ego.createTaskSpace("other");
      ego.sendCDPMessage(
        '{"id":7,"method":"Target.createTarget","params":{"url":"about:blank"}}',
      );
      if (removeOriginal) registry.remove(original.id);
      await ego.useTaskSpace(other.id);
      agentConnection.emit('{"id":7,"result":{"targetId":"delayed-tab"}}');

      assert.equal(
        registry.get(other.id).targetIds.includes("delayed-tab"),
        false,
      );
      if (!removeOriginal) {
        assert.equal(registry.get(original.id).activeTargetId, "delayed-tab");
        assert.ok(registry.get(original.id).targetIds.includes("delayed-tab"));
      }
      agentConnection.emit(
        '{"id":7,"result":{"targetId":"duplicate-response"}}',
      );
      assert.equal(
        registry.get(other.id).targetIds.includes("duplicate-response"),
        false,
      );
      assert.equal(
        registry.get(original.id)?.targetIds.includes("duplicate-response") ??
          false,
        false,
      );
    });
  });
}

test("a raw Target.activateTarget updates the active tab", async () => {
  await withBridge(async ({ ego, registry }) => {
    const created = await selectFreshSpace(ego);
    const second = await ego.createTab("https://example.com");
    const first = registry.get(created.id).targetIds[0];
    assert.equal(registry.get(created.id).activeTargetId, second.targetId);
    ego.sendCDPMessage(
      `{"id":9,"method":"Target.activateTarget","params":{"targetId":${JSON.stringify(first)}}}`,
    );
    assert.equal(registry.get(created.id).activeTargetId, first);
  });
});

test("a raw reply reaches the caller even when tab bookkeeping fails", async () => {
  await withBridge(async ({ ego, registry, agentConnection }) => {
    await selectFreshSpace(ego);
    const seen = [];
    ego.onCDPMessage = (raw) => seen.push(raw);
    ego.sendCDPMessage('{"id":91,"method":"Target.createTarget"}');
    registry.trackTarget = () => {
      throw new Error("state write failed");
    };
    const reply = '{"id":91,"result":{"targetId":"created"}}';
    agentConnection.emit(reply);
    assert.deepEqual(seen, [reply]);
    assert.equal((await ego.listTabs()).verifiedScope, false);
    assert.doesNotThrow(() =>
      ego.sendCDPMessage('{"id":91,"method":"Target.getTargets"}'),
    );
  });
});

test("incoming CDP messages reach onCDPMessage verbatim", async () => {
  await withBridge(async ({ ego, agentConnection }) => {
    const seen = [];
    ego.onCDPMessage = (raw) => seen.push(raw);
    agentConnection.emit('{"method":"Page.loadEventFired","params":{}}');
    assert.equal(seen.length, 1);
    assert.match(seen[0], /loadEventFired/);
  });
});

test("getBrowserVersion reports no update so the notice stays silent", async () => {
  await withBridge(async ({ ego }) => {
    const version = await ego.getBrowserVersion();
    assert.equal(version.updateAvailable, false);
    assert.match(version.currentVersion, /ego-windows-host/);
  });
});

test("the bridge covers the rest of the v2 runtime's ego contract", async () => {
  await withBridge(async ({ ego }) => {
    const { profiles } = await ego.listProfiles();
    assert.deepEqual(profiles, [
      { id: "Default", name: "agent", isDefault: true },
    ]);
    await ego.setAgentTaskState("reading");
    await ego.animationHighlightMouseToPosition(10, 20);
  });
});

test("createTaskSpace removes an empty space only after Chromium rejects its seed", async () => {
  // registry.create() persists the space before the CDP call. If CDP rejects,
  // the space must be removed so subsequent listTaskSpaces does not surface it.
  const dir = await mkdtemp(join(tmpdir(), "ego-host-bridge-zombie-"));
  try {
    const cdpError = new CdpCommandError("Chromium rejected creation");
    const hostConnection = fakeConnection(async (method) => {
      if (method === "Target.createTarget") throw cdpError;
      return {};
    });
    const agentConnection = fakeConnection();
    const registry = new TaskSpaceRegistry(dir);
    const ego = createEgoBridge({ hostConnection, agentConnection, registry });

    await assert.rejects(
      () => ego.createTaskSpace("zombie-space"),
      (err) => err === cdpError,
    );

    assert.equal(
      registry.list().length,
      0,
      "zombie space must be removed after CDP failure",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a rejected seed cannot erase independent work added to the same space", async () => {
  await withBridge(async ({ ego, hostConnection, registry }) => {
    const request = hostConnection.request;
    let rejectSeed;
    hostConnection.request = (method, ...args) =>
      method === "Target.createTarget" && args[0].url === "about:blank"
        ? new Promise((_, reject) => {
            rejectSeed = reject;
          })
        : request(method, ...args);
    const pending = ego.createTaskSpace("slow seed");
    const [space] = registry.list();
    await ego.useTaskSpace(space.id);
    const { targetId } = await ego.createTab("https://example.test/work");
    rejectSeed(new CdpCommandError("seed rejected"));
    await assert.rejects(pending, /seed rejected/);
    assert.deepEqual(registry.get(space.id).targetIds, [targetId]);
  });
});

test("a late seed remains attributable even when creating a space timed out", async () => {
  await withBridge(async ({ ego, hostConnection, registry, targets }) => {
    let settle;
    hostConnection.request = async (
      _method,
      _params,
      _session,
      _timeout,
      onLate,
    ) => {
      settle = onLate;
      throw new Error("seed timed out");
    };
    await assert.rejects(
      () => ego.createTaskSpace("slow seed"),
      /seed timed out/,
    );
    const [space] = registry.list();
    assert.ok(
      new TaskSpaceRegistry(registry.stateDir).hasPendingCreations(space.id),
    );
    targets.push({ targetId: "late-seed", url: "about:blank", type: "page" });
    settle({ result: { targetId: "late-seed" } });
    assert.deepEqual(registry.get(space.id).targetIds, ["late-seed"]);
    assert.equal(registry.hasPendingCreations(space.id), false);
  });
});

// --- finding 47: snapshot() wraps CDP errors in EGO_SNAPSHOT_FAILED ---

test("snapshot() wraps a Target.attachToTarget failure in EGO_SNAPSHOT_FAILED", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ego-host-bridge-snap-err-"));
  try {
    const hostConnection = fakeConnection(async (method) => {
      if (method === "Target.createTarget") return { targetId: "t-snap-err" };
      if (method === "Target.attachToTarget") throw new Error("CDP timeout");
      return {};
    });
    const agentConnection = fakeConnection();
    const registry = new TaskSpaceRegistry(dir);
    const ego = createEgoBridge({ hostConnection, agentConnection, registry });
    const created = await ego.createTaskSpace("snap-err");
    await ego.useTaskSpace(created.id);
    await assert.rejects(
      () => ego.snapshot(),
      (err) => {
        assert.equal(
          err.error_code,
          "EGO_SNAPSHOT_FAILED",
          "plain CDP error must be wrapped",
        );
        return true;
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("snapshot() throws EGO_SNAPSHOT_FAILED when getFullAXTree returns no nodes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ego-host-bridge-snap-nodes-"));
  try {
    const hostConnection = fakeConnection(async (method) => {
      if (method === "Target.createTarget") return { targetId: "t-snap-nodes" };
      if (method === "Target.attachToTarget")
        return { sessionId: "sess-nodes" };
      if (method === "Accessibility.getFullAXTree") return {}; // missing nodes key
      return {};
    });
    const agentConnection = fakeConnection();
    const registry = new TaskSpaceRegistry(dir);
    const ego = createEgoBridge({ hostConnection, agentConnection, registry });
    const created = await ego.createTaskSpace("snap-nodes");
    await ego.useTaskSpace(created.id);
    await assert.rejects(
      () => ego.snapshot(),
      (err) => {
        assert.equal(
          err.error_code,
          "EGO_SNAPSHOT_FAILED",
          "missing nodes must produce EGO_SNAPSHOT_FAILED",
        );
        return true;
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// --- finding 52: completeTaskSpace / handOffTaskSpace return visible ---

test("completeTaskSpace returns visible:true in headed mode", async () => {
  await withBridge(async ({ ego }) => {
    await selectFreshSpace(ego);
    const result = await ego.completeTaskSpace();
    assert.equal(result.visible, true);
  });
});

test("completeTaskSpace returns visible:false when headless:true", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ego-host-bridge-headless-"));
  try {
    const hostConnection = fakeConnection(hostHandler());
    const agentConnection = fakeConnection();
    const registry = new TaskSpaceRegistry(dir);
    const ego = createEgoBridge({
      hostConnection,
      agentConnection,
      registry,
      headless: true,
    });
    const created = await ego.createTaskSpace("hl");
    await ego.useTaskSpace(created.id);
    const result = await ego.completeTaskSpace();
    assert.equal(result.visible, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("handOffTaskSpace returns visible:true in headed mode", async () => {
  await withBridge(async ({ ego }) => {
    await selectFreshSpace(ego);
    const result = await ego.handOffTaskSpace();
    assert.equal(result.visible, true);
  });
});
