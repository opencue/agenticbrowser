import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

import {
  createShotSink,
  sinkArguments,
  sinkCommand,
} from "../src/shot-sink.mjs";

const page = (info) => ({ info: async () => info });

function recorder() {
  const calls = [];
  const run = (command, args, options) => {
    calls.push({ command, args, options });
    return { on() {}, unref() {} };
  };
  return { calls, run };
}

describe("screenshot sink", () => {
  it("is off when told so, and silent in tests and CI unless named", async () => {
    const dir = await mkdtemp(join(tmpdir(), "shot-sink-"));
    try {
      const gallery = join(dir, "fcc-gallery");
      await writeFile(gallery, "#!/bin/sh\n");
      await chmod(gallery, 0o755);
      assert.equal(sinkCommand({ PATH: dir }), gallery);
      assert.equal(sinkCommand({ PATH: dir, EGO_SHOT_SINK: "off" }), null);
      assert.equal(
        sinkCommand({ PATH: dir, NODE_TEST_CONTEXT: "child" }),
        null,
      );
      assert.equal(sinkCommand({ PATH: dir, CI: "true" }), null);
      assert.equal(sinkCommand({ CI: "true", EGO_SHOT_SINK: "mine" }), "mine");
      assert.equal(sinkCommand({ PATH: join(dir, "none") }), null);
      assert.equal(
        createShotSink({ env: { EGO_SHOT_SINK: "off" } }),
        undefined,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("names the page without its query and keeps hostile titles as values", () => {
    const args = sinkArguments({
      path: "/tmp/a.png",
      info: {
        url: "https://user:pw@example.com/cart?token=secret#x",
        title: "-rf\n@x",
        w: 375,
      },
      space: "checkout",
      env: { CLAUDE_CODE_SESSION_ID: "s1", TMUX_PANE: "%3" },
    });
    assert.deepEqual(args, [
      "add",
      "--source=browser",
      "--session=s1",
      "--pane=%3",
      "--group=checkout",
      "--title=-rf @x · 375px",
      "--url=https://example.com/cart",
      `--variant=${createHash("sha256").update("?token=secret").digest("hex").slice(0, 12)}`,
      resolve("/tmp/a.png"),
    ]);
  });

  it("tells two queries of one address apart without storing them", () => {
    const variant = (url) =>
      sinkArguments({ path: "/a.png", info: { url }, env: {} }).find((arg) =>
        arg.startsWith("--variant="),
      );
    assert.match(
      variant("https://a.example/p?id=1"),
      /^--variant=[0-9a-f]{12}$/,
    );
    assert.notEqual(
      variant("https://a.example/p?id=1"),
      variant("https://a.example/p?id=2"),
    );
    assert.equal(variant("https://a.example/p"), undefined);
  });

  it("hands over a copy of its own and sweeps old ones", async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), "shot-sink-"));
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const shot = join(tmp, "shot.png");
    writeFileSync(shot, "first");
    const { calls, run } = recorder();
    const sink = createShotSink({
      env: { EGO_SHOT_SINK: "gallery", TMPDIR: tmp },
      run,
    });
    await sink(page({}), shot);
    writeFileSync(shot, "second");
    const copy = calls[0].args.at(-1);
    assert.ok(calls[0].args.includes("--consume"));
    assert.ok(copy.startsWith(join(tmp, "fcc-shots-")));
    assert.equal(readFileSync(copy, "utf8"), "first");

    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 2 * 3600 * 1000 });
    await sink(page({}), shot);
    assert.equal(existsSync(copy), false);
  });

  it("falls back to the host, and tells cut-outs apart", () => {
    const info = { url: "http://shop.localhost/x", w: 1280 };
    const title = (options) =>
      sinkArguments({ path: "/a.png", info, options, env: {} }).find((arg) =>
        arg.startsWith("--title="),
      );
    assert.equal(title(), "--title=shop.localhost · 1280px");
    assert.equal(
      title({ fullPage: true }),
      "--title=shop.localhost · 1280px (full)",
    );
    assert.equal(
      title({ clip: { x: 1, y: 2, width: 30, height: 40 } }),
      "--title=shop.localhost · (1,2 30×40)",
    );
  });

  it("starts the gallery detached, also for a page that cannot answer", async () => {
    const { calls, run } = recorder();
    const sink = createShotSink({
      env: { EGO_SHOT_SINK: "gallery" },
      run,
      infoTimeoutMs: 5,
    });
    await sink(page({ title: "Home" }), "/tmp/a.png", { space: "s" });
    await sink({ info: () => new Promise(() => {}) }, "/tmp/b.png", {});
    await sink(
      { info: async () => Promise.reject(new Error("gone")) },
      "/c.png",
    );
    assert.equal(calls.length, 3);
    assert.equal(calls[0].command, "gallery");
    assert.equal(calls[0].options.detached, true);
    assert.equal(calls[0].options.stdio, "ignore");
  });

  it("never throws into the screenshot", async () => {
    const sink = createShotSink({
      env: { EGO_SHOT_SINK: "gallery" },
      run: () => {
        throw new Error("spawn failed");
      },
    });
    await sink(page({}), "/tmp/a.png");
  });
});
