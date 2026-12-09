/**
 * Unit tests for timeout.mjs: page.setDefaultTimeout() on the v2 runtime.
 */
import assert from "node:assert/strict";
import { describe, it, afterEach } from "node:test";
import {
  getDefaultTimeout,
  setDefaultTimeout,
  withDefaultTimeout,
  installDefaultTimeout,
} from "../src/timeout.mjs";

function define(proto, name, fn) {
  if (name in proto) return false;
  Object.defineProperty(proto, name, {
    value: fn,
    writable: true,
    configurable: true,
  });
  return true;
}

function makePage() {
  class FakePage {
    constructor() {
      this.calls = [];
    }
    async goto(...args) {
      this.calls.push(["goto", args]);
    }
    async reload(...args) {
      this.calls.push(["reload", args]);
    }
    async click(...args) {
      this.calls.push(["click", args]);
    }
    async fill(...args) {
      this.calls.push(["fill", args]);
    }
    async waitForFunction(...args) {
      this.calls.push(["waitForFunction", args]);
    }
    async waitForLoadState(...args) {
      this.calls.push(["waitForLoadState", args]);
    }
    async evaluate(...args) {
      this.calls.push(["evaluate", args]);
    }
  }
  installDefaultTimeout(FakePage.prototype, define);
  return new FakePage();
}

describe("timeout.mjs", () => {
  afterEach(() => setDefaultTimeout(undefined));

  it("passes calls through unchanged when no default is set", async () => {
    const page = makePage();
    await page.goto("https://a.test");
    await page.click("#b");
    assert.deepEqual(page.calls, [
      ["goto", ["https://a.test"]],
      ["click", ["#b"]],
    ]);
  });

  it("merges the default into the options argument", async () => {
    const page = makePage();
    page.setDefaultTimeout(8000);
    await page.goto("https://a.test", { waitUntil: "load" });
    await page.fill("#q", "x");
    await page.reload();
    await page.waitForLoadState();
    assert.deepEqual(page.calls, [
      ["goto", ["https://a.test", { waitUntil: "load", timeout: 8000 }]],
      ["fill", ["#q", "x", { timeout: 8000 }]],
      ["reload", [{ timeout: 8000 }]],
      ["waitForLoadState", [undefined, { timeout: 8000 }]],
    ]);
  });

  it("keeps an explicit per-call timeout", async () => {
    const page = makePage();
    page.setDefaultTimeout(8000);
    await page.click("#b", { timeout: 500 });
    assert.deepEqual(page.calls, [["click", ["#b", { timeout: 500 }]]]);
  });

  it("waitForFunction: options are the third argument, two-arg form is left alone", async () => {
    const page = makePage();
    page.setDefaultTimeout(8000);
    await page.waitForFunction("ready");
    await page.waitForFunction((x) => x, 1);
    await page.waitForFunction(() => true, { timeout: 1 });
    assert.deepEqual(page.calls[0][1], ["ready", undefined, { timeout: 8000 }]);
    assert.equal(page.calls[1][1].length, 3);
    assert.deepEqual(page.calls[1][1][2], { timeout: 8000 });
    assert.equal(page.calls[2][1].length, 2);
  });

  it("waitForLoadState with options in the state slot is left for v2 to report", async () => {
    const page = makePage();
    page.setDefaultTimeout(8000);
    await page.waitForLoadState({ timeout: 5000 });
    assert.deepEqual(page.calls, [["waitForLoadState", [{ timeout: 5000 }]]]);
  });

  it("does not touch methods without a timeout option", async () => {
    const page = makePage();
    page.setDefaultTimeout(8000);
    await page.evaluate("1+1");
    assert.deepEqual(page.calls, [["evaluate", ["1+1"]]]);
  });

  it("rejects invalid values and clears with undefined", () => {
    assert.throws(() => setDefaultTimeout(0), /positive number/);
    assert.throws(() => setDefaultTimeout("8000"), /positive number/);
    setDefaultTimeout(3000);
    assert.equal(setDefaultTimeout(undefined), 3000);
    assert.equal(getDefaultTimeout(), undefined);
  });

  it("withDefaultTimeout leaves non-object options alone", () => {
    setDefaultTimeout(1000);
    assert.deepEqual(withDefaultTimeout("goto", ["u", "weird"], 1), [
      "u",
      "weird",
    ]);
  });
});
