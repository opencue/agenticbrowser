import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

test(
  "dev Skill restore cannot remove an SDK while publication is locked",
  {
    skip: process.platform === "win32",
  },
  async () => {
    const home = await mkdtemp(join(tmpdir(), "ego-dev-lock-"));
    const debug = join(
      home,
      "Library",
      "Application Support",
      "Citro Labs",
      "debug",
    );
    const lock = join(
      home,
      ".local",
      "share",
      "ego-skill-dev",
      ".mutation-lock",
    );
    const marker = join(debug, ".ego-skill-dev");
    const restore = () =>
      spawnSync(
        "bash",
        [
          fileURLToPath(
            new URL("../scripts/ego-skill-dev.sh", import.meta.url),
          ),
          "restore",
        ],
        {
          env: { ...process.env, HOME: home },
          encoding: "utf8",
          timeout: 5000,
        },
      );
    try {
      await mkdir(debug, { recursive: true });
      await writeFile(marker, "fixture");
      await mkdir(lock, { recursive: true });
      const blocked = restore();
      assert.equal(blocked.status, 1, blocked.stderr);
      assert.match(blocked.stderr, /another install or restore holds/);
      await access(marker);

      await rm(lock, { recursive: true });
      const restored = restore();
      assert.equal(restored.status, 0, restored.stderr);
      await assert.rejects(() => access(marker), { code: "ENOENT" });
      await assert.rejects(() => access(lock), { code: "ENOENT" });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);
