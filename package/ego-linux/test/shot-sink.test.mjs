import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
      assert.equal(sinkCommand({ PATH: dir, NODE_TEST_CONTEXT: "child" }), null);
      assert.equal(sinkCommand({ PATH: dir, CI: "true" }), null);
      assert.equal(sinkCommand({ CI: "true", EGO_SHOT_SINK: "mine" }), "mine");
      assert.equal(sinkCommand({ PATH: join(dir, "none") }), null);
      assert.equal(createShotSink({ env: { EGO_SHOT_SINK: "off" } }), undefined);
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
      "/tmp/a.png",
    ]);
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
    await sink({ info: async () => Promise.reject(new Error("gone")) }, "/c.png");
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
