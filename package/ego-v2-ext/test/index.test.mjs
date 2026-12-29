import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  PRELUDE,
  extendPage,
  extendTask,
  withExtensions,
  wrap,
} from "../src/index.mjs";

function makeRuntime() {
  class Page {
    constructor(label) {
      this.label = label;
    }
  }
  class TaskSpace {
    page(label) {
      return new Page(label);
    }
    async newPage() {
      return new Page("p2");
    }
    async pages() {
      return [new Page("p1"), new Page("p2")];
    }
  }
  return { Page, TaskSpace };
}

describe("v2 extension installer", () => {
  it("keeps the prelude on one line so script line numbers do not move", () => {
    assert.doesNotMatch(PRELUDE, /\n/);
    assert.match(
      PRELUDE,
      /^if\(typeof taskSpace==="function"\)taskSpace=globalThis\.__egoV2Ext\.wrap\(taskSpace\);/,
    );
    const target = {};
    assert.equal(withExtensions("x()", { target }), `${PRELUDE}x()`);
    assert.equal(typeof target.__egoV2Ext.wrap, "function");
  });

  it("runs beforeStatus when the script settles, without moving its lines", async () => {
    const AsyncFunction = (async () => {}).constructor;
    const calls = [];
    const run = (code) =>
      new AsyncFunction(
        "globalThis",
        "log",
        "listTaskSpaces",
        "taskSpace",
        "claimTaskSpace",
        "takeOverTaskSpace",
        `"use strict";\n${code}`,
      )(target, (x) => calls.push(x));
    const target = {};
    const wrapScript = (code) => {
      const text = withExtensions(code, {
        target,
        beforeStatus: async () => calls.push("cleanup"),
      });
      target.__egoV2Ext.installCompat = () => {};
      return text;
    };
    await run(wrapScript('log("work"); // trailing comment'));
    assert.deepEqual(calls.splice(0), ["work", "cleanup"]);
    await run(wrapScript('log("early"); return; log("never")'));
    assert.deepEqual(calls.splice(0), ["early", "cleanup"]);
    await assert.rejects(
      run(wrapScript('throw new Error("mine")')),
      /^Error: mine$/,
    );
    assert.deepEqual(calls.splice(0), ["cleanup"]);
    assert.ok(wrapScript("a()\nb()").startsWith(`${PRELUDE}try{a()\nb()\n`));
    // Scripts that are broken, or that only a wrapper would break or repair.
    for (const script of ["if (x) {", "a() } finally { b()"]) {
      assert.equal(wrapScript(script), PRELUDE + script);
    }
    const twice = "function f() {}\nfunction f() { log('second') }\n";
    // The runtime passes its helpers in as parameters of the script.
    await run(wrapScript("const taskSpace = 1; log('own')"));
    assert.deepEqual(calls.splice(0), ["own", "cleanup"]);
    await run(wrapScript(`${twice}const taskSpace = 1; f(); return`));
    assert.deepEqual(calls.splice(0), ["second", "cleanup"]);
  });

  it("gives scripts require, and leaves an existing one alone", () => {
    const target = {};
    withExtensions("", { target });
    assert.equal(typeof target.require("node:fs").readFileSync, "function");
    const own = () => {};
    const taken = { require: own };
    withExtensions("", { target: taken });
    assert.equal(taken.require, own);
  });

  it("sets the viewport through the page's own CDP session", async () => {
    const calls = [];
    class Page {
      async cdp(...args) {
        calls.push(args);
      }
    }
    const page = extendPage(new Page());
    await page.setViewportSize({ width: 375, height: 812 });
    assert.deepEqual(calls, [
      [
        "Emulation.setDeviceMetricsOverride",
        { width: 375, height: 812, deviceScaleFactor: 0, mobile: false },
      ],
    ]);
    await assert.rejects(page.setViewportSize(375, 812), /width, height/);
  });

  it("cleans up before finish() reports kept Pages, only for keep: all", async () => {
    const calls = [];
    class TaskSpace {
      async finish({ keep }) {
        calls.push(keep);
        return "done";
      }
    }
    const saved = globalThis.__egoV2Ext;
    withExtensions("", { beforeStatus: async () => calls.push("cleanup") });
    try {
      const task = extendTask(new TaskSpace());
      assert.equal(await task.finish({ keep: "all" }), "done");
      await task.finish({ keep: ["p1"] });
      assert.deepEqual(calls, ["cleanup", "all", ["p1"]]);
    } finally {
      globalThis.__egoV2Ext = saved;
    }
  });

  it("extends TaskSpace and every Page it hands out, once per prototype", async () => {
    const { Page, TaskSpace } = makeRuntime();
    const factory = wrap(async () => new TaskSpace());
    const task = await factory("name");
    assert.equal(typeof task.requestUserAction, "function");
    assert.equal(typeof task.loginPreflight, "function");
    const p1 = task.page("p1");
    assert.equal(typeof p1.debug, "function");
    assert.equal(typeof p1.locator, "function");
    assert.equal(typeof p1.fastObserve, "function");
    assert.equal(typeof p1.waitForRequest, "function");
    assert.equal(typeof (await task.newPage()).debug, "function");
    for (const page of await task.pages())
      assert.equal(typeof page.debug, "function");
    // Patching is per prototype: a Page made any other way has it too.
    assert.equal(typeof new Page("popup").debug, "function");
    // A second TaskSpace does not wrap page() twice.
    const before = TaskSpace.prototype.page;
    extendTask(new TaskSpace());
    assert.equal(TaskSpace.prototype.page, before);
  });

  it("never shadows a method the v2 runtime already has", async () => {
    class Page {
      debug() {
        return "upstream";
      }
    }
    class TaskSpace {
      page() {
        return new Page();
      }
    }
    const task = await wrap(async () => new TaskSpace())();
    assert.equal(task.page().debug(), "upstream");
  });

  it("passes non-object results through untouched", async () => {
    assert.equal(await wrap(async () => undefined)(), undefined);
    assert.equal(wrap(undefined), undefined);
  });
});

describe("screenshot hook", () => {
  it("tells the host after the screenshot, and its failure changes nothing", async () => {
    class Page {
      async screenshot() {
        return "/tmp/shot.png";
      }
    }
    class TaskSpace {
      constructor() {
        this.name = "checkout";
      }
      page() {
        return new Page();
      }
    }
    const heard = [];
    withExtensions("", {
      onScreenshot: (page, path, more) => {
        heard.push([path, more.space, more.options]);
        throw new Error("sink broke");
      },
    });
    const page = extendTask(new TaskSpace()).page("p1");
    assert.equal(await page.screenshot({ fullPage: true }), "/tmp/shot.png");
    assert.deepEqual(heard, [
      ["/tmp/shot.png", "checkout", { fullPage: true }],
    ]);
    delete globalThis.__egoV2Ext;
  });
});
