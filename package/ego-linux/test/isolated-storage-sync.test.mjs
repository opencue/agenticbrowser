import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const SANDBOX = await mkdtemp(join(tmpdir(), "ego-storage-sync-test-"));
process.env.XDG_STATE_HOME = join(SANDBOX, "state");
process.env.XDG_DATA_HOME = join(SANDBOX, "data");
process.env.EGO_LINUX_PROFILE = join(SANDBOX, "profile");

const { createEgoShim } = await import("../src/shim.mjs");
const { stopBrowser } = await import("../src/chrome.mjs");
const { DATA_DIR } = await import("../src/paths.mjs");

function serveFixture() {
  const server = createServer((_request, response) => {
    const html = `<!doctype html><script>
      window.initialAuth = localStorage.getItem("auth-token");
    </script><title>storage seed</title>`;
    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-length": Buffer.byteLength(html),
    });
    response.end(html);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        server,
        url: `http://127.0.0.1:${server.address().port}/`,
      });
    });
  });
}

async function evaluate(cdp, targetId, expression) {
  const { sessionId } = await cdp.call("Target.attachToTarget", {
    targetId,
    flatten: true,
  });
  cdp.claimSession(sessionId);
  try {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      try {
        const result = await cdp.call(
          "Runtime.evaluate",
          { expression, returnByValue: true },
          sessionId,
          { timeoutMs: 1000 },
        );
        if (result.result?.value !== undefined) return result.result.value;
      } catch {
        // The document may still be swapping execution contexts.
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`evaluation did not settle: ${expression}`);
  } finally {
    await cdp.call("Target.detachFromTarget", { sessionId }).catch(() => {});
    cdp.releaseSession(sessionId);
  }
}

// Opt in under an isolated display (e.g. xvfb-run); do not open windows in a
// developer's desktop during the default suite.
const headed = process.env.EGO_TEST_HEADED_STORAGE === "1";
test(`isolated-sync exposes the localStorage seed to the site's first script (${headed ? "headed" : "headless"})`, async () => {
  const fixture = await serveFixture();
  const shim = await createEgoShim({ headless: !headed });
  const storageReads = [];
  const injections = [];
  const observedCalls = [];
  const createdTargets = [];
  let staleSource;
  let run;
  const originalCall = shim.cdp.call.bind(shim.cdp);
  shim.cdp.call = async (...args) => {
    observedCalls.push(args[0]);
    const result = await originalCall(...args);
    if (args[0] === "Target.getTargets" && staleSource) {
      result.targetInfos.unshift(staleSource);
    }
    if (args[0] === "DOMStorage.getDOMStorageItems") {
      storageReads.push(result);
    }
    if (args[0] === "Page.addScriptToEvaluateOnNewDocument") {
      injections.push({ params: args[1], result });
    }
    if (args[0] === "Target.createTarget") {
      createdTargets.push(args[1]);
      if (args[1]?.hidden) {
        await assert.rejects(
          originalCall("Browser.getWindowForTarget", {
            targetId: result.targetId,
          }),
          /window not found/i,
        );
      }
    }
    return result;
  };
  const previous = process.env.EGO_LINUX_TASK_SPACE_STORAGE;
  try {
    delete process.env.EGO_LINUX_TASK_SPACE_STORAGE;
    const shared = await shim.ego.createTaskSpace("storage source");
    const sourceTab = await shim.ego.createTab(fixture.url);
    await evaluate(
      shim.cdp,
      sourceTab.targetId,
      `localStorage.setItem("auth-token", "copied-login"); "ready"`,
    );
    await shim.ego.closeTaskSpace(shared.id);

    process.env.EGO_LINUX_TASK_SPACE_STORAGE = "isolated-sync";
    const isolated = await shim.ego.createTaskSpace("storage destination");
    assert.equal(isolated.storageSeed, "localStorage");
    assert.ok(isolated.browserContextId);
    // Chromium can still list a closing tab after Target.closeTarget succeeds.
    // Report a stale default-profile entry deterministically, even after its
    // renderer has gone, so the reader must fall back to a temporary target.
    staleSource = { type: "page", url: fixture.url, targetId: "closed-source" };
    const isolatedTab = await shim.ego.createTab(fixture.url);
    const observed = await evaluate(
      shim.cdp,
      isolatedTab.targetId,
      `document.title === "storage seed" ? ({
        initial: window.initialAuth ?? null,
        current: localStorage.getItem("auth-token"),
      }) : undefined`,
    );

    assert.deepEqual(
      storageReads.at(-1)?.entries,
      [["auth-token", "copied-login"]],
      observedCalls.join(", "),
    );
    assert.ok(injections.at(-1)?.result?.identifier);
    assert.match(injections.at(-1)?.params?.source, /copied-login/);
    assert.deepEqual(observed, {
      initial: "copied-login",
      current: "copied-login",
    });
    if (headed) {
      assert.deepEqual(createdTargets.slice(1), [
        { url: fixture.url, hidden: true, background: true, focus: false },
        {
          url: "about:blank",
          browserContextId: isolated.browserContextId,
          background: true,
          focus: false,
        },
      ]);
    }

    // The v2 runtime opens a blank tab and navigates it with raw CDP. Like every
    // script run, this one starts with the storage mode already set.
    run = await createEgoShim({ headless: !headed });
    const late = await run.ego.createTaskSpace("navigated destination");
    const blank = await run.ego.createTab("about:blank");
    const { sessionId } = await run.cdp.call("Target.attachToTarget", {
      targetId: blank.targetId,
      flatten: true,
    });
    run.ego.sendCDPMessage(
      JSON.stringify({
        id: 1,
        sessionId,
        method: "Page.navigate",
        params: { url: fixture.url },
      }),
    );
    const initial = await evaluate(
      run.cdp,
      blank.targetId,
      `document.title === "storage seed" ? (window.initialAuth ?? "none") : undefined`,
    );
    assert.equal(initial, "copied-login");

    // A token the site renewed in this space survives the next tab.
    await evaluate(
      run.cdp,
      blank.targetId,
      `localStorage.setItem("auth-token", "renewed"); "ready"`,
    );
    const next = await run.ego.createTab(fixture.url);
    assert.equal(
      await evaluate(
        run.cdp,
        next.targetId,
        `document.title === "storage seed" ? (window.initialAuth ?? "none") : undefined`,
      ),
      "renewed",
    );
    await run.ego.closeTaskSpace(late.id);
    await shim.ego.closeTaskSpace(isolated.id);
  } finally {
    if (previous === undefined) delete process.env.EGO_LINUX_TASK_SPACE_STORAGE;
    else process.env.EGO_LINUX_TASK_SPACE_STORAGE = previous;
    run?.close();
    shim.close();
    fixture.server.close();
    await stopBrowser().catch(() => {});
    await rm(SANDBOX, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 200,
    }).catch(() => {});
  }
});

test(
  "visible-on-demand requires manual Open and then reuses that window",
  {
    skip: !headed,
  },
  async () => {
    await mkdir(DATA_DIR, { recursive: true });
    await writeFile(join(DATA_DIR, "visible-on-demand"), "");
    const shim = await createEgoShim({ headless: false });
    try {
      const pages = async () =>
        (await shim.cdp.call("Target.getTargets")).targetInfos.filter(
          (target) => target.type === "page",
        );
      const waitForTargetToClose = async (targetId) => {
        const deadline = Date.now() + 2000;
        while ((await pages()).some((page) => page.targetId === targetId)) {
          assert.ok(Date.now() < deadline, `target ${targetId} did not close`);
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      };
      assert.deepEqual(await pages(), []);
      await assert.rejects(
        shim.ego.createTab("about:blank"),
        /ego-browser --open/,
      );
      assert.deepEqual(await pages(), []);

      const cli = fileURLToPath(
        new URL("../bin/ego-browser.mjs", import.meta.url),
      );
      const open = () =>
        promisify(execFile)(process.execPath, [cli, "--open"], {
          timeout: 10000,
        });
      await open();
      const [opened] = await pages();
      assert.ok(opened);
      const windowFor = (targetId) =>
        shim.cdp.call("Browser.getWindowForTarget", { targetId });
      const openedWindow = (await windowFor(opened.targetId)).windowId;
      const space = await shim.ego.createTaskSpace("background agent");
      await open();
      await Promise.all([open(), open()]);
      assert.deepEqual(
        (await pages()).map((page) => page.targetId),
        [opened.targetId],
        "opening from a targetless space reuses the visible tab",
      );
      const { targetId } = await shim.ego.createTab("about:blank");
      assert.notEqual(targetId, opened.targetId);
      assert.equal((await windowFor(targetId)).windowId, openedWindow);
      // The launcher's blank only held the window; a real tab now does.
      await waitForTargetToClose(opened.targetId);

      const focusCalls = [];
      const call = shim.cdp.call.bind(shim.cdp);
      shim.cdp.call = (method, ...args) => {
        if (
          method === "Target.activateTarget" ||
          method === "Page.bringToFront"
        ) {
          focusCalls.push(method);
        }
        return call(method, ...args);
      };
      try {
        await shim.ego.presentTaskSpace(space.id, { focus: true });
        assert.deepEqual(focusCalls, []);
      } finally {
        shim.cdp.call = call;
      }

      await shim.ego.closeTaskSpace(space.id);
      // Closing the last agent tab leaves a blank behind in the same window,
      // because agents could not open a new one.
      await waitForTargetToClose(targetId);
      const remaining = await pages();
      assert.equal(remaining.length, 1);
      assert.equal(remaining[0].url, "about:blank");
      assert.equal(
        (await windowFor(remaining[0].targetId)).windowId,
        openedWindow,
      );
      await shim.cdp.call("Target.closeTarget", {
        targetId: remaining[0].targetId,
      });
      const deadline = Date.now() + 2000;
      while ((await pages()).length && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.deepEqual(await pages(), []);
      await assert.rejects(
        shim.ego.createTab("about:blank"),
        /ego-browser --open/,
      );
      assert.deepEqual(await pages(), []);
      await open();
      assert.equal((await pages()).length, 1);
    } finally {
      shim.close();
      await stopBrowser();
      await rm(SANDBOX, { recursive: true, force: true, maxRetries: 5 });
    }
  },
);
