import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { installShots, readOptions } from "../src/shots.mjs";
import { installViewport } from "../src/viewport.mjs";

test("sizes have names, and a phone is a mobile page", () => {
  const { sizes } = readOptions({});
  assert.deepEqual(
    sizes.map(({ name, width, mobile }) => [name, width, mobile]),
    [
      ["phone", 375, true],
      ["desktop", 1280, false],
    ],
  );
  assert.deepEqual(
    readOptions({ sizes: [{ width: 320, height: 700 }] }).sizes,
    [{ name: "320x700", width: 320, height: 700, mobile: true }],
  );
});

test("what cannot be meant is refused before the page is touched", () => {
  for (const [options, message] of [
    [{ select: "#a" }, /unknown option "select"/],
    [{ selector: "" }, /CSS selector/],
    [{ sizes: [] }, /list/],
    [{ sizes: ["watch"] }, /no size "watch"/],
    [{ sizes: ["toString"] }, /no size/],
    [{ sizes: ["phone", "phone"] }, /same name/],
    [{ sizes: [{ name: "../x", width: 9, height: 9 }] }, /file name/],
    [{ sizes: [{ width: 1.5, height: 9 }] }, /whole pixels/],
    [{ colorScheme: "blue" }, /light/],
    [{ dismiss: "No" }, /list of button names/],
    [{ dir: "shots" }, /absolute/],
    [{ timeout: 0 }, /milliseconds/],
  ]) {
    assert.throws(() => readOptions(options), message);
  }
});

test("the page gets its size and its sleep back after a failure", async () => {
  const sent = [];
  class FakePage {
    async evaluate(code) {
      if (code.startsWith("({ width")) {
        return { width: 390, height: 844, zoom: 1, x: 0, y: 40 };
      }
      if (code === "devicePixelRatio") return 1;
      if (code.includes("scrollIntoView")) return null;
      return true;
    }
    async cdp(method, params) {
      sent.push([method, params]);
      return {};
    }
  }
  installShots(FakePage.prototype, (proto, name, fn) => (proto[name] = fn));
  await assert.rejects(
    new FakePage().shots({ selector: "#a", sizes: ["desktop"] }),
    /left the page/,
  );
  const methods = sent.map(([method]) => method);
  assert.ok(methods.includes("Emulation.clearDeviceMetricsOverride"));
  assert.deepEqual(sent.at(-1), [
    "Emulation.setFocusEmulationEnabled",
    { enabled: false },
  ]);
  assert.ok(!methods.includes("Page.captureScreenshot"));
});

test("on a site the owner has zoomed, size and clip are in screen pixels", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ego-shots-unit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sent = [];
  class FakePage {
    async evaluate(code) {
      if (code.startsWith("({ width")) {
        return { width: 1665, height: 987, zoom: 1.5, x: 0, y: 0 };
      }
      if (code === "devicePixelRatio") return 1.5;
      if (code.includes("scrollIntoView")) {
        return { clip: { x: 10, y: 20, width: 100, height: 40 }, tall: false };
      }
      return true;
    }
    async cdp(method, params) {
      sent.push([method, params]);
      return { data: Buffer.from("png").toString("base64") };
    }
  }
  installShots(FakePage.prototype, (proto, name, fn) => (proto[name] = fn));
  const shots = await new FakePage().shots({
    selector: "#a",
    sizes: ["desktop"],
    dir,
  });
  assert.deepEqual(shots, [
    { name: "desktop", path: join(dir, "desktop.png"), width: 100, height: 40 },
  ]);
  const sizes = sent.filter(
    ([method]) => method === "Emulation.setDeviceMetricsOverride",
  );
  assert.deepEqual(
    sizes.map(([, { width, height }]) => [width, height]),
    [
      [1280, 900],
      [1920, 1350],
    ],
  );
  const [, picture] = sent.find(
    ([method]) => method === "Page.captureScreenshot",
  );
  assert.deepEqual(picture.clip, {
    x: 15,
    y: 30,
    width: 150,
    height: 60,
    scale: 1 / 1.5,
  });
});

test("a viewport of the agent's own comes back as it was", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ego-shots-unit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const windowView = { width: 2498, height: 1481, dpr: 1 };
  class FakePage {
    view = windowView;
    async evaluate(code) {
      const { width, height, dpr } = this.view;
      if (code.startsWith("({ width")) {
        return { width, height, zoom: dpr, x: 0, y: 0 };
      }
      if (code === "devicePixelRatio") return dpr;
      if (code.includes("scrollIntoView")) {
        return { clip: { x: 0, y: 0, width: 9, height: 9 }, tall: false };
      }
      return true;
    }
    async cdp(method, params) {
      if (method === "Emulation.clearDeviceMetricsOverride") {
        this.view = windowView;
      }
      if (method === "Emulation.setDeviceMetricsOverride") {
        this.last = params;
        this.view = { ...params, dpr: params.deviceScaleFactor || 1 };
      }
      return { data: "" };
    }
  }
  const define = (proto, name, fn) => (proto[name] = fn);
  installViewport(FakePage.prototype, define);
  installShots(FakePage.prototype, define);

  const page = new FakePage();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.shots({ selector: "#a", dir });
  assert.deepEqual(page.last, {
    width: 390,
    height: 844,
    deviceScaleFactor: 0,
    mobile: false,
  });

  const phone = { width: 375, height: 812, deviceScaleFactor: 3, mobile: true };
  await page.cdp("Emulation.setDeviceMetricsOverride", phone);
  await page.shots({ selector: "#a", dir });
  assert.deepEqual(page.last, phone);
});
