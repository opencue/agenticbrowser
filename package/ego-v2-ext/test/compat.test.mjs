/**
 * Unit tests for compat.mjs v1 compatibility layer.
 * No real browser required — uses fake TaskSpace/Page objects.
 */
import assert from "node:assert/strict";
import { describe, it, beforeEach } from "node:test";
import { installCompat, createCompatInstance } from "../src/compat.mjs";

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
      this._defaultTimeout = 30000;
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

    setDefaultTimeout(ms) {
      this._defaultTimeout = ms;
    }

    async info() {
      return { url: this._url, title: this._title };
    }
  }

  class FakeTask {
    constructor(nameOrId) {
      this.spaceId = ++taskCounter;
      this.name = String(nameOrId);
      this.pages = new Map();
      this._finished = false;
      this._keep = [];
    }

    page(label) {
      if (!this.pages.has(label)) {
        this.pages.set(label, new FakePage(label));
      }
      return this.pages.get(label);
    }

    async tabs() {
      return Array.from(this.pages.entries()).map(([label, page]) => ({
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

  function createCompat() {
    return createCompatInstance({
      taskSpace: runtime.taskSpace,
      claimTaskSpace: runtime.claimTaskSpace,
      takeOverTaskSpace: runtime.takeOverTaskSpace,
      listTaskSpaces: runtime.listTaskSpaces,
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
      await globals.taskSpaces.run("keep-test", async (task) => {
        await task.page("p1").goto("https://keep.example.com");
      }, { keep: ["p1"] });
      const task = runtime.createdSpaces.get("keep-test");
      assert.ok(task._finished);
      assert.deepEqual(task._keep, ["p1"]);
    });

    it("applies timeout to page.setDefaultTimeout if provided", async () => {
      const { globals } = createCompat();
      await globals.taskSpaces.run("timeout-test", async (task) => {
        const page = task.page("p1");
        assert.equal(page._defaultTimeout, 5000);
      }, { timeout: 5000 });
    });

    it("does NOT call finish on error", async () => {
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
      assert.equal(task._finished, false, "finish should not be called on error");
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
        /No active task space/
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
      assert.ok(result.handedOff);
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

    it("page.setDefaultTimeout works", async () => {
      const { globals } = createCompat(); // Fresh instance
      // setDefaultTimeout on proxy should auto-create task and delegate
      await globals.page.setDefaultTimeout(10000);
      const task = runtime.createdSpaces.get("default");
      assert.ok(task);
      const page = task.page("p1");
      assert.equal(page._defaultTimeout, 10000);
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
      const page = await globals.browser.openOrReuseTab("https://browser.example.com");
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
      const result = await globals.cdp("Runtime.evaluate", { expression: "1+1" });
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
      const target = { page: existingPage, fetch: globalThis.fetch, __egoV2Ext: {} };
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
      const target = { taskSpaces: existingTaskSpaces, fetch: globalThis.fetch, __egoV2Ext: {} };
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
    const code = withExtensions("console.log('test')", target);
    assert.ok(target.__egoV2Ext.installCompat);
    assert.equal(typeof target.__egoV2Ext.installCompat, "function");
    assert.match(code, /installCompat/);
  });
});

describe("page.evaluate argument forwarding", () => {
  it("forwards only the arguments given (v2 rejects an explicit undefined arg)", async () => {
    const { createCompatInstance } = await import("../src/compat.mjs");
    const seen = [];
    const fakePage = { evaluate: (...a) => { seen.push(a.length); return "ok"; } };
    const fakeTask = { spaceId: 1, page: () => fakePage, finish: async () => {}, tabs: async () => [], cdp: async () => {} };
    const { globals } = createCompatInstance({ taskSpace: async () => fakeTask, claimTaskSpace: async () => fakeTask, takeOverTaskSpace: async () => fakeTask, listTaskSpaces: async () => [] });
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
    const fakeTask = { spaceId: 1, page: () => fakePage, finish: async (o) => { seen.push(o.keep); }, tabs: async () => [], cdp: async () => {} };
    const { globals } = createCompatInstance({ taskSpace: async () => fakeTask, claimTaskSpace: async () => fakeTask, takeOverTaskSpace: async () => fakeTask, listTaskSpaces: async () => [] });
    await globals.taskSpaces.run("a", async () => {}, { keep: false });
    await globals.taskSpaces.run("a", async () => {}, { keep: true });
    await globals.taskSpaces.run("a", async () => {});
    await globals.taskSpaces.complete("a", { keep: ["p1"] });
    assert.deepEqual(seen, [[], "all", [], ["p1"]]);
  });
});
