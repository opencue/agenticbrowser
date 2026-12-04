import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DEFAULT_LOW_MEMORY_MB,
  LOW_MEMORY_FLAGS,
  availableMemoryMb,
  isLowMemory,
  readHeadlessPreference,
} from "../src/low-memory.mjs";

it("uses the saved headless preference unless the environment overrides it", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "ego-headless-preference-"));
  try {
    assert.equal(readHeadlessPreference({ env: {}, dataDir }), undefined);
    await writeFile(join(dataDir, "headless"), "");
    assert.equal(readHeadlessPreference({ env: {}, dataDir }), true);
    assert.equal(
      readHeadlessPreference({ env: { EGO_LINUX_HEADLESS: "0" }, dataDir }),
      false,
    );
    await writeFile(join(dataDir, "visible-on-demand"), "");
    assert.equal(readHeadlessPreference({ env: {}, dataDir }), false);
    assert.equal(
      readHeadlessPreference({ env: { EGO_LINUX_HEADLESS: "1" }, dataDir }),
      true,
    );
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

it("treats less available memory than the default threshold as low", () => {
  assert.equal(isLowMemory(DEFAULT_LOW_MEMORY_MB - 1, {}), true);
  assert.equal(isLowMemory(DEFAULT_LOW_MEMORY_MB, {}), false);
});

it("moves the threshold with EGO_LINUX_LOW_MEMORY_MB and turns off at 0", () => {
  assert.equal(isLowMemory(1500, { EGO_LINUX_LOW_MEMORY_MB: "1024" }), false);
  assert.equal(isLowMemory(900, { EGO_LINUX_LOW_MEMORY_MB: "1024" }), true);
  assert.equal(isLowMemory(1, { EGO_LINUX_LOW_MEMORY_MB: "0" }), false);
  assert.equal(isLowMemory(1, { EGO_LINUX_LOW_MEMORY_MB: "junk" }), false);
});

it("never reports low memory where available memory cannot be read", () => {
  assert.equal(isLowMemory(null, {}), false);
});

it("reads available memory as a positive number of MiB or null", async () => {
  const mb = await availableMemoryMb();
  assert.ok(mb === null || (Number.isInteger(mb) && mb > 0));
});

it("trims the browser without touching what a page can do", () => {
  assert.deepEqual(LOW_MEMORY_FLAGS, [
    "--renderer-process-limit=2",
    "--disable-extensions",
  ]);
});
