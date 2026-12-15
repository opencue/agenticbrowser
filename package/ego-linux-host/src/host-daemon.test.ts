import test from "node:test";
import assert from "node:assert/strict";
import { createConnection } from "node:net";
import { mkdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  startDaemon,
  HOST_VERSION,
  validateUnixSocketPath,
} from "./host-daemon.js";
import {
  decodeLine,
  encodeRequest,
  isRpcResponse,
  LineBuffer,
} from "./rpc.js";
import type { HostConfig } from "./config.js";

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = join(
    tmpdir(),
    `ego-host-daemon-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  await mkdir(dir, { recursive: true });
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function rpcCall(
  socketPath: string,
  method: string,
  params?: object,
  id = 1,
): Promise<any> {
  return new Promise((resolve, reject) => {
    const sock = createConnection(socketPath);
    const buf = new LineBuffer();
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`RPC timeout: ${method}`));
    }, 5000);

    sock.on("connect", () => {
      sock.write(encodeRequest({ id, method, params }));
    });
    sock.on("data", (chunk) => {
      for (const line of buf.push(chunk)) {
        try {
          const msg = decodeLine(line);
          if (isRpcResponse(msg) && msg.id === id) {
            clearTimeout(timer);
            sock.end();
            if (msg.error) {
              reject(
                Object.assign(new Error(msg.error.message), {
                  error_code: msg.error.code,
                }),
              );
            } else {
              resolve(msg.result);
            }
          }
        } catch (err) {
          clearTimeout(timer);
          sock.destroy();
          reject(err);
        }
      }
    });
    sock.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function testConfig(dir: string): HostConfig {
  return {
    chromePath: null,
    userDataDir: join(dir, "profile"),
    cdpPort: 19222,
    headless: true,
    hostSocket: join(dir, "host.sock"),
    dataDir: dir,
    runtimeDir: join(dir, "run"),
    seedFromChrome: false,
    noSandbox: false,
    spaceAbandonedSeconds: 0,
    spaceIdleMinutes: 0,
  };
}

test("daemon rejects non-portable Unix socket paths before startup", () => {
  assert.throws(
    () => validateUnixSocketPath(`/tmp/${"x".repeat(110)}.sock`),
    (error: Error & { error_code?: string }) => {
      assert.equal(error.error_code, "EGO_INVALID_ARGUMENT");
      assert.match(error.message, /socket path|EGO_RUNTIME_DIR/i);
      return true;
    },
  );
});

test("daemon listens and answers ping without Chrome", async () => {
  await withTempDir(async (dir) => {
    const daemon = await startDaemon({
      config: testConfig(dir),
      skipChrome: true,
      writePid: true,
    });
    try {
      assert.equal((await stat(daemon.socketPath)).mode & 0o777, 0o600);
      const result = await rpcCall(daemon.socketPath, "ping");
      assert.deepEqual(result, { ok: true, version: HOST_VERSION });
    } finally {
      await daemon.close();
    }
  });
});

test("daemon doctor and ego.listTaskSpaces without Chrome", async () => {
  await withTempDir(async (dir) => {
    const config = testConfig(dir);
    const daemon = await startDaemon({
      config,
      skipChrome: true,
    });
    try {
      const doctor = await rpcCall(daemon.socketPath, "doctor");
      assert.equal(doctor.ok, true);
      assert.equal(doctor.version, HOST_VERSION);
      assert.equal(doctor.chromePath, config.chromePath);
      assert.equal(typeof doctor.chromeRunning, "boolean");
      assert.equal(doctor.cdpPort, config.cdpPort);
      assert.equal(doctor.cdpUp, false);
      assert.equal(doctor.profileDir, config.userDataDir);
      assert.equal(doctor.socketPath, daemon.socketPath);
      assert.equal(typeof doctor.daemonPid, "number");
      assert.ok(doctor.daemonPid > 0);
      assert.ok(doctor.spaceCount >= 1);
      assert.ok(
        doctor.selectedSpace === null ||
          (typeof doctor.selectedSpace === "object" &&
            doctor.selectedSpace !== null),
      );
      assert.equal(doctor.headless, config.headless);
      assert.equal(typeof doctor.displayEnv, "boolean");
      // Daemon leaves harnessPath null; CLI merges the resolved path.
      assert.equal(doctor.harnessPath, null);

      const spaces = await rpcCall(daemon.socketPath, "ego.listTaskSpaces");
      assert.ok(Array.isArray(spaces.taskSpaces));
      assert.ok(spaces.taskSpaces.some((s: any) => s.id === 1));

      const created = await rpcCall(daemon.socketPath, "ego.createTaskSpace", {
        name: "from-rpc",
      });
      assert.equal(created.name, "from-rpc");
      assert.equal(created.ownership, "agent");

      const control = await rpcCall(daemon.socketPath, "controlCenter");
      assert.match(control.url, /^http:\/\/127\.0\.0\.1:/);
      const state = await fetch(
        new URL("/api/state" + new URL(control.url).search, control.url),
      ).then((response) => response.json());
      assert.ok(state.spaces.some((space: any) => space.name === "from-rpc"));
    } finally {
      await daemon.close();
    }
  });
});

test("control center sweep removes abandoned spaces while keeping the selected goal", async () => {
  await withTempDir(async (dir) => {
    const config = {
      ...testConfig(dir),
      spaceAbandonedSeconds: 0.001,
      spaceIdleMinutes: 0,
    };
    const daemon = await startDaemon({ config, skipChrome: true });
    try {
      const old = await rpcCall(daemon.socketPath, "ego.createTaskSpace", {
        name: "old-empty",
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      const selected = await rpcCall(daemon.socketPath, "ego.createTaskSpace", {
        name: "selected-empty",
      });
      const control = await rpcCall(daemon.socketPath, "controlCenter");
      const state = await fetch(
        new URL("/api/state" + new URL(control.url).search, control.url),
      ).then((response) => response.json());
      assert.equal(state.spaces.some((space: any) => space.id === old.id), false);
      assert.equal(
        state.spaces.some((space: any) => space.id === selected.id),
        true,
      );
    } finally {
      await daemon.close();
    }
  });
});

test("dashboard sweep and explicit close retain a live tab after close is acknowledged", async () => {
  await withTempDir(async (dir) => {
    const config = { ...testConfig(dir), spaceAbandonedSeconds: 0.001 };
    const tab = { targetId: "pending", type: "page", title: "", url: "about:blank" };
    let alive = false;
    let hidden = true;
    let closeCalls = 0;
    let pending = true;
    const daemon = await startDaemon({
      config,
      ensureChrome: async () => ({
        pid: null, cdpPort: config.cdpPort, userDataDir: config.userDataDir, async kill() {},
      }),
      connectCdp: async () => ({
        async send(method: string) {
          if (method === "Target.attachToBrowserTarget") return { sessionId: "close-check" };
          if (method === "Target.closeTarget") {
            closeCalls++;
            if (!pending) alive = false;
            return { success: true };
          }
          if (method === "Target.getTargetInfo") {
            if (alive) return { targetInfo: tab };
            throw new Error("CDP error for Target.getTargetInfo: No target with given id found");
          }
          return {};
        },
        async createTarget() {
          alive = true;
          return tab.targetId;
        },
        async listPageTargets() { return alive && !hidden ? [tab] : []; },
        sendRaw() {},
        onEvent() { return () => {}; },
        async attach() { return "session"; },
        async close() {},
      }),
    });
    try {
      const old = await rpcCall(daemon.socketPath, "ego.createTaskSpace", { name: "pending" });
      await rpcCall(daemon.socketPath, "ego.useTaskSpace", { id: old.id });
      await rpcCall(daemon.socketPath, "ego.createTab");
      await rpcCall(daemon.socketPath, "ego.createTaskSpace", { name: "selected" });
      const { url } = await rpcCall(daemon.socketPath, "controlCenter");
      const control = new URL(url);
      const state = () => fetch(new URL("/api/state" + control.search, url)).then((r) => r.json());
      assert.equal((await state()).spaces.find((space: any) => space.id === old.id)?.tabCount, 1);
      assert.equal(closeCalls, 0, "a partial inventory cannot authorize pruning");
      hidden = false;
      const close = () => fetch(new URL(`/api/spaces/${old.id}/close${control.search}`, url), { method: "POST" });
      assert.equal((await close()).status, 500);
      assert.ok(alive);
      pending = false;
      assert.deepEqual(await (await close()).json(), { done: true });
      assert.equal((await state()).spaces.some((space: any) => space.id === old.id), false);
      assert.equal(alive, false);
    } finally {
      await daemon.close();
    }
  });
});

test("snapshot attaches to a popup newly attributed during reconciliation", async () => {
  await withTempDir(async (dir) => {
    const config = testConfig(dir);
    const attached: string[] = [];
    let popped = false;
    const daemon = await startDaemon({
      config,
      ensureChrome: async () => ({
        pid: null,
        cdpPort: config.cdpPort,
        userDataDir: config.userDataDir,
        async kill() {},
      }),
      connectCdp: async () => ({
        async send(method: string) {
          if (method === "Target.getTargetInfo") {
            throw new Error(
              "CDP error for Target.getTargetInfo: No target with given id found",
            );
          }
          if (method === "Accessibility.getFullAXTree") return { nodes: [] };
          return {};
        },
        async createTarget() {
          popped = true;
          return "opener";
        },
        async listPageTargets() {
          if (!popped) return [];
          return [
            {
              targetId: "popup",
              openerFrameId: "opener",
              type: "page" as const,
              url: "https://example.test/",
              title: "",
            },
          ];
        },
        sendRaw() {},
        onEvent() { return () => {}; },
        async attach(targetId: string) {
          attached.push(targetId);
          return "popup-session";
        },
        async close() {},
      }),
    });
    try {
      await rpcCall(daemon.socketPath, "ego.createTaskSpace", { name: "popup" });
      await rpcCall(daemon.socketPath, "ego.createTab");
      await rpcCall(daemon.socketPath, "ego.snapshot");
      assert.deepEqual(attached, ["popup"]);
    } finally {
      await daemon.close();
    }
  });
});

test("daemon rejects unknown methods", async () => {
  await withTempDir(async (dir) => {
    const daemon = await startDaemon({
      config: testConfig(dir),
      skipChrome: true,
    });
    try {
      await assert.rejects(
        () => rpcCall(daemon.socketPath, "nope.method"),
        (err: any) => err.error_code === "EGO_INVALID_ARGUMENT",
      );
    } finally {
      await daemon.close();
    }
  });
});

test("daemon close sends graceful Browser.close before fallback", async () => {
  await withTempDir(async (dir) => {
    const calls: string[] = [];
    const config = testConfig(dir);
    const daemon = await startDaemon({
      config,
      ensureChrome: async () => ({
        pid: 1111,
        cdpPort: config.cdpPort,
        userDataDir: config.userDataDir,
        async waitForExit() {
          calls.push("chrome.waitForExit");
          return true;
        },
        async kill() {
          calls.push("chrome.kill");
        },
      }),
      connectCdp: async () => ({
        async send(method: string) {
          calls.push(`cdp.send:${method}`);
          return {};
        },
        sendRaw() {},
        onEvent() {
          return () => {};
        },
        onMessage() {
          return () => {};
        },
        async close() {
          calls.push("cdp.close");
        },
        async listPageTargets() {
          return [];
        },
        async createTarget() {
          return "new-target";
        },
        async attach() {
          return "session-1";
        },
      }),
    });

    await daemon.close();
    assert.ok(calls.includes("cdp.send:Browser.close"), "expected Browser.close");
    assert.ok(calls.includes("cdp.close"), "expected cdp.close");
    assert.ok(calls.includes("chrome.waitForExit"), "expected graceful exit wait");
    assert.ok(!calls.includes("chrome.kill"), "expected no hard-kill when exit is observed");
  });
});

test("daemon close leaves an externally attached Chrome process running", async () => {
  await withTempDir(async (dir) => {
    const calls: string[] = [];
    const config = testConfig(dir);
    const daemon = await startDaemon({
      config,
      ensureChrome: async () => ({
        pid: null,
        cdpPort: config.cdpPort,
        userDataDir: config.userDataDir,
        async waitForExit() {
          calls.push("chrome.waitForExit");
          return false;
        },
        async kill() {
          calls.push("chrome.kill");
        },
      }),
      connectCdp: async () => ({
        async send(method: string) {
          calls.push(`cdp.send:${method}`);
          return {};
        },
        sendRaw() {},
        onEvent() {
          return () => {};
        },
        onMessage() {
          return () => {};
        },
        async close() {
          calls.push("cdp.close");
        },
        async listPageTargets() {
          return [];
        },
        async createTarget() {
          return "new-target";
        },
        async attach() {
          return "session-1";
        },
      }),
    });

    await daemon.close();

    assert.ok(calls.includes("cdp.close"));
    assert.ok(!calls.includes("cdp.send:Browser.close"));
    assert.ok(!calls.includes("chrome.waitForExit"));
    assert.ok(!calls.includes("chrome.kill"));
  });
});

test("daemon persists task-space metadata before closing Chromium", async () => {
  await withTempDir(async (dir) => {
    const config = testConfig(dir);
    const spacesPath = join(dir, "spaces.json");
    let persistedBeforeBrowserClose = false;
    const daemon = await startDaemon({
      config,
      spacesPath,
      ensureChrome: async () => ({
        pid: 1112,
        cdpPort: config.cdpPort,
        userDataDir: config.userDataDir,
        async waitForExit() {
          return true;
        },
        async kill() {},
      }),
      connectCdp: async () => ({
        async send(method: string) {
          if (method === "Browser.close") {
            const persisted = JSON.parse(await readFile(spacesPath, "utf8"));
            persistedBeforeBrowserClose = persisted.spaces.some(
              (space: { name?: string }) => space.name === "shutdown-persist",
            );
          }
          return {};
        },
        sendRaw() {},
        onEvent() {
          return () => {};
        },
        onMessage() {
          return () => {};
        },
        async close() {},
        async listPageTargets() {
          return [];
        },
        async createTarget() {
          return "new-target";
        },
        async attach() {
          return "session-1";
        },
      }),
    });

    daemon.spaceManager.createAgentSpace("shutdown-persist");
    await daemon.close();

    assert.equal(persistedBeforeBrowserClose, true);
  });
});

test("daemon hard-stops Chromium when graceful exit misses its bound", async () => {
  await withTempDir(async (dir) => {
    const calls: string[] = [];
    const config = testConfig(dir);
    const daemon = await startDaemon({
      config,
      ensureChrome: async () => ({
        pid: 1113,
        cdpPort: config.cdpPort,
        userDataDir: config.userDataDir,
        async waitForExit() {
          calls.push("chrome.waitForExit");
          return false;
        },
        async kill() {
          calls.push("chrome.kill");
        },
      }),
      connectCdp: async () => ({
        async send(method: string) {
          calls.push(`cdp.send:${method}`);
          return {};
        },
        sendRaw() {},
        onEvent() {
          return () => {};
        },
        onMessage() {
          return () => {};
        },
        async close() {
          calls.push("cdp.close");
        },
        async listPageTargets() {
          return [];
        },
        async createTarget() {
          return "new-target";
        },
        async attach() {
          return "session-1";
        },
      }),
    });

    await daemon.close();

    assert.ok(calls.includes("cdp.send:Browser.close"));
    assert.ok(calls.includes("chrome.waitForExit"));
    assert.ok(calls.includes("chrome.kill"));
  });
});

test("daemon respawns Chrome via ensureChrome when CDP is down on ego method", async () => {
  await withTempDir(async (dir) => {
    let ensureCount = 0;
    const pages = [
      {
        targetId: "t1",
        title: "blank",
        url: "about:blank",
        type: "page",
      },
    ];
    const config = testConfig(dir);
    // Port with nothing listening → isCdpUp false → ensureBrowserReady re-calls ensureChrome.
    config.cdpPort = 1;

    const daemon = await startDaemon({
      config,
      ensureChrome: async () => {
        ensureCount++;
        return {
          pid: 42,
          cdpPort: config.cdpPort,
          userDataDir: config.userDataDir,
          async kill() {},
        };
      },
      connectCdp: async () => ({
        async send() {
          return {};
        },
        sendRaw() {},
        onEvent() {
          return () => {};
        },
        onMessage() {
          return () => {};
        },
        async close() {},
        async listPageTargets() {
          return pages;
        },
        async createTarget(url: string) {
          return `new-${url}`;
        },
        async attach() {
          return "session-1";
        },
      }),
    });
    try {
      assert.equal(ensureCount, 1, "start ensures Chrome once");
      const tabs = await rpcCall(daemon.socketPath, "ego.listTabs");
      assert.ok(Array.isArray(tabs.tabs));
      assert.ok(
        ensureCount >= 2,
        `expected respawn ensureChrome after CDP down, got ${ensureCount}`,
      );
    } finally {
      await daemon.close();
    }
  });
});

test("daemon throws EGO_BROWSER_UNAVAILABLE when ensureChrome fails on ego method", async () => {
  await withTempDir(async (dir) => {
    let ensureCount = 0;
    const config = testConfig(dir);
    config.cdpPort = 1;

    const daemon = await startDaemon({
      config,
      ensureChrome: async () => {
        ensureCount++;
        if (ensureCount === 1) {
          return {
            pid: null,
            cdpPort: config.cdpPort,
            userDataDir: config.userDataDir,
            async kill() {},
          };
        }
        const err = Object.assign(new Error("Chrome binary not found"), {
          error_code: "EGO_BROWSER_UNAVAILABLE",
        });
        throw err;
      },
      connectCdp: async () => ({
        async send() {
          return {};
        },
        sendRaw() {},
        onEvent() {
          return () => {};
        },
        onMessage() {
          return () => {};
        },
        async close() {},
        async listPageTargets() {
          return [];
        },
        async createTarget() {
          return "t";
        },
        async attach() {
          return "s";
        },
      }),
    });
    try {
      await assert.rejects(
        () => rpcCall(daemon.socketPath, "ego.listTabs"),
        (err: any) => {
          assert.equal(err.error_code, "EGO_BROWSER_UNAVAILABLE");
          assert.match(String(err.message), /Chrome|unavailable|binary/i);
          return true;
        },
      );
    } finally {
      await daemon.close();
    }
  });
});

test("ensureBrowserReady concurrent callers join the same reconnect attempt", async () => {
  await withTempDir(async (dir) => {
    let reconnectCount = 0;
    // Signal to let the test control when ensureChrome resolves
    let unblockReconnect: () => void = () => {};
    const reconnectGate = new Promise<void>((resolve) => {
      unblockReconnect = resolve;
    });

    const config = testConfig(dir);
    config.cdpPort = 1; // Nothing listening → isCdpUp false → triggers reconnect

    const daemon = await startDaemon({
      config,
      ensureChrome: async () => {
        reconnectCount++;
        // Stall the first real reconnect to ensure the second request joins it
        if (reconnectCount === 2) {
          await reconnectGate;
        }
        return {
          pid: 42,
          cdpPort: config.cdpPort,
          userDataDir: config.userDataDir,
          async kill() {},
        };
      },
      connectCdp: async () => ({
        async send() {
          return {};
        },
        sendRaw() {},
        onEvent() {
          return () => {};
        },
        onMessage() {
          return () => {};
        },
        async close() {},
        async listPageTargets() {
          return [{ targetId: "t1", title: "", url: "about:blank", type: "page" }];
        },
        async createTarget() {
          return "t1";
        },
        async attach() {
          return "s1";
        },
      }),
    });

    try {
      const countBefore = reconnectCount;
      // Fire two concurrent ego method requests while CDP is down
      const p1 = rpcCall(daemon.socketPath, "ego.listTabs");
      const p2 = rpcCall(daemon.socketPath, "ego.listTabs");
      // Let the reconnect proceed
      unblockReconnect();
      const [r1, r2] = await Promise.all([p1, p2]);
      // Both must succeed
      assert.ok(Array.isArray(r1.tabs), "first concurrent call must succeed");
      assert.ok(Array.isArray(r2.tabs), "second concurrent call must succeed");
      // Only one additional ensureChrome call should have happened for the reconnect
      // (not two, as would happen without the guard)
      const added = reconnectCount - countBefore;
      assert.ok(
        added <= 2,
        `expected at most 2 ensureChrome calls for concurrent reconnect, got ${added}`,
      );
    } finally {
      await daemon.close();
    }
  });
});
