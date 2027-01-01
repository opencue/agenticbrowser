import test from "node:test";
import assert from "node:assert/strict";

import {
  connectCdp,
  normalizeHeadedDesktopViewport,
  takeExactViewport,
} from "../src/transport.mjs";

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 3;
  static instances = [];

  constructor() {
    this.readyState = FakeWebSocket.CONNECTING;
    this.sent = [];
    this.listeners = new Map();
    this.onSend = null;
    FakeWebSocket.instances.push(this);
    queueMicrotask(() => {
      this.readyState = FakeWebSocket.OPEN;
      this.dispatch("open", {});
    });
  }

  addEventListener(type, listener, options = {}) {
    const entries = this.listeners.get(type) || [];
    entries.push({ listener, once: options.once === true });
    this.listeners.set(type, entries);
  }

  dispatch(type, event) {
    const entries = [...(this.listeners.get(type) || [])];
    for (const entry of entries) {
      entry.listener(event);
      if (entry.once) {
        this.listeners.set(
          type,
          (this.listeners.get(type) || []).filter(
            (candidate) => candidate !== entry,
          ),
        );
      }
    }
  }

  respond(id, result = {}, sessionId) {
    this.dispatch("message", {
      data: JSON.stringify({ id, result, sessionId }),
    });
  }

  send(payload) {
    const message = JSON.parse(payload);
    this.sent.push(message);
    this.onSend?.(message);
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED;
    this.dispatch("close", {});
  }
}

async function withFakeSocket(run, options) {
  const original = globalThis.WebSocket;
  FakeWebSocket.instances = [];
  globalThis.WebSocket = FakeWebSocket;
  try {
    const cdp = await connectCdp(
      "ws://127.0.0.1/devtools/browser/fake",
      options,
    );
    await run(cdp, FakeWebSocket.instances[0]);
    cdp.close();
  } finally {
    globalThis.WebSocket = original;
  }
}

test("visible-on-demand agents cannot open or restore a browser window", async () => {
  await withFakeSocket(
    async (cdp, socket) => {
      cdp.setBackgroundAgentTabs(true);
      const responses = [];
      cdp.bind({
        onCDPMessage: (payload) => responses.push(JSON.parse(payload)),
      });
      cdp.sendRaw(
        JSON.stringify({
          id: 1,
          method: "Target.createTarget",
          params: {
            url: "about:blank",
            newWindow: true,
            windowState: "normal",
          },
        }),
      );
      cdp.sendRaw(
        JSON.stringify({
          id: 2,
          method: "Browser.setWindowBounds",
          params: { windowId: 7, bounds: { windowState: "normal" } },
        }),
      );
      socket.onSend = ({ id }) =>
        queueMicrotask(() => socket.respond(id, { targetId: "tab" }));
      const request = { url: "about:blank", background: true, focus: false };
      await cdp.call("Target.createTarget", request);
      await cdp.call("Target.createTarget", { url: "about:blank" });

      const existingWindow = [
        "Target.createTarget",
        { ...request, newWindow: false },
      ];
      assert.deepEqual(
        socket.sent.map(({ method, params }) => [method, params]),
        [
          existingWindow, // raw protocol exposed to the harness
          existingWindow, // shim-internal agent tab path
          ["Target.createTarget", { url: "about:blank" }], // explicit manual open
        ],
      );
      socket.dispatch("message", {
        data: JSON.stringify({
          id: 1,
          error: {
            code: -32000,
            message: "Failed to open new tab - no browser is open",
          },
        }),
      });
      assert.match(
        responses.find((response) => response.id === 1).error.message,
        /ego-browser --open/,
      );
    },
    { visibleOnDemand: true },
  );
});

test("an isolated space without a window is not told to run --open", async () => {
  await withFakeSocket(
    async (cdp, socket) => {
      socket.onSend = ({ id }) =>
        queueMicrotask(() =>
          socket.dispatch("message", {
            data: JSON.stringify({
              id,
              error: {
                code: -32000,
                message: "Failed to open new tab - no browser is open",
              },
            }),
          }),
        );
      const request = { url: "about:blank", background: true, focus: false };
      await assert.rejects(
        cdp.call("Target.createTarget", {
          ...request,
          browserContextId: "space",
        }),
        (error) =>
          /new task space name/.test(error.message) &&
          /EGO_LINUX_HEADLESS=1/.test(error.message) &&
          // createTab falls back to shared storage on this wording.
          !/browser context/i.test(error.message),
      );
      await assert.rejects(
        cdp.call("Target.createTarget", request),
        /for the shared profile, run ego-browser --open/,
      );
      assert.equal(socket.sent.length, 2);
    },
    { visibleOnDemand: true },
  );
});

test("only successful document navigation records content in the original tab", async () => {
  await withFakeSocket(async (cdp, socket) => {
    const navigations = [];
    cdp.watchNavigation((url, targetId) => navigations.push([url, targetId]));
    const send = (id, method, params, sessionId) =>
      cdp.sendRaw(JSON.stringify({ id, method, params, sessionId }));
    socket.dispatch("message", {
      data: JSON.stringify({
        method: "Target.attachedToTarget",
        params: { sessionId: "s-first", targetInfo: { targetId: "first" } },
      }),
    });
    socket.dispatch("message", {
      data: JSON.stringify({
        method: "Target.attachedToTarget",
        params: { sessionId: "s-second", targetInfo: { targetId: "second" } },
      }),
    });
    send(1, "Target.attachToTarget", { targetId: "second" });
    send(2, "Page.navigate", { url: "https://example.test/failed" }, "s-first");
    send(3, "Page.navigate", { url: "about:blank" }, "s-first");
    send(4, "Page.navigate", { url: "https://example.test/ok" }, "s-first");
    send(4, "Page.navigate", { url: "https://example.test/wrong" }, "s-second");
    send(
      5,
      "Page.navigate",
      { url: "https://example.test/download" },
      "s-first",
    );
    assert.deepEqual(navigations, []);
    socket.respond(4, { errorText: "net::ERR_ABORTED" }, "s-second");
    socket.respond(2, { errorText: "net::ERR_ABORTED" }, "s-first");
    socket.respond(3, { frameId: "empty" }, "s-first");
    socket.respond(4, { frameId: "loaded" }, "s-first");
    socket.respond(5, { frameId: "download", isDownload: true }, "s-first");
    assert.deepEqual(navigations, [["https://example.test/ok", "first"]]);
  });
});

test("headed desktop emulation keeps the target on its native viewport", () => {
  const desktop = JSON.stringify({
    id: 7,
    sessionId: "page-session",
    method: "Emulation.setDeviceMetricsOverride",
    params: {
      width: 1600,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    },
  });

  assert.deepEqual(JSON.parse(normalizeHeadedDesktopViewport(desktop, true)), {
    id: 7,
    sessionId: "page-session",
    method: "Emulation.clearDeviceMetricsOverride",
    params: {},
  });
});

test("mobile and headless viewport emulation stay explicit", () => {
  const mobile = JSON.stringify({
    id: 8,
    method: "Emulation.setDeviceMetricsOverride",
    params: { width: 390, height: 844, mobile: true },
  });
  const headlessDesktop = JSON.stringify({
    id: 9,
    method: "Emulation.setDeviceMetricsOverride",
    params: { width: 1600, height: 900, mobile: false },
  });

  assert.equal(normalizeHeadedDesktopViewport(mobile, true), mobile);
  assert.equal(
    normalizeHeadedDesktopViewport(headlessDesktop, false),
    headlessDesktop,
  );
});

test("a viewport for a picture keeps its desktop size, without the mark", () => {
  const params = { width: 1280, height: 900, mobile: false };
  const message = { id: 10, method: "Emulation.setDeviceMetricsOverride" };
  const marked = { ...message, params: { ...params, egoExact: true } };
  assert.deepEqual(JSON.parse(takeExactViewport(JSON.stringify(marked))), {
    ...message,
    params,
  });
  assert.equal(takeExactViewport(JSON.stringify({ ...message, params })), null);
  const other = { id: 11, method: "Runtime.evaluate" };
  assert.equal(
    takeExactViewport(
      JSON.stringify({ ...other, params: { expression: '"egoExact"' } }),
    ),
    null,
  );
});

test("only the marked desktop size gets through to a browser with a window", async () => {
  await withFakeSocket(
    async (cdp, socket) => {
      socket.onSend = ({ id }) => queueMicrotask(() => socket.respond(id));
      const method = "Emulation.setDeviceMetricsOverride";
      const params = { width: 1280, height: 900, mobile: false };
      const send = async (id, more) => {
        cdp.sendRaw(
          JSON.stringify({ id, method, params: { ...params, ...more } }),
        );
        await new Promise((resolve) => setTimeout(resolve, 5));
      };
      await send(1, {});
      await send(2, { egoExact: true });
      assert.deepEqual(
        socket.sent
          .filter((sent) => sent.method.includes("DeviceMetrics"))
          .map((sent) => [sent.method, sent.params]),
        [
          ["Emulation.clearDeviceMetricsOverride", {}],
          [method, params],
        ],
      );
    },
    { nativeDesktopViewport: true },
  );
});

test("agent CDP cannot request foreground activation on a headed desktop", async () => {
  await withFakeSocket(async (cdp, socket) => {
    const responses = [];
    cdp.bind({
      onCDPMessage: (payload) => responses.push(JSON.parse(payload)),
    });
    cdp.setBackgroundAgentTabs(true);

    cdp.sendRaw(
      JSON.stringify({
        id: 1,
        method: "Target.activateTarget",
        params: { targetId: "agent-tab" },
      }),
    );
    cdp.sendRaw(
      JSON.stringify({
        id: 2,
        method: "Page.bringToFront",
        sessionId: "agent-session",
      }),
    );
    cdp.sendRaw(
      JSON.stringify({
        id: 3,
        method: "Target.createTarget",
        params: {
          url: "about:blank",
          background: false,
          focus: true,
          browserContextId: "space",
        },
      }),
    );
    await Promise.resolve();

    assert.equal(cdp.activeHint(), "agent-tab");
    assert.deepEqual(responses, [
      { id: 1, result: {} },
      { id: 2, result: {}, sessionId: "agent-session" },
    ]);
    assert.deepEqual(socket.sent, [
      {
        id: 3,
        method: "Target.createTarget",
        params: {
          url: "about:blank",
          background: true,
          focus: false,
          browserContextId: "space",
        },
      },
    ]);

    socket.onSend = ({ id }) => queueMicrotask(() => socket.respond(id));
    await cdp.call("Page.bringToFront", {}, "agent-session");
    assert.equal(
      socket.sent.at(-1).method,
      "Page.bringToFront",
      "manual Open still forwards",
    );

    cdp.setBackgroundAgentTabs(false);
    cdp.sendRaw(
      JSON.stringify({
        id: 4,
        method: "Page.bringToFront",
        sessionId: "agent-session",
      }),
    );
    assert.equal(
      socket.sent.at(-1).id,
      4,
      "headless activation still forwards",
    );
  });
});

test("read-only CDP calls retry once after their operation timeout", async () => {
  const originalSetTimeout = globalThis.setTimeout;
  const delays = [];
  globalThis.setTimeout = (callback, delay, ...args) => {
    delays.push(delay);
    return originalSetTimeout(callback, delay, ...args);
  };
  try {
    await withFakeSocket(async (cdp, socket) => {
      socket.onSend = (message) => {
        if (socket.sent.length === 2) {
          queueMicrotask(() => socket.respond(message.id, { targetInfos: [] }));
        }
      };

      const result = await cdp.call("Target.getTargets", {}, undefined, {
        timeoutMs: 10,
        retryDelayMs: 0,
      });

      assert.deepEqual(result, { targetInfos: [] });
      assert.equal(socket.sent.length, 2);
      assert.notEqual(socket.sent[0].id, socket.sent[1].id);
      assert.ok(!delays.includes(25), "an explicit zero delay stays zero");
    });
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
});

test("mutating CDP calls do not retry after a timeout", async () => {
  await withFakeSocket(async (cdp, socket) => {
    await assert.rejects(
      cdp.call(
        "Target.createTarget",
        { url: "https://example.com" },
        undefined,
        { timeoutMs: 10 },
      ),
      (error) =>
        error?.code === "EGO_CDP_TIMEOUT" &&
        error?.method === "Target.createTarget",
    );
    assert.equal(socket.sent.length, 1);
  });
});

test("a per-call abort stops waiting without retrying", async () => {
  await withFakeSocket(async (cdp, socket) => {
    const controller = new AbortController();
    const pending = cdp.call("Target.getTargets", {}, undefined, {
      timeoutMs: 1000,
      signal: controller.signal,
    });
    controller.abort();

    await assert.rejects(pending, (error) => error?.name === "AbortError");
    assert.equal(socket.sent.length, 1);
  });
});

test("visible-on-demand holds a harness close and what follows it until the window check settles", async () => {
  await withFakeSocket(
    async (cdp, socket) => {
      let release;
      const checked = [];
      cdp.setBeforeCloseTarget((targetId) => {
        checked.push(targetId);
        return new Promise((resolve) => {
          release = resolve;
        });
      });
      const send = (id, method, params) =>
        cdp.sendRaw(JSON.stringify({ id, method, params }));
      send(1, "Target.closeTarget", { targetId: "last-tab" });
      send(2, "Target.getTargets", {});
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(checked, [["last-tab"]]);
      assert.deepEqual(socket.sent, [], "nothing overtakes the held close");

      release();
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(
        socket.sent.map(({ id }) => id),
        [1, 2],
      );
    },
    { visibleOnDemand: true },
  );
});

test("a stuck window check cannot stall a harness close forever", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await withFakeSocket(
    async (cdp, socket) => {
      cdp.setBeforeCloseTarget(() => new Promise(() => {}));
      cdp.sendRaw(
        JSON.stringify({
          id: 1,
          method: "Target.closeTarget",
          params: { targetId: "last-tab" },
        }),
      );
      await Promise.resolve();
      assert.deepEqual(socket.sent, []);
      t.mock.timers.tick(1500);
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(
        socket.sent.map(({ method }) => method),
        ["Target.closeTarget"],
      );
    },
    { visibleOnDemand: true },
  );
});

test("a harness navigation waits for its preparation, even a failing one", async () => {
  await withFakeSocket(async (cdp, socket) => {
    const seen = [];
    cdp.setBeforeNavigate(async (request) => {
      seen.push(request);
      throw new Error("no seed");
    });
    const send = (message) => cdp.sendRaw(JSON.stringify(message));
    const url = "https://example.com/";
    send({ id: 1, sessionId: "s", method: "Page.navigate", params: { url } });
    send({ id: 2, method: "Target.getTargets", params: {} });
    assert.deepEqual(socket.sent, [], "nothing overtakes the navigation");
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(seen, [{ url, sessionId: "s" }]);
    assert.deepEqual(
      socket.sent.map(({ id }) => id),
      [1, 2],
    );
  });
});

test("outside visible-on-demand a harness close goes out at once", async () => {
  await withFakeSocket(async (cdp, socket) => {
    cdp.setBeforeCloseTarget(() => new Promise(() => {}));
    cdp.sendRaw(
      JSON.stringify({
        id: 1,
        method: "Target.closeTarget",
        params: { targetId: "tab" },
      }),
    );
    assert.deepEqual(
      socket.sent.map(({ method }) => method),
      ["Target.closeTarget"],
    );
  });
});

test("a close queued behind a held close counts the first one as closing", async () => {
  await withFakeSocket(
    async (cdp, socket) => {
      const checked = [];
      cdp.setBeforeCloseTarget(async (targetIds) => {
        checked.push(targetIds);
      });
      const close = (id, targetId) =>
        cdp.sendRaw(
          JSON.stringify({
            id,
            method: "Target.closeTarget",
            params: { targetId },
          }),
        );
      close(1, "tab-a");
      close(2, "tab-b");
      for (let i = 0; i < 5; i += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      assert.deepEqual(checked, [["tab-a"], ["tab-b", "tab-a"]]);
      assert.deepEqual(
        socket.sent.map(({ id }) => id),
        [1, 2],
      );
    },
    { visibleOnDemand: true },
  );
});
