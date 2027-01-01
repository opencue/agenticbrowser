import { test } from "node:test";
import assert from "node:assert/strict";
import { currentCloseMinutes, pageActivity, wrapSpaceFactory } from "../src/space-idle.mjs";

test("port options survive async calls without leaking to another task", async () => {
  class Task {
    async handOff() { return currentCloseMinutes(); }
  }
  const create = wrapSpaceFactory(async (name, options) => {
    await Promise.resolve();
    assert.deepEqual(options, { profileId: "Default" });
    assert.equal(currentCloseMinutes(), Number(name));
    return new Task();
  }, true);
  const [a, b] = await Promise.all([3, 5].map((n) =>
    create(String(n), { profileId: "Default", closeAfterMinutes: n }),
  ));
  assert.equal(await a.handOff({ closeAfterMinutes: 9 }), 9);
  assert.equal(await b.handOff(), undefined);
  assert.equal(currentCloseMinutes(), undefined);
});

test("listeners survive repeated reads and protect edits and playback", (t) => {
  let now = 100;
  t.mock.method(Date, "now", () => now);
  const listeners = new Map();
  const field = { matches: (s) => s.includes("textarea"), value: "", defaultValue: "" };
  const media = { matches: (s) => s.includes("video"), paused: true };
  const doc = {
    defaultView: {
      performance: { timeOrigin: 1 },
      addEventListener: (event, fn) => listeners.set(event, fn),
    },
    querySelectorAll: () => [field, media],
    visibilityState: "hidden",
  };
  assert.equal(pageActivity(doc).busy, false);
  for (const event of ["click", "keydown", "scroll", "visibilitychange"]) {
    now++;
    listeners.get(event)();
    assert.equal(pageActivity(doc).at, now);
  }
  field.value = "unsent";
  assert.equal(pageActivity(doc).busy, true);
  field.value = "";
  media.paused = false;
  assert.equal(pageActivity(doc).busy, true);
});
