import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { alignRows, readCompareOptions } from "../src/compare-shots.mjs";
import { installShots, readOptions } from "../src/shots.mjs";
import { installViewport } from "../src/viewport.mjs";

/** The step that a piece of page code asks for, such as "settle". */
const step = (code) => /\)\(\)\)\.(\w+)\(/.exec(code)?.[1];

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
    [{ moment: -1 }, /moment/],
    [{ saved: "dark" }, /saved is/],
    [{ saved: { theme: 1 } }, /saved is/],
    [{ saved: { theme: "dark" }, reload: false }, /needs reload/],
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
      if (step(code) === "settle") return null;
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
    /does not stand still/,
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
      if (["settle", "ready", "where"].includes(step(code))) {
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
      if (["settle", "ready", "where"].includes(step(code))) {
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

test("what is pretended to be saved takes a reload, and another one after it", async (t) => {
  assert.equal(readOptions({ saved: { theme: "light" } }).reload, true);
  const dir = await mkdtemp(join(tmpdir(), "ego-shots-unit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sent = [];
  class FakePage {
    async evaluate(code) {
      if (code.startsWith("({ width")) {
        return { width: 900, height: 900, zoom: 1, x: 0, y: 0 };
      }
      if (code === "devicePixelRatio") return 1;
      return { clip: { x: 0, y: 0, width: 9, height: 9 }, tall: false };
    }
    async reload() {
      sent.push("reload");
    }
    async cdp(method) {
      sent.push(method);
      return { data: "", identifier: "7" };
    }
  }
  installShots(FakePage.prototype, (proto, name, fn) => (proto[name] = fn));
  await new FakePage().shots({
    saved: { theme: "light" },
    sizes: ["phone"],
    dir,
  });
  assert.deepEqual(
    sent.filter((name) => /reload|Script|capture/.test(name)),
    [
      "Page.addScriptToEvaluateOnNewDocument",
      "reload",
      "Page.captureScreenshot",
      "Page.removeScriptToEvaluateOnNewDocument",
      "reload",
    ],
  );
});

test("a comparison takes two full addresses and two labels", () => {
  const urls = { before: "https://a.test/", after: "https://b.test/" };
  for (const [options, message] of [
    [{ before: "https://a.test/" }, /after is a full address/],
    [{ ...urls, after: "/new" }, /after is a full address/],
    [{ ...urls, labels: ["one"] }, /two texts/],
    [{ ...urls, sizes: ["watch"] }, /no size/],
  ]) {
    assert.throws(() => readCompareOptions(options), message);
  }
});

test("what is put in or taken out does not change what it has pushed down", () => {
  // Rows of two cells: text is dark somewhere, and no two lines are alike.
  const line = (i) => [[(i * 67) % 200, (i * 131) % 200], ...PAPER];
  const PAPER = [
    [255, 255],
    [255, 255],
  ];
  const text = (from, to) =>
    Array.from({ length: to - from }, (_, i) => line(from + i)).flat();
  const align = (a, b) =>
    alignRows(Float32Array.from(a.flat()), Float32Array.from(b.flat()), 2);
  const [top, rest, box] = [text(1, 11), text(11, 41), text(50, 60)];

  assert.deepEqual(align([...top, ...rest], [...top, ...rest]), [
    { a: 0, b: 0, rows: 120 },
  ]);
  assert.deepEqual(align([...top, ...rest], [...top, ...box, ...rest]), [
    { a: 0, b: 0, rows: 30 },
    { a: null, b: 30, rows: 30 },
    { a: 30, b: 60, rows: 90 },
  ]);
  assert.deepEqual(align([...top, ...box, ...rest], [...top, ...rest]), [
    { a: 0, b: 0, rows: 30 },
    { a: 30, b: null, rows: 30 },
    { a: 60, b: 30, rows: 90 },
  ]);
  // Another text at the same place is a change, not something gone and new.
  assert.deepEqual(
    align(
      [...top, ...text(60, 64), ...rest],
      [...top, ...text(70, 74), ...rest],
    ),
    [{ a: 0, b: 0, rows: 132 }],
  );
  assert.deepEqual(align([], top), [{ a: null, b: 0, rows: 30 }]);
});
