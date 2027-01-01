import assert from "node:assert/strict";
import { test } from "node:test";

import { installSlowLoad } from "../src/slow-load.mjs";

const late = (details) =>
  Object.assign(new Error("page.goto timed out"), {
    code: "EGO_NAVIGATION_TIMEOUT",
    committed: true,
    stopped: false,
    url: "https://slow.test/",
    timeoutMs: 15000,
    ...details,
  });

function slowPage(error, waitForFunction = async () => true) {
  const notes = [];
  class FakePage {
    async goto() {
      if (error) throw error;
      return { popups: [] };
    }
    waitForFunction = waitForFunction;
  }
  installSlowLoad(FakePage.prototype, (text) => notes.push(text));
  return { page: new FakePage(), notes };
}

test("a page whose scripts have run is used although load is missing", async () => {
  const { page, notes } = slowPage(late());
  assert.deepEqual(await page.goto("https://slow.test/"), {});
  assert.equal(notes.length, 1);
  assert.match(notes[0], /slow\.test\/ is usable but still loading/);
});

test("a normal navigation keeps its receipt and says nothing", async () => {
  const { page, notes } = slowPage(null);
  assert.deepEqual(await page.goto("https://a.test/"), { popups: [] });
  assert.deepEqual(notes, []);
});

test("every other failure is still an error", async () => {
  const fails = async (error, waitForFunction, options) => {
    const { page, notes } = slowPage(error, waitForFunction);
    await assert.rejects(page.goto("https://slow.test/", options), error);
    assert.deepEqual(notes, []);
  };
  await fails(late({ committed: false }));
  await fails(late({ stopped: true }));
  await fails(new Error("net::ERR_FAILED"));
  await fails(late(), undefined, { waitUntil: "load" });
  // Parsed, but its own scripts are still on their way: nothing to read yet.
  await fails(late(), async () => {
    throw new Error("page.waitForFunction timed out");
  });
});
