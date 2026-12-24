/**
 * Unit tests for compat.mjs v1 compatibility layer.
 * No real browser required — uses fake TaskSpace/Page objects.
 */
import assert from "node:assert/strict";
import { describe, it, beforeEach } from "node:test";
import { installCompat, createCompatInstance } from "../src/compat.mjs";
import { getDefaultTimeout, setDefaultTimeout } from "../src/timeout.mjs";

// ---------------------------------------------------------------------------
// Test helpers: fake v2 runtime objects
// ---------------------------------------------------------------------------

function makeFakeRuntime() {
  let taskCounter = 0;
  const createdSpaces = new Map();

  class FakePage {
    constructor(label) {
      this.label = label;
      this._url = "about:blank";
      this._title = "";
      this.mouse = {
        at: null,
        async move(x, y) {
          this.at = [x, y];
        },
        async click(x, y) {
          this.at = [x, y];
        },
      };
      this.keyboard = {
        pressed: [],
        async press(k) {
          this.pressed.push(k);
        },
      };
    }

    async goto(url) {
      this._url = url;
      this._title = `Title for ${url}`;
    }

    async url() {
      return this._url;
    }

    async title() {
      return this._title;
    }

    async evaluate(expr, arg) {
      if (typeof expr === "function") return expr(arg);
      return eval(expr);
    }

    async snapshot() {
      return `Snapshot of ${this._url}`;
    }

    async info() {
      return { url: this._url, title: this._title };
    }
  }

  class FakeTask {
    constructor(nameOrId) {
      this.spaceId = ++taskCounter;
      this.name = String(nameOrId);
      this.ownership = "agent";
      this._pages = new Map([["p1", new FakePage("p1")]]);
      this._finished = false;
      this._keep = [];
    }

    page(label) {
      if (!this._pages.has(label)) {
        this._pages.set(label, new FakePage(label));
      }
      return this._pages.get(label);
    }

    async pages() {
      return Array.from(this._pages.values());
    }

    async newPage() {
      return this.page(`p${this._pages.size + 1}`);
    }

    async tabs() {
      return Array.from(this._pages.entries()).map(([label, page]) => ({
        label,
        page,
        targetId: `target-${label}`,
        title: page._title,
        url: page._url,
        active: label === "p1",
        openedBy: "agent",
      }));
    }

    async finish({ keep = [] }) {
      this._finished = true;
      this._keep = keep;
    }

    async cdp(method, params) {
      return { method, params, result: "ok" };
    }

    async handOff() {
      return { handedOff: true, spaceId: this.spaceId };
    }
  }

  async function taskSpace(nameOrId) {
    // v2 resolves finished spaces to new ones and numbers to ids.
    for (const [name, task] of createdSpaces) {
      if (task._finished && name === nameOrId) createdSpaces.delete(name);
      else if (task.spaceId === nameOrId) return task;
    }
    const key = String(nameOrId);
    if (!createdSpaces.has(key)) {
      createdSpaces.set(key, new FakeTask(key));
    }
    return createdSpaces.get(key);
  }

  async function claimTaskSpace(nameOrId) {
    return taskSpace(nameOrId);
  }

  async function takeOverTaskSpace(nameOrId) {
    return taskSpace(nameOrId);
  }

  async function listTaskSpaces() {
    return Array.from(createdSpaces.entries()).map(([name, task]) => ({
      id: task.spaceId,
      name,
      ownership: "agent",
    }));
  }

  return {
    taskSpace,
    claimTaskSpace,
    takeOverTaskSpace,
    listTaskSpaces,
    FakePage,
    FakeTask,
    createdSpaces,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("v1 compatibility layer", () => {
  let runtime;

  beforeEach(() => {
    runtime = makeFakeRuntime();
  });

  function createCompat(overrides = {}) {
    return createCompatInstance({
      taskSpace: runtime.taskSpace,
      claimTaskSpace: runtime.claimTaskSpace,
      takeOverTaskSpace: runtime.takeOverTaskSpace,
      listTaskSpaces: runtime.listTaskSpaces,
      ...overrides,
    });
  }

  describe("taskSpaces.useOrCreate", () => {
    it("creates a new task space and returns the task", async () => {
      const { globals } = createCompat();
      const task = await globals.taskSpaces.useOrCreate("test-space");
      assert.ok(task);
      assert.equal(task.name, "test-space");
      assert.ok(typeof task.spaceId === "number");
      assert.ok(task.id === task.spaceId, "task.id aliases spaceId");
    });

    it("returns the same task for repeated calls with same name", async () => {
      const { globals } = createCompat();
      const task1 = await globals.taskSpaces.useOrCreate("same-space");
      const task2 = await globals.taskSpaces.useOrCreate("same-space");
      assert.strictEqual(task1, task2);
    });

    it("sets the task as current and binds global page", async () => {
      const { globals } = createCompat();
      const task = await globals.taskSpaces.useOrCreate("bind-page");
      const page = task.page("p1");
      await page.goto("https://example.com");
      // Global page should be bound to the same page
      assert.ok(globals.page);
      // Accessing page methods should work via proxy
      const url = await globals.page.url();
      assert.equal(url, "https://example.com");
    });
  });

  describe("taskSpaces.run", () => {
    it("runs the function with the task and finishes with keep:[] by default", async () => {
      const { globals } = createCompat();
      let capturedTask = null;
      await globals.taskSpaces.run("run-test", async (task) => {
        capturedTask = task;
        const page = task.page("p1");
        await page.goto("https://run.example.com");
      });
      assert.ok(capturedTask);
      assert.ok(capturedTask._finished);
      assert.deepEqual(capturedTask._keep, []);
    });

    it("respects keep option", async () => {
      const { globals } = createCompat();
      await globals.taskSpaces.run(
        "keep-test",
        async (task) => {
          await task.page("p1").goto("https://keep.example.com");
        },
        { keep: ["p1"] },
      );
      const task = runtime.createdSpaces.get("keep-test");
      assert.ok(task._finished);
      assert.deepEqual(task._keep, ["p1"]);
    });

    it("sets the default timeout for the callback only", async () => {
      const { globals } = createCompat();
      let inside;
      await globals.taskSpaces.run(
        "timeout-test",
        async () => {
          inside = getDefaultTimeout();
        },
        { timeout: 5000 },
      );
      assert.equal(inside, 5000);
      assert.equal(getDefaultTimeout(), undefined);
    });

    it("restores the default timeout when the callback throws", async () => {
      const { globals } = createCompat();
      await assert.rejects(
        globals.taskSpaces.run(
          "timeout-throw",
          async () => {
            throw new Error("boom");
          },
          { timeout: 4000 },
        ),
        /boom/,
      );
      assert.equal(getDefaultTimeout(), undefined);
    });

    it("rejects an invalid timeout before creating a space", async () => {
      const { globals } = createCompat();
      await assert.rejects(
        globals.taskSpaces.run("timeout-bad", async () => {}, { timeout: -1 }),
        /positive number of milliseconds/,
      );
      assert.equal(runtime.createdSpaces.size, 0);
    });

    it("page.setDefaultTimeout works before any page exists and opens no space", () => {
      const { globals } = createCompat();
      globals.page.setDefaultTimeout(7000);
      assert.equal(getDefaultTimeout(), 7000);
      assert.equal(runtime.createdSpaces.size, 0);
      setDefaultTimeout(undefined);
    });

    it("asks the port to clean up a failed one-shot run without hiding the original error", async () => {
      const tried = [];
      const { globals } = createCompat({
        prepareFailedTaskSpaceCleanup: () => async (id) => {
          tried.push(id);
          throw new Error("transport lost during cleanup");
        },
      });
      const original = new Error("navigation timed out");
      await assert.rejects(
        globals.taskSpaces.run("retry", async () => {
          throw original;
        }),
        (error) => error === original,
      );
      assert.deepEqual(tried, [runtime.createdSpaces.get("retry").spaceId]);
    });

    it("does not request failure cleanup for a handoff, hard stop, or an explicitly kept space", async () => {
      const tried = [];
      const { globals } = createCompat({
        prepareFailedTaskSpaceCleanup: () => async (id) => tried.push(id),
      });
      for (const [name, options, ownership, message] of [
        ["handoff", {}, "agentDelegatedToUser", "test failure"],
        ["hard stop", {}, "agent", "EGO_TASK_SPACE: user is controlling"],
        ["debug", { complete: false }, "agent", "test failure"],
        ["keep", { keep: ["p1"] }, "agent", "test failure"],
      ]) {
        const original = new Error(message);
        await assert.rejects(
          globals.taskSpaces.run(
            name,
            async (task) => {
              task.ownership = ownership;
              throw original;
            },
            options,
          ),
          (error) => error === original,
        );
      }
      assert.deepEqual(tried, []);
    });

    it("keeps a retained task reusable, and retries a cleaned-up task in a fresh space", async () => {
      const tried = [];
      const { globals } = createCompat({
        prepareFailedTaskSpaceCleanup: () => async (id) => {
          tried.push(id);
          if (runtime.createdSpaces.get("retry")?.spaceId !== id) return false;
          runtime.createdSpaces.delete("retry");
          return true;
        },
      });
      const original = new Error("test failure");
      const fail = async () => {
        throw original;
      };
      const { task: retained } = await globals.taskSpaces.run(
        "retain",
        async () => {},
        { complete: false },
      );
      await assert.rejects(
        globals.taskSpaces.run("retain", fail),
        (error) => error === original,
      );
      assert.equal(await globals.taskSpaces.useOrCreate("retain"), retained);
      assert.deepEqual(tried, []);

      await assert.rejects(
        globals.taskSpaces.run("not closed", fail),
        (error) => error === original,
      );
      assert.equal(
        await globals.taskSpaces.useOrCreate("not closed"),
        runtime.createdSpaces.get("not closed"),
      );

      await assert.rejects(
        globals.taskSpaces.run("retry", fail),
        (error) => error === original,
      );
      const retry = await globals.taskSpaces.useOrCreate("retry");
      assert.notEqual(retry.spaceId, tried.at(-1));
      assert.equal(retry, runtime.createdSpaces.get("retry"));
    });

    it("restores the scoped timeout if the keep option cannot be read", async () => {
      const { globals } = createCompat();
      await assert.rejects(
        globals.taskSpaces.run("bad keep", async () => {}, {
          timeout: 5000,
          get keep() {
            throw new Error("bad keep option");
          },
        }),
        /bad keep option/,
      );
      assert.equal(getDefaultTimeout(), undefined);
      assert.equal(runtime.createdSpaces.get("bad keep")._finished, false);
    });

    it("resolves keep after the callback and ignores it for incomplete runs", async () => {
      const { globals } = createCompat();
      const options = {};
      const { task } = await globals.taskSpaces.run(
        "late keep",
        async () => {
          options.keep = ["p1"];
        },
        options,
      );
      assert.deepEqual(task._keep, ["p1"]);
      await globals.taskSpaces.run("hold", async () => {}, {
        complete: false,
        get keep() {
          assert.fail("unused keep option");
        },
      });
    });

    it("a shared task cannot be closed by the run that originally opened it", async () => {
      const tried = [];
      const { globals } = createCompat({
        prepareFailedTaskSpaceCleanup: () => async (id) => {
          tried.push(id);
          return true;
        },
      });
      await assert.rejects(
        globals.taskSpaces.run("shared", async (original) => {
          const { task } = await globals.taskSpaces.run(
            "shared",
            async () => {},
            { complete: false },
          );
          assert.equal(task, original);
          throw new Error("outer failure");
        }),
        /outer failure/,
      );
      assert.equal(
        await globals.taskSpaces.useOrCreate("shared"),
        runtime.createdSpaces.get("shared"),
      );
      assert.deepEqual(tried, []);
    });

    it("waits for in-flight failure cleanup before acquiring the same name", async () => {
      const started = Promise.withResolvers();
      const finish = Promise.withResolvers();
      const { globals } = createCompat({
        prepareFailedTaskSpaceCleanup: () => async (id) => {
          started.resolve(id);
          await finish.promise;
          runtime.createdSpaces.delete("shared");
          return true;
        },
      });
      const failed = assert.rejects(
        globals.taskSpaces.run(
          "shared",
          async () => {
            throw new Error("outer failure");
          },
          { timeout: 200 },
        ),
        /outer failure/,
      );
      const oldId = await started.promise;
      let acquired = false;
      const reopened = globals.taskSpaces.run(
        "shared",
        async (task) => {
          acquired = true;
          assert.equal(getDefaultTimeout(), 500);
          return task;
        },
        { timeout: 500, complete: false },
      );
      await new Promise((resolve) => setImmediate(resolve));
      try {
        assert.equal(acquired, false);
      } finally {
        finish.resolve();
      }
      assert.notEqual((await reopened).task.spaceId, oldId);
      await failed;
      assert.equal(getDefaultTimeout(), undefined);
    });

    it("forgets the cached handle when cleanup fails after removing the space", async () => {
      const original = new Error("navigation failure");
      const { globals } = createCompat({
        prepareFailedTaskSpaceCleanup: () => async () => {
          runtime.createdSpaces.delete("partial cleanup");
          throw new Error("state write failed");
        },
      });
      let oldId;
      await assert.rejects(
        globals.taskSpaces.run("partial cleanup", async (task) => {
          oldId = task.spaceId;
          throw original;
        }),
        (error) => error === original,
      );
      assert.notEqual(
        (await globals.taskSpaces.useOrCreate("partial cleanup")).spaceId,
        oldId,
      );
    });

    it("keeps the existing behavior on runtimes without failure cleanup", async () => {
      const { globals } = createCompat();
      let error;
      try {
        await globals.taskSpaces.run("error-test", async (task) => {
          await task.page("p1").goto("https://error.example.com");
          throw new Error("Intentional error");
        });
      } catch (e) {
        error = e;
      }
      assert.ok(error);
      assert.equal(error.message, "Intentional error");
      const task = runtime.createdSpaces.get("error-test");
      assert.equal(
        task._finished,
        false,
        "finish should not be called on error",
      );
    });
  });

  describe("taskSpaces.complete", () => {
    it("finishes the current task with keep option", async () => {
      const { globals } = createCompat();
      await globals.taskSpaces.useOrCreate("complete-test");
      await globals.taskSpaces.complete(undefined, { keep: ["p1"] });
      const task = runtime.createdSpaces.get("complete-test");
      assert.ok(task._finished);
      assert.deepEqual(task._keep, ["p1"]);
    });

    it("can complete a specific named task space", async () => {
      const { globals } = createCompat();
      await globals.taskSpaces.useOrCreate("first");
      await globals.taskSpaces.useOrCreate("second");
      await globals.taskSpaces.complete("first", { keep: [] });
      const task = runtime.createdSpaces.get("first");
      assert.ok(task._finished);
    });

    it("throws if no active task space", async () => {
      const { globals } = createCompat(); // Fresh instance, no task created yet
      await assert.rejects(
        globals.taskSpaces.complete(),
        /No active task space/,
      );
    });
  });

  describe("taskSpaces.list", () => {
    it("returns list of task spaces", async () => {
      const { globals } = createCompat();
      await globals.taskSpaces.useOrCreate("list-1");
      await globals.taskSpaces.useOrCreate("list-2");
      const list = await globals.taskSpaces.list();
      assert.equal(list.length, 2);
      assert.ok(list.some((s) => s.name === "list-1"));
      assert.ok(list.some((s) => s.name === "list-2"));
    });
  });

  describe("taskSpaces.handOff / takeOver / claim", () => {
    it("handOff delegates to current task", async () => {
      const { globals } = createCompat();
      await globals.taskSpaces.useOrCreate("handoff-test");
      const result = await globals.taskSpaces.handOff();
      assert.deepEqual(result, { done: true });
    });

    it("takeOver creates/returns task and sets as current", async () => {
      const { globals } = createCompat();
      const task = await globals.taskSpaces.takeOver("takeover-test");
      assert.ok(task);
      assert.equal(task.name, "takeover-test");
      // Should be current now
      const task2 = await globals.taskSpaces.useOrCreate();
      assert.strictEqual(task, task2);
    });

    it("claim creates/returns task and sets as current", async () => {
      const { globals } = createCompat();
      const task = await globals.taskSpaces.claim("claim-test");
      assert.ok(task);
      assert.equal(task.name, "claim-test");
    });
  });

  describe("taskSpaces.isHardStopError", () => {
    it("returns true for user controlling message", () => {
      const { globals } = createCompat();
      const err = new Error("user is controlling the browser");
      assert.ok(globals.taskSpaces.isHardStopError(err));
    });

    it("returns true for EGO_TASK_SPACE in message", () => {
      const { globals } = createCompat();
      const err = new Error("EGO_TASK_SPACE hard stop");
      assert.ok(globals.taskSpaces.isHardStopError(err));
    });

    it("returns true for EGO_TASK_SPACE_HARD_STOP code", () => {
      const { globals } = createCompat();
      const err = new Error("stopped");
      err.code = "EGO_TASK_SPACE_HARD_STOP";
      assert.ok(globals.taskSpaces.isHardStopError(err));
    });

    it("returns true for EGO_USER_CONTROL code", () => {
      const { globals } = createCompat();
      const err = new Error("stopped");
      err.code = "EGO_USER_CONTROL";
      assert.ok(globals.taskSpaces.isHardStopError(err));
    });

    it("returns false for regular errors", () => {
      const { globals } = createCompat();
      const err = new Error("navigation timeout");
      assert.equal(globals.taskSpaces.isHardStopError(err), false);
    });

    it("returns false for null/undefined", () => {
      const { globals } = createCompat();
      assert.equal(globals.taskSpaces.isHardStopError(null), false);
      assert.equal(globals.taskSpaces.isHardStopError(undefined), false);
    });
  });

  describe("global page proxy", () => {
    it("retries a failed implicit run without closing the other thread", async () => {
      const started = Promise.withResolvers();
      const finish = Promise.withResolvers();
      const { globals } = createCompat({
        codexThreadId: "first",
        prepareFailedTaskSpaceCleanup: () => async (id) => {
          started.resolve(id);
          await finish.promise;
          for (const [name, task] of runtime.createdSpaces) {
            if (task.spaceId === id) return runtime.createdSpaces.delete(name);
          }
          return false;
        },
      });
      const other = createCompat({ codexThreadId: "other" }).globals;
      await other.page.goto("https://signup.example.com");
      const failed = assert.rejects(
        globals.taskSpaces.run(undefined, async () => {
          throw new Error("failed check");
        }),
        /failed check/,
      );
      const oldId = await started.promise;
      let acquired = false;
      const retry = globals.taskSpaces.useOrCreate().then((task) => {
        acquired = true;
        return task;
      });
      await new Promise((resolve) => setImmediate(resolve));
      try {
        assert.equal(acquired, false);
      } finally {
        finish.resolve();
      }
      await failed;
      assert.notEqual((await retry).spaceId, oldId);
      const resumed = createCompat({ codexThreadId: "other" }).globals;
      assert.equal(await resumed.page.url(), "https://signup.example.com");
    });

    it("keeps implicit pages separate across Codex threads and reuses them within a thread", async () => {
      const session = (codexThreadId) =>
        createCompat({ codexThreadId }).globals;
      const first = session("first");
      const other = session("other");
      await first.page.goto("https://signup.example.com");
      await other.page.goto("https://checks.example.com");
      assert.equal(
        await session("first").page.url(),
        "https://signup.example.com",
      );
      assert.equal(await other.page.url(), "https://checks.example.com");
      await other.taskSpaces.useOrCreate("explicit");
      await first.taskSpaces.useOrCreate("explicit");
      assert.equal(runtime.createdSpaces.size, 3);
    });

    it("auto-creates default task space on first method call", async () => {
      const { globals } = createCompat(); // Fresh instance
      // This should auto-create "default" space and navigate
      await globals.page.goto("https://auto.example.com");
      const task = runtime.createdSpaces.get("default");
      assert.ok(task);
      const page = task.page("p1");
      const url = await page.url();
      assert.equal(url, "https://auto.example.com");
    });

    it("page.evaluate works", async () => {
      const { globals } = createCompat();
      await globals.taskSpaces.useOrCreate("eval-test");
      const result = await globals.page.evaluate((x) => x * 2, 5);
      assert.equal(result, 10);
    });

    it("page.info returns {url, title}", async () => {
      const { globals } = createCompat();
      await globals.taskSpaces.useOrCreate("info-test");
      const task = await globals.taskSpaces.useOrCreate("info-test");
      const page = task.page("p1");
      await page.goto("https://info.example.com");
      const info = await globals.page.info();
      assert.equal(info.url, "https://info.example.com");
      assert.equal(info.title, "Title for https://info.example.com");
    });
  });

  describe("global browser", () => {
    it("openOrReuseTab navigates and returns page", async () => {
      const { globals } = createCompat();
      const page = await globals.browser.openOrReuseTab(
        "https://browser.example.com",
      );
      assert.ok(page);
      const url = await page.url();
      assert.equal(url, "https://browser.example.com");
    });

    it("currentTab returns current page", async () => {
      const { globals } = createCompat();
      await globals.taskSpaces.useOrCreate("tab-test");
      const page = globals.browser.currentTab();
      assert.ok(page);
      assert.equal(page.label, "p1");
    });

    it("newPage opens a tab and works in it", async () => {
      const { globals } = createCompat();
      await globals.taskSpaces.useOrCreate("new-page");
      const first = globals.browser.currentTab();
      const page = await globals.browser.newPage();
      assert.notStrictEqual(page, first);
      assert.strictEqual(globals.browser.currentTab(), page);
      const opened = await globals.browser.newPage("https://new.example.com");
      assert.equal(await opened.url(), "https://new.example.com");
    });

    it("bringToFront shows a space and passes on whether it is visible", async () => {
      const shown = [];
      const { globals } = createCompat({
        presentTaskSpace: async (...args) => {
          shown.push(args);
          return { done: true, visible: false, reason: "headless" };
        },
      });
      await assert.rejects(globals.taskSpaces.bringToFront(), /No active/);
      const task = await globals.taskSpaces.useOrCreate("front");
      const result = await globals.taskSpaces.bringToFront("front");
      assert.deepEqual(shown, [[task.spaceId, { keepPause: true }]]);
      assert.equal(result.visible, false);
    });

    it("listTabs returns tabs from current task", async () => {
      const { globals } = createCompat();
      await globals.taskSpaces.useOrCreate("tabs-test");
      // Need to access page first to create it
      const task = await globals.taskSpaces.useOrCreate("tabs-test");
      await task.page("p1");
      const tabs = await globals.browser.listTabs();
      assert.ok(Array.isArray(tabs));
      assert.ok(tabs.length >= 1);
    });
  });

  describe("global cdp", () => {
    it("delegates to current task cdp", async () => {
      const { globals } = createCompat();
      await globals.taskSpaces.useOrCreate("cdp-test");
      const result = await globals.cdp("Runtime.evaluate", {
        expression: "1+1",
      });
      assert.equal(result.method, "Runtime.evaluate");
      assert.deepEqual(result.params, { expression: "1+1" });
    });
  });

  describe("global site", () => {
    it("site.goto navigates page", async () => {
      const { globals } = createCompat(); // Fresh instance
      await globals.site.goto("https://site.example.com");
      const task = runtime.createdSpaces.get("default");
      assert.ok(task);
      const page = task.page("p1");
      const url = await page.url();
      assert.equal(url, "https://site.example.com");
    });
  });

  describe("never shadows existing globals", () => {
    it("does not overwrite existing page global", () => {
      const existingPage = { custom: "page" };
      const target = {
        page: existingPage,
        fetch: globalThis.fetch,
        __egoV2Ext: {},
      };
      installCompat.call(target, {
        taskSpace: runtime.taskSpace,
        claimTaskSpace: runtime.claimTaskSpace,
        takeOverTaskSpace: runtime.takeOverTaskSpace,
        listTaskSpaces: runtime.listTaskSpaces,
      });
      assert.strictEqual(target.page, existingPage);
    });

    it("does not overwrite existing taskSpaces global", () => {
      const existingTaskSpaces = { custom: "taskSpaces" };
      const target = {
        taskSpaces: existingTaskSpaces,
        fetch: globalThis.fetch,
        __egoV2Ext: {},
      };
      installCompat.call(target, {
        taskSpace: runtime.taskSpace,
        claimTaskSpace: runtime.claimTaskSpace,
        takeOverTaskSpace: runtime.takeOverTaskSpace,
        listTaskSpaces: runtime.listTaskSpaces,
      });
      assert.strictEqual(target.taskSpaces, existingTaskSpaces);
    });
  });
});

describe("PRELUDE integration", () => {
  it("uses the Codex thread from the environment when installing compat", async () => {
    const saved = process.env.CODEX_THREAD_ID;
    const runtime = makeFakeRuntime();
    try {
      process.env.CODEX_THREAD_ID = "signup";
      await installCompat(runtime).page.goto("https://signup.example.com");
      process.env.CODEX_THREAD_ID = "check";
      await installCompat(runtime).page.goto("https://checks.example.com");
      assert.equal(runtime.createdSpaces.size, 2);
    } finally {
      if (saved === undefined) delete process.env.CODEX_THREAD_ID;
      else process.env.CODEX_THREAD_ID = saved;
    }
  });

  it("PRELUDE contains installCompat call and no newlines", async () => {
    const { PRELUDE } = await import("../src/index.mjs");
    assert.doesNotMatch(PRELUDE, /\n/);
    assert.match(PRELUDE, /installCompat/);
    assert.match(PRELUDE, /taskSpace/);
    assert.match(PRELUDE, /claimTaskSpace/);
    assert.match(PRELUDE, /takeOverTaskSpace/);
    assert.match(PRELUDE, /listTaskSpaces/);
  });

  it("withExtensions includes installCompat in target", async () => {
    const { withExtensions } = await import("../src/index.mjs");
    const target = {};
    const code = withExtensions("console.log('test')", { target });
    assert.ok(target.__egoV2Ext.installCompat);
    assert.equal(typeof target.__egoV2Ext.installCompat, "function");
    assert.match(code, /installCompat/);
  });
});

describe("page.evaluate argument forwarding", () => {
  it("forwards only the arguments given (v2 rejects an explicit undefined arg)", async () => {
    const { createCompatInstance } = await import("../src/compat.mjs");
    const seen = [];
    const fakePage = {
      evaluate: (...a) => {
        seen.push(a.length);
        return "ok";
      },
    };
    const fakeTask = {
      spaceId: 1,
      page: () => fakePage,
      finish: async () => {},
      tabs: async () => [],
      cdp: async () => {},
    };
    const { globals } = createCompatInstance({
      taskSpace: async () => fakeTask,
      claimTaskSpace: async () => fakeTask,
      takeOverTaskSpace: async () => fakeTask,
      listTaskSpaces: async () => [],
    });
    await globals.page.evaluate("document.title");
    await globals.page.evaluate((x) => x, 1);
    assert.deepEqual(seen, [1, 2]);
  });
});

describe("finish keep mapping (v1 boolean → v2 policy)", () => {
  it("maps keep:false → [] and keep:true → 'all'", async () => {
    const { createCompatInstance } = await import("../src/compat.mjs");
    const seen = [];
    const fakePage = { evaluate: () => "ok" };
    const fakeTask = {
      spaceId: 1,
      name: "a",
      ownership: "agent",
      page: () => fakePage,
      finish: async (o) => {
        seen.push(o.keep);
      },
      tabs: async () => [],
      cdp: async () => {},
    };
    const { globals } = createCompatInstance({
      taskSpace: async () => fakeTask,
      claimTaskSpace: async () => fakeTask,
      takeOverTaskSpace: async () => fakeTask,
      listTaskSpaces: async () => [],
    });
    await globals.taskSpaces.run("a", async () => {}, { keep: false });
    await globals.taskSpaces.run("a", async () => {}, { keep: true });
    await globals.taskSpaces.run("a", async () => {});
    await globals.taskSpaces.useOrCreate("a"); // run() cleared the finished task
    await globals.taskSpaces.complete("a", { keep: ["p1"] });
    assert.deepEqual(seen, [[], "all", [], ["p1"]]);
  });
});

describe("review regressions", () => {
  let runtime;
  let globals;
  let internals;

  beforeEach(() => {
    runtime = makeFakeRuntime();
    ({ globals, _internals: internals } = createCompatInstance(runtime));
  });

  it("HIGH 1: lazy mouse/keyboard create the default space on first use", async () => {
    const { mouse, keyboard } = globals.page;
    assert.equal(runtime.createdSpaces.size, 0, "property access stays lazy");
    await Promise.all([mouse.click(1, 2), keyboard.press("Tab")]);
    const page = runtime.createdSpaces.get("default").page("p1");
    assert.deepEqual(page.mouse.at, [1, 2]);
    assert.deepEqual(page.keyboard.pressed, ["Tab"]);
    assert.equal(runtime.createdSpaces.size, 1);
  });

  it("HIGH 1: locator and getBy* are synchronous before a task exists", async () => {
    const locator = globals.page.locator("#x");
    assert.equal(typeof locator.click, "function");
    assert.equal(
      typeof globals.page.getByRole("button").first().click,
      "function",
    );
    assert.equal(runtime.createdSpaces.size, 0);
    assert.equal(JSON.stringify(globals.page), "{}");
    const clicked = [];
    runtime.FakePage.prototype.click = async function (s) {
      clicked.push(s);
    };
    await locator.click();
    assert.deepEqual(clicked, ["#x"]);
  });

  it("HIGH 1: once a task exists every property comes from the real Page", async () => {
    const task = await globals.taskSpaces.useOrCreate("real");
    const real = task.page("p1");
    real.locator = (s) => ({ sync: s, self: this });
    real.custom = 42;
    assert.strictEqual(globals.page.mouse, real.mouse);
    assert.strictEqual(globals.page.keyboard, real.keyboard);
    assert.equal(globals.page.locator("#y").sync, "#y");
    assert.equal(globals.page.custom, 42);
  });

  it("HIGH 2: run() and complete() clear the finished task", async () => {
    const first = await globals.taskSpaces.run("a", async () => {});
    assert.equal(internals.getCurrentTask(), null);
    const second = await globals.taskSpaces.run("a", async () => {});
    assert.notStrictEqual(second.task, first.task);

    await globals.taskSpaces.useOrCreate("b");
    await globals.taskSpaces.complete("b", { keep: false });
    assert.equal(internals.getCurrentTask(), null);
    await globals.page.goto("https://after.example.com");
    assert.ok(runtime.createdSpaces.has("default"));
  });

  it("HIGH 3: run() skips finish for complete:false and non-agent spaces", async () => {
    const kept = await globals.taskSpaces.run("open", async () => {}, {
      complete: false,
    });
    assert.equal(kept.task._finished, false);
    assert.deepEqual(kept.completion, { done: false, skipped: "disabled" });

    const task = await globals.taskSpaces.useOrCreate("theirs");
    task.ownership = "user";
    const skipped = await globals.taskSpaces.run("theirs", async () => {});
    assert.equal(task._finished, false);
    assert.deepEqual(skipped.completion, {
      done: false,
      skipped: "user-owned",
    });
  });

  it("HIGH 4: run() returns { task, result, completion }", async () => {
    const out = await globals.taskSpaces.run("shape", async () => 7);
    assert.equal(out.result, 7);
    assert.equal(out.task.name, "shape");
    assert.equal(out.completion.done, true);
  });

  it("complete() does not create unknown spaces and requires keep", async () => {
    await assert.rejects(
      globals.taskSpaces.complete("nope", { keep: false }),
      /task space not found/,
    );
    assert.equal(runtime.createdSpaces.size, 0);
    await globals.taskSpaces.useOrCreate("k");
    await assert.rejects(globals.taskSpaces.complete("k"), /requires \{ keep/);
  });

  it("handOff(name) targets that space, not the current one", async () => {
    const first = await globals.taskSpaces.useOrCreate("one");
    const second = await globals.taskSpaces.useOrCreate("two");
    const handed = [];
    first.handOff = async () => handed.push("one");
    second.handOff = async () => handed.push("two");
    await globals.taskSpaces.handOff("one");
    assert.deepEqual(handed, ["one"]);
  });

  it("page and browser follow the active Page, with or without p1", async () => {
    const task = await runtime.taskSpace("no-p1");
    task._pages = new Map();
    await globals.taskSpaces.useOrCreate("no-p1");
    await globals.page.goto("https://one.example.com/");
    const first = globals.browser.currentTab();
    const second = await globals.browser.openOrReuseTab(
      "https://two.example.com/",
    );
    assert.notStrictEqual(second, first);
    assert.equal(await globals.page.url(), "https://two.example.com/");
    assert.strictEqual(
      await globals.browser.openOrReuseTab("https://one.example.com"),
      first,
    );
    await globals.browser.switchTab(second.label);
    assert.strictEqual(globals.browser.currentTab(), second);
  });

  it("listTaskSpaces is not treated as a TaskSpace factory", async () => {
    const { TASK_FACTORIES } = await import("../src/index.mjs");
    assert.ok(!TASK_FACTORIES.includes("listTaskSpaces"));
  });

  it("PRELUDE runs with and without the optional helpers in scope", async () => {
    const { PRELUDE, TASK_FACTORIES } = await import("../src/index.mjs");
    const names = [...TASK_FACTORIES, "listTaskSpaces"];
    const optional = ["createTaskSpace", "useTaskSpace", "siteSkills"];
    for (const withOptional of [false, true]) {
      const inputs = withOptional
        ? [...names, "siteSkills"]
        : names.filter((name) => !optional.includes(name));
      const wrapped = [];
      let seen;
      new Function("globalThis", ...inputs, `"use strict";${PRELUDE}`)(
        {
          __egoV2Ext: {
            wrap: (f) => (wrapped.push(f.name), f),
            installCompat: (helpers) => (seen = helpers),
          },
        },
        ...inputs.map((name) => ({ [name]() {} })[name]),
      );
      assert.deepEqual(
        wrapped,
        TASK_FACTORIES.filter((name) => inputs.includes(name)),
      );
      assert.equal(
        typeof seen.siteSkills,
        withOptional ? "function" : "undefined",
      );
      assert.equal(seen.serverFetch, undefined);
    }
  });
});
