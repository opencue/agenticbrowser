import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { createTabsApi } from "../src/tabs.mjs";

function fakeCdp() {
  const calls = [];
  return {
    calls,
    selectedTargetId: null,
    selectTarget(targetId) {
      this.selectedTargetId = targetId;
    },
    async call(method, params) {
      calls.push({ method, params });
      if (method === "Target.createTarget") return { targetId: "new-tab" };
      return {};
    },
  };
}

describe("agent tab foreground policy", () => {
  it("keeps a new agent tab behind an unrelated user view", async () => {
    const cdp = fakeCdp();
    const guarded = [];
    const tabs = createTabsApi(cdp, {
      port: null,
      getScope: null,
      shouldAutoFocus: async () => false,
      guardBackground: async (reason, operation) => {
        guarded.push(reason);
        return operation();
      },
    });

    const result = await tabs.createTab("https://example.com");

    assert.equal(result.targetId, "new-tab");
    assert.equal(
      cdp.selectedTargetId,
      "new-tab",
      "the agent still selects its background target logically",
    );
    assert.deepEqual(cdp.calls[0], {
      method: "Target.createTarget",
      params: {
        url: "https://example.com",
        background: true,
        focus: false,
      },
    });
    assert.ok(
      !cdp.calls.some((call) => call.method === "Target.activateTarget"),
      "the user's current tab keeps the foreground",
    );
    assert.deepEqual(guarded, ["create-tab"]);
  });

  it("preserves activation for integrations that explicitly opt into it", async () => {
    const cdp = fakeCdp();
    let guarded = false;
    const tabs = createTabsApi(cdp, {
      port: null,
      getScope: null,
      guardBackground: async (_reason, operation) => {
        guarded = true;
        return operation();
      },
    });

    await tabs.createTab("https://example.com");

    assert.ok(
      cdp.calls.some(
        (call) =>
          call.method === "Target.activateTarget" &&
          call.params.targetId === "new-tab",
      ),
      "ordinary browser sessions still focus the tab they create",
    );
    assert.equal(guarded, false, "explicit foreground creation is not guarded");
  });
});

describe("headless agent tabs", () => {
  it("stay in the background only when a person can be looking", async () => {
    const { agentTabsStayInBackground } = await import("../src/shim.mjs");
    assert.equal(agentTabsStayInBackground({ headless: false }), true);
    assert.equal(agentTabsStayInBackground({ headless: true }), false);
    assert.equal(agentTabsStayInBackground(), true, "headed is the default");
  });

  it("creates a headless agent tab in the foreground, so input reaches it", async () => {
    const cdp = fakeCdp();
    const tabs = createTabsApi(cdp, {
      port: null,
      getScope: null,
      // What the shim passes in headless mode.
      shouldAutoFocus: async () => true,
      guardBackground: async (_reason, operation) => operation(),
    });
    await tabs.createTab("https://example.com");
    const create = cdp.calls.find((c) => c.method === "Target.createTarget");
    assert.notEqual(create.params.background, true);
  });
});

it("keeps an unverified isolated inventory scoped when every tracked tab is missing", async () => {
  const targets = [
    {
      type: "page",
      targetId: "isolated",
      browserContextId: "context",
      url: "about:blank",
    },
    { type: "page", targetId: "unrelated", url: "https://example.test/user" },
  ];
  const tabs = createTabsApi(
    {
      async call() {
        return { targetInfos: targets };
      },
    },
    {
      getScope: async () => ({
        browserContextId: "context",
        targetIds: new Set(["isolated"]),
      }),
    },
  );
  const scoped = await tabs.listTabs();
  assert.equal(scoped.verifiedScope, true);
  assert.deepEqual(
    scoped.tabs.map((tab) => tab.targetId),
    ["isolated"],
  );

  targets.shift();
  const partial = await tabs.listTabs();
  assert.equal(partial.verifiedScope, false);
  assert.deepEqual(partial.tabs, []);
  assert.equal(partial.retainLastTab, true);
});

it("verifies shared-profile inventory when every tracked tab is visible or confirmed closed", async () => {
  let confirmedClosed = false;
  const targets = [
    { type: "page", targetId: "first", url: "about:blank" },
    { type: "page", targetId: "second", url: "about:blank" },
    { type: "page", targetId: "unrelated", url: "https://example.test/user" },
  ];
  const tabs = createTabsApi(
    {
      async call(method) {
        if (method === "Target.getTargetInfo" && confirmedClosed) {
          throw new Error("No target with given id found");
        }
        return { targetInfos: targets };
      },
    },
    { getScope: async () => ({ targetIds: new Set(["first", "second"]) }) },
  );
  const scoped = await tabs.listTabs();
  assert.equal(scoped.verifiedScope, true);
  assert.equal(scoped.retainLastTab, undefined);
  assert.deepEqual(
    scoped.tabs.map((tab) => tab.targetId),
    ["first", "second"],
  );

  targets.shift();
  const partial = await tabs.listTabs();
  assert.equal(partial.verifiedScope, false);
  assert.deepEqual(
    partial.tabs.map((tab) => tab.targetId),
    ["second"],
  );
  targets.shift();
  const missing = await tabs.listTabs();
  assert.equal(missing.verifiedScope, false);
  assert.deepEqual(missing.tabs, []);
  confirmedClosed = true;
  assert.equal((await tabs.listTabs()).verifiedScope, true);
});
