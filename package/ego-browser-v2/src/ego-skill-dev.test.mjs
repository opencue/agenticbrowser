import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(
  new URL("../scripts/ego-skill-dev.sh", import.meta.url),
);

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
      spawnSync("bash", [script, "restore"], {
        env: { ...process.env, HOME: home },
        encoding: "utf8",
        timeout: 5000,
      });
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

for (const failure of ["second-link", "interrupt-publish"]) {
  test(
    `dev SDK install rolls back after ${failure}`,
    {
      skip: process.platform === "win32",
    },
    async () => {
      const home = await mkdtemp(join(tmpdir(), "ego-dev-rollback-"));
      const repo = join(home, "repo");
      const bin = join(home, "bin");
      const pkg = join(repo, "package", "ego-browser-v2");
      const built = join(pkg, "dist", "out");
      const debug = join(
        home,
        "Library",
        "Application Support",
        "Citro Labs",
        "debug",
      );
      const dev = join(home, ".local", "share", "ego-skill-dev", "ego-browser");
      const app = join(home, ".local", "share", "ego", "ego-skills");
      const injected = join(home, "failure-injected");
      const links = [".claude", ".agents", ".codex"].map((client) =>
        join(home, client, "skills", "ego-browser"),
      );
      const installStub = (name, body) =>
        writeFile(join(bin, name), `#!/bin/bash\nset -eu\n${body}\n`, {
          mode: 0o755,
        });
      try {
        for (const dir of [
          bin,
          debug,
          dev,
          join(pkg, "node_modules"),
          join(built, "agent-skills", "ego-browser"),
        ]) {
          await mkdir(dir, { recursive: true });
        }
        for (const link of links) {
          await mkdir(join(link, ".."), { recursive: true });
          await symlink(app, link);
        }
        await writeFile(join(pkg, "package.json"), "{}");
        await writeFile(join(built, "index.js"), "new SDK");
        await writeFile(
          join(built, "agent-skills", "ego-browser", "SKILL.md"),
          "new Skill",
        );
        await writeFile(join(debug, ".ego-skill-dev"), "old marker");
        await writeFile(join(debug, "index.js"), "old SDK");
        await writeFile(join(dev, ".ego-skill-dev"), "old marker");
        await writeFile(join(dev, "SKILL.md"), "old Skill");
        await installStub(
          "git",
          'case "$*" in *--show-toplevel*) printf "%s\\n" "$TEST_REPO";; *--show-current*) echo work;; *--short*) echo abc123;; esac',
        );
        await installStub("npm", "exit 0");
        await installStub("rsync", 'shift 4; command -p cp -R "$1." "$2"');
        await installStub(
          "ln",
          `
        if [[ "$TEST_FAILURE" = second-link && "$2" = "$TEST_DEV" && "$3" = */.agents/* ]]; then
          : > "$TEST_INJECTED"
          exit 8
        fi
        command -p ln "$@"
      `,
        );
        await installStub(
          "mv",
          `
        if [[ "$TEST_FAILURE" = interrupt-publish && "$1" = *.stage.*/new && "$2" = "$TEST_DEV" ]]; then
          : > "$TEST_INJECTED"
          kill -TERM "$PPID"
          exit 9
        fi
        command -p mv "$@"
      `,
        );

        const result = spawnSync("bash", [script, "install", repo], {
          env: {
            ...process.env,
            HOME: home,
            PATH: `${bin}:${process.env.PATH}`,
            TEST_REPO: repo,
            TEST_DEV: dev,
            TEST_FAILURE: failure,
            TEST_INJECTED: injected,
          },
          encoding: "utf8",
          timeout: 5000,
        });
        assert.equal(result.error, undefined);
        await access(injected);
        assert.match(result.stdout, /Building/);
        assert.notEqual(result.status, 0);
        assert.equal(
          await readFile(join(debug, "index.js"), "utf8"),
          "old SDK",
        );
        assert.equal(
          await readFile(join(dev, "SKILL.md"), "utf8"),
          "old Skill",
        );
        assert.deepEqual(
          await Promise.all(links.map((link) => readlink(link))),
          links.map(() => app),
        );
        await assert.rejects(() => access(join(dev, "..", ".mutation-lock")), {
          code: "ENOENT",
        });
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
  );
}
