import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { TaskSpaceRegistry } from "../dist/src/task-spaces.js";

async function withRegistry(run) {
  const dir = await mkdtemp(join(tmpdir(), "ego-host-spaces-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("create assigns increasing numeric ids and agent ownership", async () => {
  await withRegistry((dir) => {
    const registry = new TaskSpaceRegistry(dir);
    const first = registry.create("research");
    const second = registry.create("checkout");
    assert.equal(first.id, 1);
    assert.equal(second.id, 2);
    assert.equal(first.ownership, "agent");
    assert.equal(registry.list().length, 2);
  });
});

test("a fresh shared registry allows a read before creating its first space", async () => {
  await withRegistry(async (dir) => {
    const registry = new TaskSpaceRegistry(dir, undefined, true);
    assert.deepEqual(await registry.withFreshState(() => registry.list()), []);
    assert.equal(
      (await registry.withFreshState(() => registry.create("new"))).id,
      1,
    );
    await rm(registry.statePath);
    await assert.rejects(
      () => registry.withFreshState(() => registry.create("unsafe")),
      /registry disappeared/,
    );
  });
});

for (const type of ["counter", "target in two spaces", "duplicate target"]) {
  test(`shared registry rejects invalid persisted membership: ${type}`, async () => {
    await withRegistry(async (dir) => {
      const registry = new TaskSpaceRegistry(dir, undefined, true);
      const spaces = ["first", "second"].map((name, i) => ({
        id: i + 1,
        name,
        targetIds: [`tab-${i}`],
        ownership: i === 0 ? "agent" : "user",
        activeTargetId: null,
      }));
      if (type === "target in two spaces") spaces[1].targetIds = ["tab-0"];
      if (type === "duplicate target") spaces[0].targetIds.push("tab-0");
      await writeFile(
        registry.statePath,
        JSON.stringify({
          spaces,
          currentId: 1,
          nextId: type === "counter" ? 2 : 3,
        }),
      );
      await assert.rejects(
        () => registry.withFreshState(() => registry.list()),
        /Unverified task space registry/,
      );
    });
  });
}

test("unsettled browser creations survive a CLI restart until they are proven settled", async () => {
  await withRegistry((dir) => {
    const registry = new TaskSpaceRegistry(dir, "/devtools/browser/one");
    const space = registry.create("research");
    const settleFirst = registry.beginCreation(space.id);
    const settleSecond = registry.beginCreation(space.id);
    const reopened = new TaskSpaceRegistry(dir, "/devtools/browser/one");
    assert.equal(reopened.hasPendingCreations(space.id), true);
    assert.equal(reopened.hasPendingCreations(space.id + 1), false);
    const restartedBrowser = new TaskSpaceRegistry(
      dir,
      "/devtools/browser/two",
    );
    assert.equal(restartedBrowser.hasPendingCreations(space.id), false);
    settleFirst();
    assert.equal(reopened.hasPendingCreations(space.id), true);
    settleSecond();
    assert.equal(reopened.hasPendingCreations(space.id), false);
  });
});

test("a replacement CLI reconciles a recorded receipt but keeps an unknown creation pending", async () => {
  await withRegistry(async (dir) => {
    const registry = new TaskSpaceRegistry(dir, undefined, true);
    const { id } = await registry.withFreshState(() =>
      registry.create("research"),
    );
    const mod = new URL("../dist/src/task-spaces.js", import.meta.url).href;
    await promisify(execFile)(process.execPath, [
      "--input-type=module",
      "-e",
      `
      import { TaskSpaceRegistry } from ${JSON.stringify(mod)};
      const owner = new TaskSpaceRegistry(process.argv[1], undefined, true);
      await owner.withFreshState(() => {
        owner.beginCreation(${id}).record("settled-target");
        owner.beginCreation(${id});
      });
    `,
      dir,
    ]);
    const replacement = new TaskSpaceRegistry(dir, undefined, true);
    await replacement.withFreshState(() => {
      assert.deepEqual(replacement.get(id).targetIds, ["settled-target"]);
      assert.equal(replacement.get(id).activeTargetId, "settled-target");
      assert.equal(replacement.hasPendingCreations(id), true);
    });
    assert.deepEqual(new TaskSpaceRegistry(dir).get(id).targetIds, [
      "settled-target",
    ]);
  });
});

test("a replacement CLI does not reuse an old space ID when receipts outlive spaces.json", async () => {
  await withRegistry(async (dir) => {
    const first = new TaskSpaceRegistry(dir, undefined, true);
    await first.withFreshState(() => {
      first.beginCreation(first.create("old workspace").id).record("old-tab");
    });
    await rm(first.statePath);
    const replacement = new TaskSpaceRegistry(dir, undefined, true);
    await assert.rejects(
      () =>
        replacement.withFreshState(() =>
          replacement.create("unrelated workspace"),
        ),
      /registry disappeared/,
    );
    assert.equal(existsSync(first.statePath), false);
  });
});

test("select tracks the current space; unknown ids return null", async () => {
  await withRegistry((dir) => {
    const registry = new TaskSpaceRegistry(dir);
    const space = registry.create("research");
    assert.equal(registry.current(), null);
    assert.equal(registry.select(space.id).id, space.id);
    assert.equal(registry.current().name, "research");
    assert.equal(registry.select(99), null);
  });
});

test("ownership transitions cover handoff, takeover, and claim", async () => {
  await withRegistry((dir) => {
    const registry = new TaskSpaceRegistry(dir);
    const space = registry.create("research");
    registry.setOwnership(space.id, "agentDelegatedToUser");
    assert.equal(registry.get(space.id).ownership, "agentDelegatedToUser");
    registry.setOwnership(space.id, "agent");
    assert.equal(registry.get(space.id).ownership, "agent");
    assert.equal(registry.setOwnership(99, "agent"), null);
  });
});

test("target tracking keeps membership and the active tab consistent", async () => {
  await withRegistry((dir) => {
    const registry = new TaskSpaceRegistry(dir);
    const space = registry.create("research");
    registry.select(space.id);
    registry.trackTarget("tab-1");
    registry.trackTarget("tab-2");
    registry.trackTarget("tab-2");
    assert.deepEqual(registry.current().targetIds, ["tab-1", "tab-2"]);
    registry.setActive("tab-1");
    assert.equal(registry.current().activeTargetId, "tab-1");
    registry.untrackTarget("tab-1");
    assert.deepEqual(registry.current().targetIds, ["tab-2"]);
    assert.equal(registry.current().activeTargetId, "tab-2");
  });
});

test("setActive ignores targets that are not part of the space", async () => {
  await withRegistry((dir) => {
    const registry = new TaskSpaceRegistry(dir);
    const space = registry.create("research");
    registry.select(space.id);
    registry.trackTarget("tab-1");
    registry.setActive("someone-elses-tab");
    assert.equal(registry.current().activeTargetId, null);
  });
});

test("pruneTargets drops tabs the browser no longer reports", async () => {
  await withRegistry((dir) => {
    const registry = new TaskSpaceRegistry(dir);
    const space = registry.create("research");
    registry.select(space.id);
    registry.trackTarget("tab-1");
    registry.trackTarget("tab-2");
    registry.setActive("tab-1");
    registry.pruneTargets(["tab-2"]);
    assert.deepEqual(registry.current().targetIds, ["tab-2"]);
    assert.equal(registry.current().activeTargetId, "tab-2");
  });
});

test("state persists across registry instances", async () => {
  await withRegistry((dir) => {
    const first = new TaskSpaceRegistry(dir);
    const space = first.create("research");
    first.select(space.id);
    first.trackTarget("tab-1");

    const second = new TaskSpaceRegistry(dir);
    assert.equal(second.current().name, "research");
    assert.deepEqual(second.current().targetIds, ["tab-1"]);
    const another = second.create("checkout");
    assert.equal(another.id, 2, "id counter persists too");
  });
});

test("remove clears the current selection when it was selected", async () => {
  await withRegistry((dir) => {
    const registry = new TaskSpaceRegistry(dir);
    const space = registry.create("research");
    registry.select(space.id);
    registry.remove(space.id);
    assert.equal(registry.current(), null);
    assert.equal(registry.list().length, 0);
  });
});

test("save leaves no orphan temp file on success", async () => {
  // Verifies the rename-based atomic-write path: after a successful save the
  // only artefact in the state directory is spaces.json — no stray .tmp file.
  // (The EPERM retry path is exercised at the OS level on Windows; it cannot
  // be unit-tested here without a seam that does not exist in save().)
  await withRegistry(async (dir) => {
    const registry = new TaskSpaceRegistry(dir);
    registry.create("research");
    // spaces.json must be present and contain valid JSON.
    const raw = readFileSync(join(dir, "spaces.json"), "utf8");
    const parsed = JSON.parse(raw);
    assert.ok(Array.isArray(parsed.spaces), "spaces array present");
    assert.equal(parsed.spaces.length, 1);
    // No leftover scratch files.
    const allFiles = await (await import("node:fs/promises")).readdir(dir);
    const temps = allFiles.filter((f) => f.endsWith(".tmp"));
    assert.deepEqual(temps, [], "no .tmp files remain after save");
  });
});
