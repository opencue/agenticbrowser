import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  clearStaleCrashMark,
  neutralizeZoom,
  suppressPasswordSavePrompts,
  useSystemTitleBar,
} from "../src/chrome.mjs";

/**
 * Build a profile directory whose Preferences carry the given profile block.
 *
 * No browser is launched here on purpose. The end-to-end effect needs a real
 * Chrome and is therefore sensitive to machine load — what has to be exact is
 * the rule itself: a profile that starts out marked never clears the mark on
 * its own, so the launcher must clear it before Chrome reads it.
 */
async function profileWith(profileBlock) {
  const dir = await mkdtemp(join(tmpdir(), "ego-crash-mark-"));
  await mkdir(join(dir, "Default"), { recursive: true });
  if (profileBlock !== undefined) {
    await writeFile(
      join(dir, "Default", "Preferences"),
      JSON.stringify({
        profile: profileBlock,
        bookmark_bar: { show_on_all_tabs: true },
      }),
    );
  }
  return dir;
}

async function withProfile(operation) {
  const dir = await profileWith(undefined);
  try {
    return await operation(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function exitTypeOf(dir) {
  return JSON.parse(await readFile(join(dir, "Default", "Preferences"), "utf8"))
    .profile?.exit_type;
}

describe("clearStaleCrashMark", () => {
  it("clears a mark left by an ungraceful kill", async () => {
    const dir = await profileWith({
      exit_type: "Crashed",
      name: "ego lite — agent",
    });
    try {
      assert.equal(
        await clearStaleCrashMark(dir),
        true,
        "reports that it changed something",
      );
      assert.equal(await exitTypeOf(dir), "Normal");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps every other preference intact", async () => {
    const dir = await profileWith({
      exit_type: "Crashed",
      name: "ego lite — agent",
      avatar_index: 26,
    });
    try {
      await clearStaleCrashMark(dir);
      const prefs = JSON.parse(
        await readFile(join(dir, "Default", "Preferences"), "utf8"),
      );
      assert.equal(
        prefs.profile.name,
        "ego lite — agent",
        "sibling keys survive",
      );
      assert.equal(prefs.profile.avatar_index, 26);
      assert.deepEqual(
        prefs.bookmark_bar,
        { show_on_all_tabs: true },
        "other top-level blocks survive",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("leaves an unmarked profile untouched", async () => {
    const dir = await profileWith({ exit_type: "Normal" });
    try {
      const before = await readFile(
        join(dir, "Default", "Preferences"),
        "utf8",
      );
      assert.equal(
        await clearStaleCrashMark(dir),
        false,
        "reports that it changed nothing",
      );
      assert.equal(
        await readFile(join(dir, "Default", "Preferences"), "utf8"),
        before,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("is a no-op on a profile that has no Preferences yet", async () => {
    const dir = await profileWith(undefined);
    try {
      assert.equal(
        await clearStaleCrashMark(dir),
        false,
        "a fresh profile is not an error",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("neutralizeZoom", () => {
  it("resets numeric default and per-host zoom without changing their types", async () => {
    const dir = await profileWith({
      exit_type: "Normal",
      name: "ego lite — agent",
    });
    try {
      await writeFile(
        join(dir, "Default", "Preferences"),
        JSON.stringify({
          partition: {
            default_zoom_level: 1.75,
            per_host_zoom_levels: { "https://example.com": 2.5 },
          },
          profile: { exit_type: "Normal", name: "ego lite — agent" },
        }),
      );

      assert.equal(await neutralizeZoom(dir), true);
      const prefs = JSON.parse(
        await readFile(join(dir, "Default", "Preferences"), "utf8"),
      );
      assert.equal(prefs.partition.default_zoom_level, 0);
      assert.deepEqual(prefs.partition.per_host_zoom_levels, {});
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("suppressPasswordSavePrompts", () => {
  it("creates the preference for a fresh managed profile", async () => {
    await withProfile(async (dir) => {
      assert.equal(await suppressPasswordSavePrompts(dir), true);
      const prefs = JSON.parse(
        await readFile(join(dir, "Default", "Preferences"), "utf8"),
      );
      assert.equal(prefs.credentials_enable_service, false);
    });
  });

  it("preserves existing preferences and is idempotent", async () => {
    await withProfile(async (dir) => {
      const path = join(dir, "Default", "Preferences");
      await mkdir(join(dir, "Default"), { recursive: true });
      await writeFile(
        path,
        JSON.stringify({
          credentials_enable_service: true,
          profile: { name: "existing" },
        }),
      );

      assert.equal(await suppressPasswordSavePrompts(dir), true);
      assert.equal(await suppressPasswordSavePrompts(dir), false);
      assert.deepEqual(JSON.parse(await readFile(path, "utf8")), {
        credentials_enable_service: false,
        profile: { name: "existing" },
      });
    });
  });
});

// Verify that all three functions write via the atomic rename path (replaceFile)
// rather than truncating in place. A replaceFile call leaves no .tmp file behind
// after a successful write; a plain writeFile would not create one at all, but
// only replaceFile guarantees readers never see a partial file.
describe("Preferences writes are atomic (no scratch files left behind)", () => {
  async function scratchFilesIn(dir) {
    const entries = await readdir(dir);
    return entries.filter((e) => e.endsWith(".tmp"));
  }

  it("clearStaleCrashMark leaves no scratch file in Default/", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ego-atomic-"));
    try {
      await mkdir(join(dir, "Default"), { recursive: true });
      await writeFile(
        join(dir, "Default", "Preferences"),
        JSON.stringify({ profile: { exit_type: "Crashed" } }),
      );
      await clearStaleCrashMark(dir);
      assert.deepEqual(
        await scratchFilesIn(join(dir, "Default")),
        [],
        "no .tmp files left in Default/",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("neutralizeZoom leaves no scratch file in Default/", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ego-atomic-"));
    try {
      await mkdir(join(dir, "Default"), { recursive: true });
      await writeFile(
        join(dir, "Default", "Preferences"),
        JSON.stringify({ partition: { default_zoom_level: 1.5 } }),
      );
      await neutralizeZoom(dir);
      assert.deepEqual(
        await scratchFilesIn(join(dir, "Default")),
        [],
        "no .tmp files left in Default/",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("suppressPasswordSavePrompts leaves no scratch file in Default/", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ego-atomic-"));
    try {
      await suppressPasswordSavePrompts(dir);
      assert.deepEqual(
        await scratchFilesIn(join(dir, "Default")),
        [],
        "no .tmp files left in Default/",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // Verify via inode: replaceFile renames a scratch file onto the target, which
  // changes the inode. A plain writeFile truncates in place and leaves the same
  // inode. This test fails if the implementation reverts to plain writeFile.
  it("clearStaleCrashMark replaces the file inode (rename, not truncate)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ego-atomic-inode-"));
    try {
      await mkdir(join(dir, "Default"), { recursive: true });
      const path = join(dir, "Default", "Preferences");
      await writeFile(
        path,
        JSON.stringify({ profile: { exit_type: "Crashed" } }),
      );
      const before = await stat(path);
      await clearStaleCrashMark(dir);
      const after = await stat(path);
      assert.notEqual(
        after.ino,
        before.ino,
        "inode must change: rename replaces the file rather than truncating",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("useSystemTitleBar", () => {
  const wanted = { EGO_LINUX_SYSTEM_TITLEBAR: "1" };
  const xwayland = { displayFlags: ["--ozone-platform=x11"], env: wanted };
  const read = async (dir) =>
    JSON.parse(await readFile(join(dir, "Default", "Preferences"), "utf8"));

  it("turns Chrome's client-side frame off for an XWayland launch that asks for it", async () => {
    await withProfile(async (dir) => {
      assert.equal(await useSystemTitleBar(dir, xwayland), true);
      assert.equal((await read(dir)).browser.custom_chrome_frame, false);
    });
  });

  it("preserves existing preferences and is idempotent", async () => {
    await withProfile(async (dir) => {
      await mkdir(join(dir, "Default"), { recursive: true });
      await writeFile(
        join(dir, "Default", "Preferences"),
        JSON.stringify({
          browser: { custom_chrome_frame: true, show_home_button: true },
          profile: { name: "existing" },
        }),
      );

      assert.equal(await useSystemTitleBar(dir, xwayland), true);
      assert.equal(await useSystemTitleBar(dir, xwayland), false);
      assert.deepEqual(await read(dir), {
        browser: { custom_chrome_frame: false, show_home_button: true },
        profile: { name: "existing" },
      });
    });
  });

  it("leaves the profile alone off XWayland and by default", async () => {
    await withProfile(async (dir) => {
      assert.equal(
        await useSystemTitleBar(dir, { displayFlags: [], env: wanted }),
        false,
      );
      assert.equal(
        await useSystemTitleBar(dir, {
          displayFlags: ["--ozone-platform=wayland"],
          env: wanted,
        }),
        false,
      );
      assert.equal(
        await useSystemTitleBar(dir, {
          ...xwayland,
          env: {},
        }),
        false,
      );
      await assert.rejects(read(dir), { code: "ENOENT" });
    });
  });

  it("hands the frame back to Chrome by default after seeding", async () => {
    await withProfile(async (dir) => {
      const byDefault = { ...xwayland, env: {} };
      await mkdir(join(dir, "Default"), { recursive: true });
      await writeFile(
        join(dir, "Default", "Preferences"),
        JSON.stringify({ browser: { show_home_button: true } }),
      );
      assert.equal(await useSystemTitleBar(dir, xwayland), true);
      assert.equal(await useSystemTitleBar(dir, byDefault), true);
      assert.equal(await useSystemTitleBar(dir, byDefault), false);
      assert.deepEqual(await read(dir), {
        browser: { show_home_button: true },
      });
    });
  });
});
