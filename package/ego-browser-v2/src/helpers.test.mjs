import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  selectNativeTaskSpace,
  withSelection,
  withSpace,
} from "../dist/src/native-gate.js";
import { PageLedgerStore, runtimeInstanceId } from "../dist/src/page-ledger.js";
import * as helperExports from "../dist/src/helpers.js";
import {
  claimTaskSpace,
  completeTaskSpace,
  createTaskSpace,
  handOffTaskSpace,
  newTaskSpace,
  helperContext,
  listTaskSpaces,
  profiles,
  taskSpace,
  useOrCreateTaskSpace,
  useTaskSpace,
  switchTaskSpace,
  takeOverTaskSpace,
  waitForAgentControl,
} from "../dist/src/helpers.js";

const previousStateDir = process.env.EGO_BROWSER_STATE_DIR;
const stateDir = await mkdtemp(join(tmpdir(), "ego-browser-helpers-"));
process.env.EGO_BROWSER_STATE_DIR = stateDir;

test.after(async () => {
  if (previousStateDir === undefined) {
    delete process.env.EGO_BROWSER_STATE_DIR;
  } else {
    process.env.EGO_BROWSER_STATE_DIR = previousStateDir;
  }
  await rm(stateDir, { recursive: true, force: true });
});

function withEgo(ego, fn) {
  const previous = globalThis.ego;
  globalThis.ego = ego;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (previous === undefined) {
        delete globalThis.ego;
      } else {
        globalThis.ego = previous;
      }
    });
}

test("listTaskSpaces normalizes the current taskSpaces binding shape", async () => {
  await withEgo(
    {
      async listTaskSpaces() {
        return {
          taskSpaces: [
            {
              taskId: "checkout-flow",
              id: 7,
              name: "Checkout flow",
              createdBy: "agent",
              ownership: "agent",
              recentTabTitles: ["Checkout", "Cart"],
            },
          ],
        };
      },
    },
    async () => {
      assert.deepEqual(await listTaskSpaces(), [
        {
          taskId: "checkout-flow",
          id: 7,
          name: "Checkout flow",
          createdBy: "agent",
          ownership: "agent",
          recentTabTitles: ["Checkout", "Cart"],
        },
      ]);
    },
  );
});

test("listTaskSpaces preserves claimable user-created space metadata", async () => {
  const userSpace = {
    taskId: "research",
    id: 3,
    name: "research",
    createdBy: "user",
    ownership: "user",
    profileId: "Default",
    profileName: "Work",
    recentTabTitles: ["Project notes", "Reference"],
  };
  await withEgo(
    {
      async listTaskSpaces() {
        return { taskSpaces: [userSpace] };
      },
    },
    async () => {
      assert.deepEqual(await listTaskSpaces(), [userSpace]);
    },
  );
});

test("listTaskSpaces keeps unnamed user spaces, including id 0", async () => {
  const unnamed = (id) => ({
    createdBy: "user",
    id,
    name: "",
    ownership: "user",
    profileId: "Profile 4",
    recentTabTitles: ["New Tab"],
    taskId: "",
  });
  const named = { ...unnamed(10), name: "Space-2", taskId: "Space-2" };
  await withEgo(
    {
      async listTaskSpaces() {
        return { taskSpaces: [unnamed(0), unnamed(8), named] };
      },
    },
    async () => {
      assert.deepEqual(await listTaskSpaces(), [unnamed(0), unnamed(8), named]);
    },
  );
});

test("listTaskSpaces rejects legacy taskIds results", async () => {
  await withEgo(
    {
      async listTaskSpaces() {
        return { taskIds: ["checkout-flow", "research-session"] };
      },
    },
    async () => {
      await assert.rejects(
        () => listTaskSpaces(),
        /listTaskSpaces expected \{ taskSpaces: \[\.\.\.\] \}/,
      );
    },
  );
});

test("listTaskSpaces throws on binding error objects", async () => {
  await withEgo(
    {
      async listTaskSpaces() {
        return { error: "The task is under user control" };
      },
    },
    async () => {
      await assert.rejects(
        () => listTaskSpaces(),
        /listTaskSpaces: The task is under user control/,
      );
    },
  );
});

test("profiles returns the browser profiles exposed by ego lite", async () => {
  const expected = [
    { id: "Default", name: "Personal", isDefault: true },
    { id: "Profile 2", name: "Work", isDefault: false },
  ];
  await withEgo(
    {
      async listProfiles() {
        return { profiles: expected };
      },
    },
    async () => {
      assert.deepEqual(await profiles(), expected);
    },
  );
});

test("profiles rejects malformed native results", async () => {
  await withEgo(
    {
      async listProfiles() {
        return { profiles: [{ id: "Default", name: "Personal" }] };
      },
    },
    async () => {
      await assert.rejects(
        () => profiles(),
        /profiles expected entries with id, name, and isDefault/,
      );
    },
  );
});

test("taskspace helper surface exposes public helpers including claimTaskSpace", () => {
  const context = helperContext();
  assert.equal(context.showTaskState, undefined);
  assert.equal(typeof context.createTaskSpace, "function");
  assert.equal(typeof context.useTaskSpace, "function");
  assert.equal(typeof context.taskSpace, "function");
  assert.equal(typeof context.profiles, "function");
  assert.equal(typeof context.listTaskSpaces, "function");
  assert.equal(typeof context.switchTaskSpace, "function");
  assert.equal(typeof context.newTaskSpace, "function");
  assert.equal(typeof context.useOrCreateTaskSpace, "function");
  assert.equal(typeof context.claimTaskSpace, "function");
  assert.equal(typeof helperExports.openOrReuseTab, "function");
  assert.equal(typeof context.openOrReuseTab, "function");
  assert.equal(typeof helperExports.closeTab, "function");
  assert.equal(typeof context.closeTab, "function");
  assert.equal("newTab" in helperExports, false);
  assert.equal("newTab" in context, false);
  assert.equal("elementEval" in helperExports, false);
  assert.equal("elementEval" in context, false);
});

test("taskSpace returns the new object model for a resolved space", async () => {
  await withEgo(
    {
      async listTaskSpaces() {
        return {
          taskSpaces: [
            {
              taskId: "research",
              id: 7,
              name: "Research",
              ownership: "agent",
            },
          ],
        };
      },
      async useTaskSpace() {},
    },
    async () => {
      const task = await taskSpace("research");
      assert.equal(task.id, 7);
      assert.equal(task.spaceId, 7);
      assert.equal(task.name, "Research");
      assert.equal(task.ownership, "agent");
      assert.equal(typeof task.newPage, "function");
      assert.equal(task.openPage, undefined);
      assert.equal(typeof task.page, "function");
      assert.equal(typeof task.pages, "function");
      assert.equal(typeof task.tabs, "function");
      assert.equal(task.listPages, undefined);
      assert.equal(typeof task.adopt, "function");
      assert.equal(typeof task.release, "function");
      assert.equal(typeof task.handOff, "function");
      assert.equal(typeof task.finish, "function");
      assert.equal(task.close, undefined);
    },
  );
});

test("new handles use the restored state directory after an isolated round", async () => {
  const isolated = await mkdtemp(join(tmpdir(), "ego-browser-isolated-"));
  const space = { id: 87, name: "state-root", ownership: "agent" };
  let tabs;
  try {
    await withEgo(
      {
        async listTaskSpaces() {
          return { taskSpaces: [space] };
        },
        async useTaskSpace() {},
        async listTabs() {
          return { tabs, verifiedScope: true };
        },
      },
      async () => {
        process.env.EGO_BROWSER_STATE_DIR = isolated;
        tabs = [{ targetId: "isolated-tab", active: true }];
        await (await useTaskSpace(87)).tabs();
        process.env.EGO_BROWSER_STATE_DIR = stateDir;
        tabs = [{ targetId: "regular-tab", active: true }];
        await (await useTaskSpace(87)).tabs();

        const read = (rootDir) =>
          new PageLedgerStore({
            rootDir,
            browserInstanceId: runtimeInstanceId,
          }).read(87);
        assert.equal((await read(isolated)).pages.p1.targetId, "isolated-tab");
        assert.equal((await read(stateDir)).pages.p1.targetId, "regular-tab");
      },
    );
  } finally {
    process.env.EGO_BROWSER_STATE_DIR = stateDir;
    await rm(isolated, { recursive: true, force: true });
  }
});

test("taskSpace creates a new space with an explicit browser profile", async () => {
  const calls = [];
  await withEgo(
    {
      async listTaskSpaces() {
        calls.push(["listTaskSpaces"]);
        return { taskSpaces: [] };
      },
      async createTaskSpace(name, profileId) {
        calls.push(["createTaskSpace", name, profileId]);
        return { taskId: name, id: 8, name };
      },
      useTaskSpace(id) {
        calls.push(["useTaskSpace", id]);
        return id;
      },
      async listTabs() {
        calls.push(["listTabs"]);
        return { tabs: [{ targetId: "target-profile-initial" }] };
      },
    },
    async () => {
      const task = await taskSpace("work research", { profileId: "Profile 2" });
      assert.equal(task.spaceId, 8);
      assert.equal(task.name, "work research");
    },
  );
  assert.deepEqual(calls, [
    ["listTaskSpaces"],
    ["createTaskSpace", "work research", "Profile 2"],
    ["useTaskSpace", 8],
    ["listTabs"],
  ]);
});

test("task-space helpers reject invalid locators before any native call", async () => {
  const calls = [];
  const record =
    (name) =>
    async (...args) => {
      calls.push([name, ...args]);
      throw new Error(`unexpected ${name}`);
    };
  const invalid = [undefined, null, "", "   ", {}, NaN, 1.5];
  await withEgo(
    {
      listTaskSpaces: record("listTaskSpaces"),
      createTaskSpace: record("createTaskSpace"),
      useTaskSpace: record("useTaskSpace"),
      claimTaskSpace: record("claimTaskSpace"),
    },
    async () => {
      for (const value of invalid) {
        await assert.rejects(
          () => taskSpace(value),
          (error) =>
            error instanceof TypeError &&
            /taskSpace expects a task-space name \(non-empty string\) or numeric id/.test(
              error.message,
            ) &&
            /pass entry\.id/.test(error.message),
        );
        await assert.rejects(() => useOrCreateTaskSpace(value), TypeError);
        await assert.rejects(() => switchTaskSpace(value), TypeError);
        await assert.rejects(() => claimTaskSpace(value), TypeError);
      }
      await assert.rejects(
        () => taskSpace(undefined, { profileId: "Profile 2" }),
        /taskSpace expects a task-space name/,
      );
      await assert.rejects(
        () => newTaskSpace(undefined),
        /newTaskSpace expects a non-empty task-space name, got undefined/,
      );
      await assert.rejects(() => newTaskSpace(7), TypeError);
    },
  );
  assert.deepEqual(calls, []);
});

test("taskSpace manages a newly created space's default tab as p1", async () => {
  const calls = [];
  await withEgo(
    {
      async listTaskSpaces() {
        calls.push(["listTaskSpaces"]);
        return { taskSpaces: [] };
      },
      async createTaskSpace(name) {
        calls.push(["createTaskSpace", name]);
        return { taskId: name, id: 9, name };
      },
      async useTaskSpace(id) {
        calls.push(["useTaskSpace", id]);
      },
      async listTabs() {
        calls.push(["listTabs"]);
        return {
          tabs: [
            {
              targetId: "target-initial",
              url: "chrome://newtab/",
              title: "New Tab",
              active: true,
            },
          ],
        };
      },
    },
    async () => {
      const task = await taskSpace("fresh research");
      const pages = await task.pages();
      assert.equal(pages.length, 1);
      assert.equal(pages[0].label, "p1");
      assert.equal(pages[0].targetId, "target-initial");
      assert.equal(pages[0].openedBy, "agent");
    },
  );
  assert.deepEqual(calls, [
    ["listTaskSpaces"],
    ["listTaskSpaces"],
    ["createTaskSpace", "fresh research"],
    ["useTaskSpace", 9],
    ["listTabs"],
    ["useTaskSpace", 9],
    ["listTabs"],
  ]);
});

test("resolving an existing v2 space cannot interrupt fresh p1 discovery", async () => {
  let selectedSpace;
  let releaseFirstInventory;
  let reportFirstInventory;
  const firstInventoryStarted = new Promise((resolve) => {
    reportFirstInventory = resolve;
  });
  const firstInventoryRelease = new Promise((resolve) => {
    releaseFirstInventory = resolve;
  });
  let inventoryCalls = 0;

  await withEgo(
    {
      async listTaskSpaces() {
        return {
          taskSpaces: [
            {
              taskId: "existing",
              id: 12,
              name: "existing",
              ownership: "agent",
            },
          ],
        };
      },
      async createTaskSpace(name) {
        return { taskId: name, id: 11, name };
      },
      async useTaskSpace(id) {
        selectedSpace = id;
      },
      async listTabs() {
        inventoryCalls += 1;
        if (inventoryCalls === 1) {
          reportFirstInventory();
          await firstInventoryRelease;
        }
        return {
          tabs: [
            {
              targetId:
                selectedSpace === 11 ? "target-fresh" : "target-existing",
            },
          ],
        };
      },
    },
    async () => {
      const freshPromise = taskSpace("fresh concurrent");
      await firstInventoryStarted;
      const existing = await taskSpace(12);
      assert.equal(existing.spaceId, 12);
      releaseFirstInventory();

      const fresh = await freshPromise;
      const pages = await fresh.pages();
      assert.deepEqual(
        pages.map((page) => [page.label, page.targetId]),
        [["p1", "target-fresh"]],
      );
    },
  );
});

test("taskSpace closes a new space when its default tab is ambiguous", async () => {
  const calls = [];
  await withEgo(
    {
      async listTaskSpaces() {
        calls.push(["listTaskSpaces"]);
        return { taskSpaces: [] };
      },
      async createTaskSpace(name) {
        calls.push(["createTaskSpace", name]);
        return { taskId: name, id: 10, name };
      },
      async useTaskSpace(id) {
        calls.push(["useTaskSpace", id]);
      },
      async closeTaskSpace() {
        calls.push(["closeTaskSpace"]);
      },
      async listTabs() {
        calls.push(["listTabs"]);
        return {
          tabs: [{ targetId: "target-a" }, { targetId: "target-b" }],
        };
      },
    },
    async () => {
      await assert.rejects(
        () => taskSpace("ambiguous runtime"),
        /new task space expected one default tab, found 2/,
      );
    },
  );
  assert.deepEqual(calls, [
    ["listTaskSpaces"],
    ["listTaskSpaces"],
    ["createTaskSpace", "ambiguous runtime"],
    ["useTaskSpace", 10],
    ["listTabs"],
    ["useTaskSpace", 10],
    ["closeTaskSpace"],
  ]);
});

test("taskSpace does not reuse an existing name when a profile is explicit", async () => {
  const calls = [];
  await withEgo(
    {
      async listTaskSpaces() {
        calls.push(["listTaskSpaces"]);
        return {
          taskSpaces: [
            {
              taskId: "work research",
              id: 7,
              name: "work research",
              ownership: "agent",
            },
          ],
        };
      },
      async createTaskSpace(name, profileId) {
        calls.push(["createTaskSpace", name, profileId]);
        return { taskId: name, id: 8, name };
      },
      useTaskSpace(id) {
        calls.push(["useTaskSpace", id]);
        return id;
      },
    },
    async () => {
      await assert.rejects(
        () => taskSpace("work research", { profileId: "Profile 2" }),
        /profileId only applies when creating a new task space.*already exists/,
      );
    },
  );
  assert.deepEqual(calls, [["listTaskSpaces"]]);
});

test("taskSpace rejects profile selection when resuming a numeric space id", async () => {
  await withEgo(
    {
      async listTaskSpaces() {
        throw new Error("must not inspect spaces");
      },
    },
    async () => {
      await assert.rejects(
        () => taskSpace(7, { profileId: "Profile 2" }),
        /profileId can only be used with a new task-space name/,
      );
    },
  );
});

test("taskSpace rejects empty profile ids before calling ego lite", async () => {
  await withEgo(
    {
      async listTaskSpaces() {
        throw new Error("must not inspect spaces");
      },
    },
    async () => {
      await assert.rejects(
        () => taskSpace("work research", { profileId: "" }),
        /taskSpace profileId must be a non-empty string/,
      );
    },
  );
});

test("switchTaskSpace selects a matching task space", async () => {
  const calls = [];
  await withEgo(
    {
      async listTaskSpaces() {
        return {
          taskSpaces: [
            {
              taskId: "checkout-flow",
              id: 7,
              name: "Checkout flow",
              ownership: "agent",
            },
          ],
        };
      },
      useTaskSpace(taskId) {
        calls.push(["useTaskSpace", taskId]);
        return taskId;
      },
    },
    async () => {
      assert.deepEqual(await switchTaskSpace(7), {
        taskId: "checkout-flow",
        id: 7,
        name: "Checkout flow",
        ownership: "agent",
      });
    },
  );
  assert.deepEqual(calls, [["useTaskSpace", 7]]);
});

test("switchTaskSpace rejects non-agent-owned task spaces", async () => {
  await withEgo(
    {
      async listTaskSpaces() {
        return {
          taskSpaces: [
            {
              taskId: "checkout-flow",
              id: 7,
              name: "checkout-flow",
              ownership: "user",
            },
          ],
        };
      },
      useTaskSpace() {},
    },
    async () => {
      await assert.rejects(
        () => switchTaskSpace("checkout-flow"),
        /switchTaskSpace requires an agent-owned task space/,
      );
    },
  );
});

test("switchTaskSpace awaits useTaskSpace binding errors", async () => {
  await withEgo(
    {
      async listTaskSpaces() {
        return {
          taskSpaces: [
            {
              taskId: "checkout-flow",
              id: 7,
              name: "checkout-flow",
              ownership: "agent",
            },
          ],
        };
      },
      async useTaskSpace() {
        return { error: "Task space not selected" };
      },
    },
    async () => {
      await assert.rejects(
        () => switchTaskSpace("checkout-flow"),
        /switchTaskSpace: Task space not selected/,
      );
    },
  );
});

test("newTaskSpace creates and selects an agent task space", async () => {
  const calls = [];
  await withEgo(
    {
      async createTaskSpace(name) {
        calls.push(["createTaskSpace", name]);
        // ego lite's create result may omit ownership even though creation by
        // this API always produces an Agent-owned space.
        return { taskId: name, id: 7, name };
      },
      useTaskSpace(taskId) {
        calls.push(["useTaskSpace", taskId]);
        return taskId;
      },
    },
    async () => {
      assert.deepEqual(await newTaskSpace("checkout-flow"), {
        taskId: "checkout-flow",
        id: 7,
        name: "checkout-flow",
        ownership: "agent",
      });
    },
  );
  assert.deepEqual(calls, [
    ["createTaskSpace", "checkout-flow"],
    ["useTaskSpace", 7],
  ]);
});

test("newTaskSpace rejects results without a numeric id", async () => {
  const calls = [];
  await withEgo(
    {
      async createTaskSpace(name) {
        calls.push(["createTaskSpace", name]);
        return { taskId: name, id: name, name };
      },
      async listTaskSpaces() {
        calls.push(["listTaskSpaces"]);
        return {
          taskSpaces: [
            {
              taskId: "checkout-flow",
              id: 7,
              name: "checkout-flow",
              ownership: "agent",
            },
          ],
        };
      },
      useTaskSpace(id) {
        calls.push(["useTaskSpace", id]);
      },
    },
    async () => {
      await assert.rejects(
        () => newTaskSpace("checkout-flow"),
        /newTaskSpace requires a numeric task space id/,
      );
    },
  );
  assert.deepEqual(calls, [["createTaskSpace", "checkout-flow"]]);
});

test("newTaskSpace throws on binding error objects", async () => {
  await withEgo(
    {
      async createTaskSpace() {
        return { error: "Task space already exists: checkout-flow" };
      },
      useTaskSpace() {},
    },
    async () => {
      await assert.rejects(
        () => newTaskSpace("checkout-flow"),
        /newTaskSpace: Task space already exists: checkout-flow/,
      );
    },
  );
});

test("useOrCreateTaskSpace reuses existing agent-owned spaces", async () => {
  const calls = [];
  await withEgo(
    {
      async listTaskSpaces() {
        calls.push(["listTaskSpaces"]);
        return {
          taskSpaces: [
            {
              taskId: "checkout-flow",
              id: 7,
              name: "checkout-flow",
              ownership: "agent",
            },
          ],
        };
      },
      useTaskSpace(taskId) {
        calls.push(["useTaskSpace", taskId]);
        return taskId;
      },
      async createTaskSpace(name) {
        calls.push(["createTaskSpace", name]);
        return { taskId: name, id: 8, name, ownership: "agent" };
      },
      async claimTaskSpace(id, name) {
        calls.push(["claimTaskSpace", id, name]);
        return { taskId: name, id, name, ownership: "agent" };
      },
    },
    async () => {
      assert.deepEqual(await useOrCreateTaskSpace("checkout-flow"), {
        taskId: "checkout-flow",
        id: 7,
        name: "checkout-flow",
        ownership: "agent",
      });
    },
  );
  assert.deepEqual(calls, [["listTaskSpaces"], ["useTaskSpace", 7]]);
});

function userOwnedCheckoutEgo(calls, extra = {}) {
  return {
    async listTaskSpaces() {
      calls.push(["listTaskSpaces"]);
      return {
        taskSpaces: [
          {
            taskId: "checkout-flow",
            id: 7,
            name: "checkout-flow",
            ownership: "user",
          },
        ],
      };
    },
    async createTaskSpace(name) {
      calls.push(["createTaskSpace", name]);
      return { taskId: name, id: 8, name, ownership: "agent" };
    },
    async claimTaskSpace(id, name) {
      calls.push(["claimTaskSpace", id, name]);
      return { taskId: name, id, name, ownership: "agent" };
    },
    ...extra,
  };
}

test("useOrCreateTaskSpace reports a user-owned name as EGO_TASK_SPACE_NAME_IN_USE", async () => {
  const calls = [];
  await withEgo(
    userOwnedCheckoutEgo(calls, {
      useTaskSpace(taskId) {
        calls.push(["useTaskSpace", taskId]);
        return taskId;
      },
    }),
    async () => {
      await assert.rejects(
        () => useOrCreateTaskSpace("checkout-flow"),
        (error) => {
          assert.equal(error.error_code, "EGO_TASK_SPACE_NAME_IN_USE");
          assert.match(
            error.message,
            /^useOrCreateTaskSpace: A task space named "checkout-flow" already exists and belongs to the user\./,
          );
          assert.match(error.message, /claimTaskSpace\(7\)/);
          assert.doesNotMatch(
            error.message,
            /Control of this task space is with the user/,
          );
          return true;
        },
      );
    },
  );
  // Neither selected, claimed, nor duplicated.
  assert.deepEqual(calls, [["listTaskSpaces"]]);
});

test("taskSpace reports a user-owned name as EGO_TASK_SPACE_NAME_IN_USE", async () => {
  const calls = [];
  await withEgo(userOwnedCheckoutEgo(calls), async () => {
    await assert.rejects(
      () => taskSpace("checkout-flow"),
      (error) => {
        assert.equal(error.error_code, "EGO_TASK_SPACE_NAME_IN_USE");
        assert.match(error.message, /^taskSpace: A task space named/);
        return true;
      },
    );
  });
  assert.deepEqual(calls, [["listTaskSpaces"]]);
});

test("useOrCreateTaskSpace selects a user-owned space targeted by id without claiming and surfaces the owned user-control guidance", async () => {
  const calls = [];
  await withEgo(
    userOwnedCheckoutEgo(calls, {
      useTaskSpace(taskId) {
        calls.push(["useTaskSpace", taskId]);
        // Native attaches the stable code; resolveEgoError overrides the live
        // text with ego-browser's owned EGO_TASK_SPACE_USER_IN_CONTROL guidance.
        return {
          error: "The task is under user control",
          error_code: "EGO_TASK_SPACE_USER_IN_CONTROL",
        };
      },
    }),
    async () => {
      await assert.rejects(
        () => useOrCreateTaskSpace(7),
        /useOrCreateTaskSpace: Control of this task space is with the user/,
      );
    },
  );
  assert.deepEqual(calls, [["listTaskSpaces"], ["useTaskSpace", 7]]);
});

test("claimTaskSpace returns a TaskSpace after claiming and selecting", async () => {
  const calls = [];
  let tabLists = 0;
  await withEgo(
    {
      async listTaskSpaces() {
        calls.push(["listTaskSpaces"]);
        return {
          taskSpaces: [
            {
              taskId: "checkout-flow",
              id: 7,
              name: "checkout-flow",
              createdBy: "user",
              ownership: "user",
            },
          ],
        };
      },
      async claimTaskSpace(id, name) {
        calls.push(["claimTaskSpace", id, name]);
        // The native claim response does not say who created the space.
        return { taskId: name, id, name };
      },
      useTaskSpace(taskId) {
        calls.push(["useTaskSpace", taskId]);
        return taskId;
      },
      async listTabs() {
        calls.push(["listTabs"]);
        if (++tabLists === 1) return { tabs: [] };
        return { tabs: [{ targetId: "claimed-tab", active: true }] };
      },
    },
    async () => {
      const task = await claimTaskSpace("checkout-flow");
      assert.deepEqual(JSON.parse(JSON.stringify(task)), {
        taskId: "checkout-flow",
        id: 7,
        name: "checkout-flow",
        createdBy: "user",
        ownership: "agent",
      });
      assert.equal(task.spaceId, 7);
      assert.equal(typeof task.newPage, "function");
    },
  );
  assert.deepEqual(calls, [
    ["listTaskSpaces"],
    ["claimTaskSpace", 7, "checkout-flow"],
    ["useTaskSpace", 7],
    ["useTaskSpace", 7],
    ["listTabs"],
    ["useTaskSpace", 7],
    ["listTabs"],
  ]);
});

test("claimTaskSpace rejects a native result that explicitly leaves the user in control", async () => {
  for (const ownership of ["user", "agentDelegatedToUser"]) {
    await withEgo(
      {
        async listTaskSpaces() {
          return {
            taskSpaces: [{ id: 21, name: "work", ownership: "user" }],
          };
        },
        async claimTaskSpace() {
          return { id: 21, name: "work", ownership };
        },
        async useTaskSpace() {
          assert.fail("a rejected claim must not select the space");
        },
        async listTabs() {
          assert.fail("a rejected claim must not capture the user boundary");
        },
      },
      () =>
        assert.rejects(
          () => claimTaskSpace(21),
          /did not transfer Agent control/,
        ),
    );
  }
});

test("claimTaskSpace claims an unnamed user space without renaming it", async () => {
  const calls = [];
  await withEgo(
    {
      async listTaskSpaces() {
        return {
          taskSpaces: [{ taskId: "", id: 0, name: "", ownership: "user" }],
        };
      },
      async claimTaskSpace(...args) {
        calls.push(["claimTaskSpace", ...args]);
        return { taskId: "", id: args[0], name: "" };
      },
      useTaskSpace() {},
      async listTabs() {
        return { tabs: [{ targetId: "unnamed-tab", active: true }] };
      },
    },
    async () => {
      const task = await claimTaskSpace(0);
      assert.equal(task.spaceId, 0);
      assert.equal(task.name, "");
    },
  );
  assert.deepEqual(calls, [["claimTaskSpace", 0]]);
});

test("takeOverTaskSpace cannot select or renew a finished space", async () => {
  await withEgo(
    {
      async listTaskSpaces() {
        return { taskSpaces: [{ id: 7, name: "finished", ownership: "user" }] };
      },
      async useTaskSpace() {
        assert.fail("finished space must not be selected");
      },
      async takeOverTaskSpace() {
        assert.fail("finished space must be claimed");
      },
    },
    async () => {
      await assert.rejects(() => takeOverTaskSpace(7), {
        error_code: "EGO_TASK_SPACE_INACTIVE",
      });
    },
  );
});

test("takeOverTaskSpace returns a TaskSpace when a space is specified", async () => {
  const calls = [];
  await withEgo(
    {
      async listTaskSpaces() {
        calls.push(["listTaskSpaces"]);
        return {
          taskSpaces: [
            {
              taskId: "checkout-flow",
              id: 7,
              name: "checkout-flow",
              ownership: "agentDelegatedToUser",
            },
          ],
        };
      },
      async useTaskSpace(id) {
        calls.push(["useTaskSpace", id]);
      },
      async takeOverTaskSpace() {
        calls.push(["takeOverTaskSpace"]);
      },
      async listTabs() {
        calls.push(["listTabs"]);
        return { tabs: [{ targetId: "takeover-tab", active: true }] };
      },
    },
    async () => {
      const task = await takeOverTaskSpace(7);
      assert.equal(task.spaceId, 7);
      assert.equal(task.ownership, "agent");
      assert.equal(typeof task.newPage, "function");
    },
  );
  assert.deepEqual(calls, [
    ["listTaskSpaces"],
    ["useTaskSpace", 7],
    ["takeOverTaskSpace"],
    ["useTaskSpace", 7],
    ["listTabs"],
  ]);
});

test("takeOverTaskSpace does not invent a user boundary when Agent already controls the space", async () => {
  const calls = [];
  await withEgo(
    {
      async listTaskSpaces() {
        calls.push(["listTaskSpaces"]);
        return {
          taskSpaces: [
            {
              taskId: "checkout-flow",
              id: 7,
              name: "checkout-flow",
              ownership: "agent",
            },
          ],
        };
      },
      async useTaskSpace(id) {
        calls.push(["useTaskSpace", id]);
      },
      async takeOverTaskSpace() {
        calls.push(["takeOverTaskSpace"]);
      },
      async listTabs() {
        calls.push(["listTabs"]);
        return { tabs: [] };
      },
    },
    async () => {
      const task = await takeOverTaskSpace(7);
      assert.equal(task.userPage(), undefined);
    },
  );
  assert.deepEqual(calls, [
    ["listTaskSpaces"],
    ["useTaskSpace", 7],
    ["takeOverTaskSpace"],
  ]);
});

test("takeover owns native selection until the control transfer finishes", async () => {
  const selectionStarted = Promise.withResolvers();
  const selectionMayFinish = Promise.withResolvers();
  let selected;
  const calls = [];
  await withEgo(
    {
      async listTaskSpaces() {
        return {
          taskSpaces: [{ id: 18, name: "recovery", ownership: "agent" }],
        };
      },
      async useTaskSpace(id) {
        selected = id;
        calls.push(id);
        if (id === 18) {
          selectionStarted.resolve();
          await selectionMayFinish.promise;
        }
      },
      async takeOverTaskSpace() {
        calls.push(`takeover:${selected}`);
      },
    },
    async () => {
      const takeover = takeOverTaskSpace(18);
      await selectionStarted.promise;
      const otherSpace = withSpace(19, () => undefined);
      await new Promise((resolve) => setImmediate(resolve));
      selectionMayFinish.resolve();
      await Promise.all([takeover, otherSpace]);
      assert.deepEqual(calls, [18, "takeover:18", 19]);
    },
  );
});

test("native takeover evidence captures a fresh user Page for each real transfer", async () => {
  const space = { id: 82, name: "takeover-twice", ownership: "agent" };
  let active = "first-user";
  await withEgo(
    {
      async listTaskSpaces() {
        return { taskSpaces: [space] };
      },
      async useTaskSpace() {},
      async takeOverTaskSpace() {
        return { done: true, previousOwnership: "agentDelegatedToUser" };
      },
      async listTabs() {
        return { tabs: [{ targetId: active, active: true }] };
      },
    },
    async () => {
      const first = await takeOverTaskSpace(space.id);
      const oldPage = first.userPage();
      assert.equal(oldPage.targetId, "first-user");
      active = "second-user";
      const second = await takeOverTaskSpace(space.id);
      assert.equal(second.userPage().targetId, "second-user");
      await assert.rejects(() => oldPage.url(), /control/);
    },
  );
});

test("claimTaskSpace throws on an unknown task space", async () => {
  const calls = [];
  await withEgo(
    {
      async listTaskSpaces() {
        calls.push(["listTaskSpaces"]);
        return { taskSpaces: [] };
      },
      async claimTaskSpace(id, name) {
        calls.push(["claimTaskSpace", id, name]);
        return { taskId: name, id, name, ownership: "agent" };
      },
    },
    async () => {
      await assert.rejects(
        () => claimTaskSpace("checkout-flow"),
        /task space not found: checkout-flow/,
      );
    },
  );
  assert.deepEqual(calls, [["listTaskSpaces"]]);
});

test("useOrCreateTaskSpace creates missing spaces", async () => {
  const calls = [];
  await withEgo(
    {
      async listTaskSpaces() {
        calls.push(["listTaskSpaces"]);
        return { taskSpaces: [] };
      },
      async createTaskSpace(name) {
        calls.push(["createTaskSpace", name]);
        return { taskId: name, id: 7, name, ownership: "agent" };
      },
      useTaskSpace(taskId) {
        calls.push(["useTaskSpace", taskId]);
        return taskId;
      },
    },
    async () => {
      assert.deepEqual(await useOrCreateTaskSpace("checkout-flow"), {
        taskId: "checkout-flow",
        id: 7,
        name: "checkout-flow",
        ownership: "agent",
      });
    },
  );
  assert.deepEqual(calls, [
    ["listTaskSpaces"],
    ["listTaskSpaces"],
    ["createTaskSpace", "checkout-flow"],
    ["useTaskSpace", 7],
  ]);
});

test("useOrCreateTaskSpace resolves string names before numeric id strings", async () => {
  const calls = [];
  await withEgo(
    {
      async listTaskSpaces() {
        calls.push(["listTaskSpaces"]);
        return {
          taskSpaces: [
            {
              taskId: "plain-seven",
              id: 7,
              name: "plain-seven",
              ownership: "agent",
            },
            { taskId: "7", id: 8, name: "7", ownership: "agent" },
          ],
        };
      },
      useTaskSpace(id) {
        calls.push(["useTaskSpace", id]);
        return id;
      },
    },
    async () => {
      assert.deepEqual(await useOrCreateTaskSpace("7"), {
        taskId: "7",
        id: 8,
        name: "7",
        ownership: "agent",
      });
    },
  );
  assert.deepEqual(calls, [["listTaskSpaces"], ["useTaskSpace", 8]]);
});

test("useOrCreateTaskSpace rejects missing numeric ids instead of creating", async () => {
  const calls = [];
  await withEgo(
    {
      async listTaskSpaces() {
        calls.push(["listTaskSpaces"]);
        return { taskSpaces: [] };
      },
      async createTaskSpace(name) {
        calls.push(["createTaskSpace", name]);
        return {
          taskId: String(name),
          id: 7,
          name: String(name),
          ownership: "agent",
        };
      },
    },
    async () => {
      await assert.rejects(
        () => useOrCreateTaskSpace(7),
        /task space not found: 7/,
      );
    },
  );
  assert.deepEqual(calls, [["listTaskSpaces"]]);
});

test("closeAllTaskSpaces selects and closes every space, then verifies removal", async () => {
  const calls = [];
  const remaining = new Set([7, 8]);
  await withEgo(
    {
      async listTaskSpaces() {
        calls.push(["listTaskSpaces"]);
        return {
          taskSpaces: [...remaining].map((id) => ({
            id,
            name: `space-${id}`,
            ownership: id === 8 ? "user" : "agent",
          })),
        };
      },
      useTaskSpace(id) {
        calls.push(["useTaskSpace", id]);
      },
      closeTaskSpace() {
        calls.push(["closeTaskSpace"]);
        remaining.clear();
      },
    },
    async () => {
      assert.deepEqual(await helperExports.closeAllTaskSpaces(), {
        closed: [7, 8],
        failed: [],
      });
    },
  );
  assert.deepEqual(calls, [
    ["listTaskSpaces"],
    ["useTaskSpace", 7],
    ["closeTaskSpace"],
    ["listTaskSpaces"],
    ["useTaskSpace", 8],
    ["closeTaskSpace"],
    ["listTaskSpaces"],
  ]);
});

test("closeAllTaskSpaces reports spaces that remain listed after close", async () => {
  await withEgo(
    {
      async listTaskSpaces() {
        return { taskSpaces: [{ id: 7, name: "stuck" }] };
      },
      useTaskSpace() {},
      closeTaskSpace() {},
    },
    async () => {
      assert.deepEqual(await helperExports.closeAllTaskSpaces(), {
        closed: [],
        failed: [{ id: 7, error: "task space 7 is still listed after close" }],
      });
    },
  );
});

test("completeTaskSpace selects by numeric id before completing", async () => {
  const calls = [];
  await withEgo(
    {
      async listTaskSpaces() {
        calls.push(["listTaskSpaces"]);
        return {
          taskSpaces: [
            {
              taskId: "checkout-flow",
              id: 7,
              name: "checkout-flow",
              ownership: "agent",
            },
          ],
        };
      },
      useTaskSpace(id) {
        calls.push(["useTaskSpace", id]);
        return id;
      },
      async completeTaskSpace() {
        calls.push(["completeTaskSpace"]);
        return "7 task space completed.";
      },
    },
    async () => {
      await completeTaskSpace("checkout-flow", { keep: true });
    },
  );
  assert.deepEqual(calls, [
    ["listTaskSpaces"],
    ["useTaskSpace", 7],
    ["completeTaskSpace"],
  ]);
});

test("completeTaskSpace waits for async useTaskSpace before completing", async () => {
  const calls = [];
  await withEgo(
    {
      async listTaskSpaces() {
        calls.push(["listTaskSpaces"]);
        return {
          taskSpaces: [
            {
              taskId: "checkout-flow",
              id: 7,
              name: "checkout-flow",
              ownership: "agent",
            },
          ],
        };
      },
      async useTaskSpace(id) {
        calls.push(["useTaskSpace:start", id]);
        await new Promise((resolve) => setTimeout(resolve, 0));
        calls.push(["useTaskSpace:end", id]);
      },
      async completeTaskSpace() {
        calls.push(["completeTaskSpace"]);
        return "7 task space completed.";
      },
    },
    async () => {
      await completeTaskSpace("checkout-flow", { keep: true });
    },
  );
  assert.deepEqual(calls, [
    ["listTaskSpaces"],
    ["useTaskSpace:start", 7],
    ["useTaskSpace:end", 7],
    ["completeTaskSpace"],
  ]);
});

test("legacy completion revokes existing TaskSpace and Page handles immediately", async () => {
  const space = { id: 83, name: "finish-legacy", ownership: "agent" };
  await withEgo(
    {
      async listTaskSpaces() {
        return { taskSpaces: [space] };
      },
      async useTaskSpace() {},
      async completeTaskSpace() {
        space.ownership = "user";
      },
    },
    async () => {
      const task = await useTaskSpace(space.id);
      const page = task.page("p1");
      assert.deepEqual(await completeTaskSpace(space.id, { keep: true }), {
        done: true,
      });
      await assert.rejects(() => page.url(), /already finished/);
      await assert.rejects(() => task.tabs(), /already finished/);
    },
  );
});

test("completeTaskSpace claims user-owned spaces before closing", async () => {
  const calls = [];
  await withEgo(
    {
      async listTaskSpaces() {
        calls.push(["listTaskSpaces"]);
        return {
          taskSpaces: [
            {
              taskId: "checkout-flow",
              id: 7,
              name: "checkout-flow",
              ownership: "user",
            },
          ],
        };
      },
      async claimTaskSpace(id, name) {
        calls.push(["claimTaskSpace", id, name]);
        return { taskId: name, id, name, ownership: "agent" };
      },
      async useTaskSpace(id) {
        calls.push(["useTaskSpace", id]);
        return id;
      },
      async closeTaskSpace() {
        calls.push(["closeTaskSpace"]);
        return "7 task space closed.";
      },
    },
    async () => {
      const result = await completeTaskSpace("checkout-flow", { keep: false });
      assert.deepEqual(result, { done: true });
    },
  );
  assert.deepEqual(calls, [
    ["listTaskSpaces"],
    ["claimTaskSpace", 7, "checkout-flow"],
    ["useTaskSpace", 7],
    ["closeTaskSpace"],
  ]);
});

test("legacy close requires explicitly taking control of a delegated space", async () => {
  await withEgo(
    {
      async listTaskSpaces() {
        return {
          taskSpaces: [
            { id: 7, name: "delegated", ownership: "agentDelegatedToUser" },
          ],
        };
      },
      async useTaskSpace() {
        return 7;
      },
      async closeTaskSpace() {
        assert.fail("must not close a task under delegated control");
      },
    },
    () =>
      assert.rejects(
        () => completeTaskSpace(7, { keep: false }),
        /takeOverTaskSpace/,
      ),
  );
});

test("legacy close verifies ownership after a claim that only returns an ID", async () => {
  for (const claimedOwnership of ["agent", "user"]) {
    let ownership = "user";
    let closes = 0;
    await withEgo(
      {
        async listTaskSpaces() {
          return { taskSpaces: [{ id: 7, name: "work", ownership }] };
        },
        async claimTaskSpace() {
          ownership = claimedOwnership;
          return { id: 7 };
        },
        async useTaskSpace() {},
        async closeTaskSpace() {
          closes++;
        },
      },
      async () => {
        const close = () => completeTaskSpace(7, { keep: false });
        if (claimedOwnership === "agent") {
          assert.deepEqual(await close(), { done: true });
          assert.equal(closes, 1);
        } else {
          await assert.rejects(close, /without Agent control/);
          assert.equal(closes, 0);
        }
      },
    );
  }
});

test("completeTaskSpace keeps its original decision while queued", async () => {
  const holding = Promise.withResolvers();
  const release = Promise.withResolvers();
  await withEgo(
    {
      async listTaskSpaces() {
        return { taskSpaces: [{ id: 21, name: "work", ownership: "user" }] };
      },
      async claimTaskSpace() {
        assert.fail("a keep request must not claim a user-owned space");
      },
      async closeTaskSpace() {
        assert.fail("a keep request must not close a user-owned space");
      },
    },
    async () => {
      const busy = withSelection(async () => {
        holding.resolve();
        await release.promise;
      });
      await holding.promise;
      const options = { keep: true };
      const queued = completeTaskSpace(21, options);
      options.keep = false;
      release.resolve();
      await busy;
      assert.deepEqual(await queued, { done: false, skipped: "user-owned" });
    },
  );
});

test("completeTaskSpace keep true skips user-owned spaces and reports it", async () => {
  const calls = [];
  await withEgo(
    {
      async listTaskSpaces() {
        calls.push(["listTaskSpaces"]);
        return {
          taskSpaces: [
            {
              taskId: "checkout-flow",
              id: 7,
              name: "checkout-flow",
              ownership: "user",
            },
          ],
        };
      },
      async completeTaskSpace() {
        calls.push(["completeTaskSpace"]);
      },
    },
    async () => {
      const result = await completeTaskSpace("checkout-flow", { keep: true });
      assert.deepEqual(result, { done: false, skipped: "user-owned" });
    },
  );
  assert.deepEqual(calls, [["listTaskSpaces"]]);
});

test("handOffTaskSpace skips user-owned spaces and reports it", async () => {
  const calls = [];
  await withEgo(
    {
      async listTaskSpaces() {
        calls.push(["listTaskSpaces"]);
        return {
          taskSpaces: [
            {
              taskId: "checkout-flow",
              id: 7,
              name: "checkout-flow",
              ownership: "user",
            },
          ],
        };
      },
      async handOffTaskSpace() {
        calls.push(["handOffTaskSpace"]);
      },
    },
    async () => {
      const result = await handOffTaskSpace("checkout-flow");
      assert.deepEqual(result, { done: false, skipped: "user-owned" });
    },
  );
  assert.deepEqual(calls, [["listTaskSpaces"]]);
});

test("handOffTaskSpace reports done for agent-owned spaces", async () => {
  const calls = [];
  await withEgo(
    {
      async listTaskSpaces() {
        calls.push(["listTaskSpaces"]);
        return {
          taskSpaces: [
            {
              taskId: "checkout-flow",
              id: 7,
              name: "checkout-flow",
              ownership: "agent",
            },
          ],
        };
      },
      async useTaskSpace(id) {
        calls.push(["useTaskSpace", id]);
        return id;
      },
      async handOffTaskSpace() {
        calls.push(["handOffTaskSpace"]);
      },
    },
    async () => {
      const result = await handOffTaskSpace("checkout-flow");
      assert.deepEqual(result, { done: true });
    },
  );
  assert.deepEqual(calls, [
    ["listTaskSpaces"],
    ["useTaskSpace", 7],
    ["handOffTaskSpace"],
  ]);
});

test("selected-space legacy handoff and takeover share v2 control boundaries", async () => {
  const space = { id: 84, name: "handoff-legacy", ownership: "agent" };
  const tabs = [{ targetId: "before", active: true }];
  const ledger = new PageLedgerStore({
    rootDir: stateDir,
    browserInstanceId: runtimeInstanceId,
  });
  await withEgo(
    {
      async listTaskSpaces() {
        return { taskSpaces: [space] };
      },
      async useTaskSpace() {},
      async handOffTaskSpace() {
        space.ownership = "agentDelegatedToUser";
      },
      async takeOverTaskSpace() {
        space.ownership = "agent";
      },
      async listTabs() {
        return { tabs };
      },
    },
    async () => {
      const task = await useTaskSpace(space.id);
      const page = (await task.pages())[0];
      await handOffTaskSpace();
      await assert.rejects(() => page.url(), /handed off/);
      assert.equal((await ledger.read(space.id)).userControlPending, true);
      tabs[0].active = false;
      tabs.push({ targetId: "opened-by-user", active: true });
      assert.equal(await takeOverTaskSpace(), undefined);
      const user = Object.values((await ledger.read(space.id)).pages).find(
        (page) => page.targetId === "opened-by-user",
      );
      assert.equal(user.openedBy, "unknown");
      await assert.rejects(() => page.url(), /handed off/);
    },
  );
});

for (const [label, change, ownership] of [
  ["handoff", handOffTaskSpace, "agent"],
  ["takeover", takeOverTaskSpace, "agentDelegatedToUser"],
]) {
  test(`implicit ${label} stays bound while another selection is queued`, async () => {
    let active;
    const spaces = [
      { id: 84, name: "original", ownership: "agent" },
      { id: 85, name: "next", ownership: "agent" },
    ];
    const changed = [];
    await withEgo(
      {
        async listTaskSpaces() {
          return { taskSpaces: spaces };
        },
        async useTaskSpace(id) {
          active = id;
        },
        async listTabs() {
          return { tabs: [{ targetId: `tab-${active}`, active: true }] };
        },
        async handOffTaskSpace() {
          changed.push(active);
        },
        async takeOverTaskSpace() {
          changed.push(active);
          spaces.find(({ id }) => id === active).ownership = "agent";
        },
      },
      async () => {
        await withSpace(84, () => {});
        spaces[0].ownership = ownership;
        let resume;
        const held = new Promise((resolve) => (resume = resolve));
        const switching = withSelection(async () => {
          await held;
          await selectNativeTaskSpace(globalThis.ego, 85, "test switch");
        });
        const changing = change();
        resume();
        await Promise.all([switching, changing]);
        assert.deepEqual(changed, [84]);
      },
    );
  });
}

test("implicit control mutations require a known selection", async () => {
  const unexpected = () => assert.fail("must not mutate an unbound space");
  await withEgo(
    { handOffTaskSpace: unexpected, takeOverTaskSpace: unexpected },
    async () => {
      await assert.rejects(() => handOffTaskSpace(), /cannot verify/);
      await assert.rejects(() => takeOverTaskSpace(), /cannot verify/);
    },
  );
});

test("a second takeover without a locally observed handoff captures the new user tab", async () => {
  const space = {
    id: 86,
    name: "takeover-twice",
    ownership: "agentDelegatedToUser",
  };
  let tabs = [{ targetId: "first-user-tab", active: true }];
  await withEgo(
    {
      async listTaskSpaces() {
        return { taskSpaces: [space] };
      },
      async useTaskSpace() {},
      async listTabs() {
        return { tabs };
      },
      async takeOverTaskSpace() {
        const previousOwnership = space.ownership;
        space.ownership = "agent";
        return { previousOwnership };
      },
    },
    async () => {
      const first = await takeOverTaskSpace(86);
      assert.equal(first.userPage().targetId, "first-user-tab");
      space.ownership = "agentDelegatedToUser";
      tabs = [
        { targetId: "first-user-tab" },
        { targetId: "second-user-tab", active: true },
      ];
      const second = await takeOverTaskSpace(86);
      assert.equal(second.userPage().targetId, "second-user-tab");
      assert.throws(() => first.userPage(), /under user control/);
    },
  );
});

test("selected-space takeover rejects a remembered space missing from the list", async () => {
  let listed = true;
  await withEgo(
    {
      async listTaskSpaces() {
        return {
          taskSpaces: listed
            ? [{ id: 85, name: "lost", ownership: "agent" }]
            : [],
        };
      },
      async useTaskSpace() {},
      async listTabs() {
        return { tabs: [{ targetId: "before", active: true }] };
      },
      async takeOverTaskSpace() {
        assert.fail("must not take over a different space");
      },
    },
    async () => {
      const task = await useTaskSpace(85);
      await task.tabs();
      listed = false;
      await assert.rejects(() => takeOverTaskSpace(), /task space.*not found/i);
    },
  );
});

test("a null control locator never acts on the selected native space", async () => {
  const unexpected = () => assert.fail("must not mutate native selection");
  await withEgo(
    { handOffTaskSpace: unexpected, takeOverTaskSpace: unexpected },
    async () => {
      await assert.rejects(
        () => handOffTaskSpace(null),
        /numeric id, got null/,
      );
      await assert.rejects(
        () => takeOverTaskSpace(null),
        /numeric id, got null/,
      );
    },
  );
});

test("useOrCreateTaskSpace rejects unknown ownership", async () => {
  await withEgo(
    {
      async listTaskSpaces() {
        return {
          taskSpaces: [
            {
              taskId: "checkout-flow",
              id: 7,
              name: "checkout-flow",
              ownership: "shared",
            },
          ],
        };
      },
    },
    async () => {
      await assert.rejects(
        () => useOrCreateTaskSpace("checkout-flow"),
        /ownership "shared"/,
      );
    },
  );
});

// The probe in waitForAgentControl keys on ego.snapshot()'s rejection carrying
// error_code === EGO_TASK_SPACE_USER_IN_CONTROL (the documented contract), not on
// message wording. These tests pin that contract so a runtime that stops setting
// the code surfaces as a failing test rather than a silent regression.
function taskSpaceEgo(snapshot) {
  return {
    async listTaskSpaces() {
      return {
        taskSpaces: [{ taskId: "t", id: 1, name: "t", ownership: "agent" }],
      };
    },
    async useTaskSpace() {
      return 1;
    },
    snapshot,
  };
}

test("waitForAgentControl accepts the currently selected space without a locator", async () => {
  let probes = 0;
  await withEgo(
    {
      async snapshot() {
        probes++;
        return { snapshot: "" };
      },
    },
    () => waitForAgentControl(undefined, { timeout: 0 }),
  );
  assert.equal(probes, 1);
});

test("an unbound control wait cannot report success against a later selection", async () => {
  let probes = 0;
  await withEgo(
    {
      async snapshot() {
        if (++probes === 1) {
          throw Object.assign(new Error("user control"), {
            error_code: "EGO_TASK_SPACE_USER_IN_CONTROL",
          });
        }
        return { content: "" };
      },
    },
    async () => {
      await assert.rejects(
        () => waitForAgentControl(undefined, { interval: 0, timeout: 1 }),
        /specify its name or id/,
      );
    },
  );
  assert.equal(probes, 1);
});

test("an unbound control wait rejects a selection made before its first probe", async () => {
  let startSelection;
  const started = new Promise((resolve) => (startSelection = resolve));
  let finishSelection;
  const canFinish = new Promise((resolve) => (finishSelection = resolve));
  await withEgo(
    {
      async useTaskSpace() {
        startSelection();
        await canFinish;
        return 7;
      },
      async snapshot() {
        return { snapshot: "" };
      },
    },
    async () => {
      const switching = withSpace(7, () => {});
      await started;
      const wait = assert.rejects(
        () => waitForAgentControl(undefined, { timeout: 0 }),
        /specify its name or id/,
      );
      finishSelection();
      await Promise.all([switching, wait]);
    },
  );
});

test("waitForAgentControl retries while snapshot reports user control", async () => {
  const restore = helperExports.__testing.setOverrides({
    sleep: () => Promise.resolve(),
  });
  let calls = 0;
  try {
    await withEgo(
      taskSpaceEgo(async () => {
        calls += 1;
        if (calls < 3) {
          throw Object.assign(new Error("anything at all"), {
            error_code: "EGO_TASK_SPACE_USER_IN_CONTROL",
          });
        }
        return { content: "" };
      }),
      async () => {
        await waitForAgentControl("t", { interval: 0, timeout: 5 });
      },
    );
  } finally {
    restore();
  }
  assert.equal(calls, 3);
});

test("waitForAgentControl retries when snapshot resolves a user-control error", async () => {
  const restore = helperExports.__testing.setOverrides({
    sleep: () => Promise.resolve(),
  });
  let calls = 0;
  try {
    await withEgo(
      taskSpaceEgo(async () => {
        calls += 1;
        if (calls < 3) {
          return {
            error: "manual_takeover",
            error_code: "EGO_TASK_SPACE_USER_IN_CONTROL",
          };
        }
        return { content: "" };
      }),
      async () => {
        await waitForAgentControl("t", { interval: 0, timeout: 5 });
      },
    );
  } finally {
    restore();
  }
  assert.equal(calls, 3);
});

test("waitForAgentControl propagates non-user-control snapshot errors", async () => {
  await withEgo(
    taskSpaceEgo(async () => {
      throw Object.assign(new Error("snapshot failed"), {
        error_code: "EGO_SNAPSHOT_FAILED",
      });
    }),
    async () => {
      await assert.rejects(
        () => waitForAgentControl("t", { interval: 0, timeout: 5 }),
        /snapshot failed/,
      );
    },
  );
});

test("createTaskSpace creates a new space with p1 and optional profileId", async () => {
  const calls = [];
  await withEgo(
    {
      async listTaskSpaces() {
        return { taskSpaces: [] };
      },
      async createTaskSpace(...args) {
        calls.push(["createTaskSpace", args]);
        return { id: 31, name: args[0], ownership: "agent" };
      },
      async useTaskSpace(id) {
        calls.push(["useTaskSpace", id]);
      },
      async listTabs() {
        return {
          tabs: [
            {
              targetId: "T_NEW_31",
              url: "about:blank",
              title: "",
              active: true,
            },
          ],
        };
      },
    },
    async () => {
      const task = await createTaskSpace("flight search", {
        profileId: "Profile 2",
      });
      assert.equal(task.spaceId, 31);
      assert.equal(task.name, "flight search");
      assert.equal(task.ownership, "agent");
      const pages = await task.pages();
      assert.deepEqual(
        pages.map((p) => [p.label, p.targetId]),
        [["p1", "T_NEW_31"]],
      );
      assert.deepEqual(calls[0], [
        "createTaskSpace",
        ["flight search", "Profile 2"],
      ]);
    },
  );
});

test("concurrent explicit same-name creation checks the name inside the native lease", async () => {
  const spaces = [];
  let creations = 0;
  await withEgo(
    {
      async listTaskSpaces() {
        return { taskSpaces: [...spaces] };
      },
      async createTaskSpace(name) {
        creations++;
        const space = {
          id: 850 + creations,
          name,
          createdBy: "agent",
          ownership: "agent",
        };
        spaces.push(space);
        return space;
      },
      async useTaskSpace() {},
      async listTabs() {
        return { tabs: [{ targetId: "initial-page", active: true }] };
      },
    },
    async () => {
      const results = await Promise.allSettled([
        createTaskSpace("unique"),
        createTaskSpace("unique"),
      ]);
      assert.equal(creations, 1);
      assert.equal(
        results.filter((result) => result.status === "fulfilled").length,
        1,
      );
      assert.match(
        results.find((result) => result.status === "rejected").reason.message,
        /already exists/,
      );
    },
  );
});

test("createTaskSpace rejects invalid names and options before calling ego lite", async () => {
  let called = false;
  await withEgo(
    {
      async listTaskSpaces() {
        called = true;
        return { taskSpaces: [] };
      },
      async createTaskSpace() {
        called = true;
        return { id: 1, name: "x" };
      },
    },
    async () => {
      for (const bad of [undefined, null, "", "   ", 42]) {
        await assert.rejects(
          () => createTaskSpace(bad),
          /createTaskSpace expects a non-empty task-space name/,
        );
      }
      await assert.rejects(
        () => createTaskSpace("trip", { profileId: "" }),
        /createTaskSpace profileId must be a non-empty string/,
      );
      await assert.rejects(
        () => createTaskSpace("trip", { unknown: true }),
        /unknown option: unknown/,
      );
      assert.equal(called, false);
    },
  );
});

test("createTaskSpace fails with EGO_TASK_SPACE_NAME_IN_USE when name already exists", async () => {
  let createCalls = 0;
  await withEgo(
    {
      async listTaskSpaces() {
        return {
          taskSpaces: [
            { id: 1, name: "active-agent", ownership: "agent" },
            {
              id: 2,
              name: "user-space",
              ownership: "user",
              createdBy: "user",
            },
            {
              id: 3,
              name: "handed-off",
              ownership: "agentDelegatedToUser",
              createdBy: "agent",
            },
          ],
        };
      },
      async createTaskSpace() {
        createCalls += 1;
        return { id: 99, name: "unexpected" };
      },
    },
    async () => {
      await assert.rejects(
        () => createTaskSpace("active-agent"),
        (error) => {
          assert.equal(error.error_code, "EGO_TASK_SPACE_NAME_IN_USE");
          assert.match(error.message, /useTaskSpace\("active-agent"\)/);
          return true;
        },
      );
      await assert.rejects(
        () => createTaskSpace("user-space"),
        (error) => {
          assert.equal(error.error_code, "EGO_TASK_SPACE_NAME_IN_USE");
          assert.match(error.message, /belongs to the user/);
          assert.match(error.message, /claimTaskSpace\(2\)/);
          return true;
        },
      );
      await assert.rejects(
        () => createTaskSpace("handed-off"),
        (error) => {
          assert.equal(error.error_code, "EGO_TASK_SPACE_NAME_IN_USE");
          assert.match(error.message, /takeOverTaskSpace\(3\)/);
          return true;
        },
      );
      assert.equal(createCalls, 0);
    },
  );
});

test("useTaskSpace resolves an existing space by name or id without creating", async () => {
  let createCalls = 0;
  await withEgo(
    {
      async listTaskSpaces() {
        return {
          taskSpaces: [
            { id: 14, name: "trip", ownership: "agent", createdBy: "agent" },
            {
              id: 15,
              name: "paused",
              ownership: "agentDelegatedToUser",
              createdBy: "agent",
            },
          ],
        };
      },
      async createTaskSpace() {
        createCalls += 1;
        return { id: 99, name: "unexpected" };
      },
      async useTaskSpace() {},
    },
    async () => {
      const byName = await useTaskSpace("trip");
      assert.equal(byName.spaceId, 14);
      assert.equal(byName.name, "trip");

      const byId = await useTaskSpace(14);
      assert.equal(byId.spaceId, 14);

      const delegated = await useTaskSpace("paused");
      assert.equal(delegated.spaceId, 15);
      assert.equal(delegated.ownership, "agentDelegatedToUser");

      assert.equal(createCalls, 0);
    },
  );
});

test("useTaskSpace fails with EGO_TASK_SPACE_NOT_FOUND instead of creating when missing", async () => {
  let createCalls = 0;
  await withEgo(
    {
      async listTaskSpaces() {
        return {
          taskSpaces: [{ id: 14, name: "trip", ownership: "agent" }],
        };
      },
      async createTaskSpace() {
        createCalls += 1;
        return { id: 99, name: "unexpected" };
      },
    },
    async () => {
      await assert.rejects(
        () => useTaskSpace("trpi"),
        (error) => {
          assert.equal(error.error_code, "EGO_TASK_SPACE_NOT_FOUND");
          assert.match(error.message, /"trpi" was not found/);
          assert.match(error.message, /Open Agent task spaces: "trip"/);
          assert.match(error.message, /createTaskSpace\(name\)/);
          assert.match(
            error.message,
            /do not recreate it on your own — stop and ask the user/,
          );
          return true;
        },
      );
      await assert.rejects(
        () => useTaskSpace("trip", { profileId: "Profile 2" }),
        /useTaskSpace takes only nameOrId/,
      );
      assert.equal(createCalls, 0);
    },
  );
});

test("useTaskSpace rejects user-owned and finished spaces without claiming them", async () => {
  await withEgo(
    {
      async listTaskSpaces() {
        return {
          taskSpaces: [
            {
              id: 21,
              name: "personal",
              ownership: "user",
              createdBy: "user",
            },
            {
              id: 22,
              name: "old-task",
              ownership: "user",
              createdBy: "agent",
            },
          ],
        };
      },
    },
    async () => {
      await assert.rejects(
        () => useTaskSpace("personal"),
        (error) => {
          assert.equal(error.error_code, "EGO_TASK_SPACE_INACTIVE");
          assert.match(error.message, /claimTaskSpace/);
          return true;
        },
      );
      await assert.rejects(
        () => useTaskSpace("old-task"),
        (error) => {
          assert.equal(error.error_code, "EGO_TASK_SPACE_INACTIVE");
          assert.match(error.message, /claimTaskSpace/);
          return true;
        },
      );
    },
  );
});
