import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SANDBOX = await mkdtemp(join(tmpdir(), "ego-session-space-cleanup-"));
process.env.XDG_STATE_HOME = join(SANDBOX, "state");
process.env.XDG_DATA_HOME = join(SANDBOX, "data");
process.env.EGO_LINUX_SPACE_ABANDONED_SEC = "0";
process.env.EGO_LINUX_SPACE_IDLE_MIN = "0";

const { STATE_DIR, TASK_SPACE_FILE } = await import("../src/paths.mjs");
const { createTaskSpacesApi } = await import("../src/task-spaces.mjs");

function fakeCdp(calls) {
  const closed = new Set();
  return {
    async call(method, params) {
      calls.push([method, params]);
      if (method === "Target.closeTarget") closed.add(params.targetId);
      if (method === "Target.getTargetInfo" && closed.has(params.targetId)) {
        throw new Error("No target with given id found");
      }
      return {};
    },
  };
}

async function seed() {
  await mkdir(STATE_DIR, { recursive: true });
  await writeFile(
    TASK_SPACE_FILE,
    JSON.stringify({
      spaces: [
        {
          id: 1,
          taskId: 1,
          name: "owned by this session",
          ownership: "agent",
          createdBy: "agent",
          session: "session-a",
          targetIds: ["target-a"],
          browserContextId: "context-a",
        },
        {
          id: 2,
          taskId: 2,
          name: "handed to the user",
          ownership: "agentDelegatedToUser",
          createdBy: "agent",
          session: "session-a",
          targetIds: ["target-user"],
        },
        {
          id: 3,
          taskId: 3,
          name: "owned by another session",
          ownership: "agent",
          createdBy: "agent",
          session: "session-b",
          targetIds: ["target-b"],
        },
        {
          id: 4,
          taskId: 4,
          name: "created by the user",
          ownership: "agent",
          createdBy: "user",
          session: "session-a",
          targetIds: ["target-created-by-user"],
        },
        {
          id: 5,
          taskId: 5,
          name: "completed and kept for the user",
          ownership: "user",
          createdBy: "agent",
          session: "session-a",
          targetIds: ["target-kept"],
        },
      ],
      selectedId: 1,
      nextId: 6,
      closedSpaces: [],
    }),
  );
}

describe("session cleanup: task-space ownership", () => {
  it("retains a live failed-close target for another cleanup attempt", async () => {
    await seed();
    let attempts = 0;
    const api = createTaskSpacesApi({
      async call(method) {
        if (method === "Target.closeTarget") return { success: ++attempts > 1 };
        if (method === "Target.getTargetInfo" && attempts > 1) {
          throw new Error("No target with given id found");
        }
        if (method === "Target.getTargets") {
          return {
            targetInfos: [
              { targetId: "survivor", type: "page", url: "about:blank" },
            ],
          };
        }
        return {};
      },
    });
    const cleanup = api.prepareFailedTaskSpaceCleanup();
    const created = await api.createTaskSpace("retry close");
    const state = JSON.parse(await readFile(TASK_SPACE_FILE, "utf8"));
    state.spaces.find(({ id }) => id === created.id).targetIds = ["survivor"];
    await writeFile(TASK_SPACE_FILE, JSON.stringify(state));
    assert.equal(await cleanup(created.id), "partial");
    const preserved = JSON.parse(await readFile(TASK_SPACE_FILE, "utf8"));
    assert.deepEqual(
      preserved.spaces.find(({ id }) => id === created.id)?.targetIds,
      ["survivor"],
    );
    assert.equal(await cleanup(created.id), true);
    assert.equal(attempts, 2);
  });

  it("waits for a tab that a slow machine closes late", async () => {
    await seed();
    let closedAt = Infinity;
    const api = createTaskSpacesApi({
      async call(method) {
        if (method === "Target.closeTarget") closedAt = Date.now() + 1200;
        if (method === "Target.getTargetInfo" && Date.now() >= closedAt) {
          throw new Error("No target with given id found");
        }
        if (method === "Target.getTargets") {
          return {
            targetInfos: [
              { targetId: "late", type: "page", url: "about:blank" },
            ],
          };
        }
        return {};
      },
    });
    const cleanup = api.prepareFailedTaskSpaceCleanup();
    const created = await api.createTaskSpace("slow close");
    const state = JSON.parse(await readFile(TASK_SPACE_FILE, "utf8"));
    state.spaces.find(({ id }) => id === created.id).targetIds = ["late"];
    await writeFile(TASK_SPACE_FILE, JSON.stringify(state));
    assert.equal(await cleanup(created.id), true);
  });

  it("only closes a failed space allocated after this run began in this browser invocation", async () => {
    await seed();
    const calls = [];
    const api = createTaskSpacesApi(fakeCdp(calls));
    const retained = await api.createTaskSpace("retained by an earlier run");
    const cleanupFailedTaskSpace = api.prepareFailedTaskSpaceCleanup();
    const failed = await api.createTaskSpace("failed run");
    const handedOff = await api.createTaskSpace("now belongs to the user");
    const shared = await api.createTaskSpace("adopted in another process");
    const otherApi = createTaskSpacesApi(fakeCdp(calls));
    await otherApi.useTaskSpace(shared.id);
    const state = JSON.parse(await readFile(TASK_SPACE_FILE, "utf8"));
    state.spaces.find(({ id }) => id === failed.id).targetIds = ["failed-tab"];
    state.spaces.find(({ id }) => id === handedOff.id).ownership =
      "agentDelegatedToUser";
    await writeFile(TASK_SPACE_FILE, JSON.stringify(state));

    assert.equal(
      await cleanupFailedTaskSpace(1),
      false,
      "pre-existing agent tab",
    );
    assert.equal(await cleanupFailedTaskSpace(4), false, "user-created space");
    assert.equal(await cleanupFailedTaskSpace(retained.id), false);
    assert.equal(await cleanupFailedTaskSpace(shared.id), false);
    assert.equal(await cleanupFailedTaskSpace(handedOff.id), false);
    assert.equal(await cleanupFailedTaskSpace(failed.id), true);
    assert.equal(await cleanupFailedTaskSpace(failed.id), false, "idempotent");
    assert.deepEqual(
      calls.filter(([method]) => method === "Target.closeTarget"),
      [["Target.closeTarget", { targetId: "failed-tab" }]],
    );
  });

  it("closes only agent-owned spaces created by the exact session", async () => {
    await seed();
    const calls = [];
    const api = createTaskSpacesApi(fakeCdp(calls));

    assert.deepEqual(await api.cleanupAgentSessionSpaces("session-a"), {
      closed: 1,
      skipped: 3,
    });

    const state = JSON.parse(await readFile(TASK_SPACE_FILE, "utf8"));
    assert.deepEqual(
      state.spaces.map((space) => space.id),
      [2, 3, 4, 5],
    );
    assert.equal(state.selectedId, null);
    assert.deepEqual(state.closedSpaces, [], "completion is not an idle sweep");
    assert.deepEqual(calls, [
      ["Target.closeTarget", { targetId: "target-a" }],
      ["Target.disposeBrowserContext", { browserContextId: "context-a" }],
    ]);
  });

  it("is idempotent and refuses an empty session id", async () => {
    await seed();
    const calls = [];
    const api = createTaskSpacesApi(fakeCdp(calls));

    assert.deepEqual(await api.cleanupAgentSessionSpaces(null), {
      closed: 0,
      skipped: 0,
      reason: "no-session",
    });
    assert.deepEqual(calls, []);

    await api.cleanupAgentSessionSpaces("session-a");
    assert.deepEqual(await api.cleanupAgentSessionSpaces("session-a"), {
      closed: 0,
      skipped: 3,
    });
  });
});
