import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SANDBOX = await mkdtemp(join(tmpdir(), "ego-dead-server-test-"));
process.env.XDG_STATE_HOME = join(SANDBOX, "state");
process.env.PORTLESS_STATE_DIR = join(SANDBOX, "portless");

// Imported after that assignment: paths.mjs resolves its directories at load.
const { STATE_DIR, TASK_SPACE_FILE } = await import("../src/paths.mjs");
const { createTaskSpacesApi } = await import("../src/task-spaces.mjs");
const { localServerIsDown, watchDeadServers } =
  await import("../src/dead-servers.mjs");

const MINUTE = 60000;

async function listen() {
  const server = createServer((socket) => socket.end());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server;
}

async function closedPort() {
  const server = await listen();
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function portless(routes, pid = process.pid) {
  await mkdir(process.env.PORTLESS_STATE_DIR, { recursive: true });
  const write = (name, text) =>
    writeFile(join(process.env.PORTLESS_STATE_DIR, name), text);
  await write("proxy.port", "80");
  await write("proxy.pid", String(pid));
  await write("routes.json", JSON.stringify(routes));
}

describe("local server probe", () => {
  it("tells a stopped server from a running one", async () => {
    const server = await listen();
    const up = server.address().port;
    const down = await closedPort();
    try {
      await portless([
        { hostname: "up.localhost", port: up },
        { hostname: "crashed.localhost", port: down },
        { hostname: "branch.crashed.localhost", port: up },
      ]);
      assert.equal(await localServerIsDown(`http://localhost:${up}/a`), false);
      assert.equal(await localServerIsDown(`http://localhost:${down}/a`), true);
      assert.equal(await localServerIsDown("http://up.localhost/a"), false);
      assert.equal(await localServerIsDown("http://api.up.localhost/"), false);
      assert.equal(await localServerIsDown("http://crashed.localhost/"), true);
      assert.equal(
        await localServerIsDown("http://branch.crashed.localhost/"),
        false,
        "a worktree's own route beats its stopped parent's",
      );
      assert.equal(await localServerIsDown("http://gone.localhost/"), true);
    } finally {
      server.close();
    }
  });

  it("never judges pages that are not on this machine", async () => {
    for (const url of [
      "https://example.com/",
      "about:blank",
      "",
      "file:///a",
    ]) {
      assert.equal(await localServerIsDown(url), false, url);
    }
  });
});

describe("dead server watch", () => {
  const page = (targetId, url) => ({ type: "page", targetId, url });

  it("waits out a restart and closes after a full window", async () => {
    let time = 0;
    let down = true;
    const closed = [];
    const check = watchDeadServers((due) => closed.push([...due.keys()]), {
      graceMs: 60,
      isDown: async () => down,
      now: () => time,
    });
    const targets = [page("a", "http://shop.localhost/")];

    await check(targets);
    time = 50;
    down = false;
    await check(targets);
    down = true;
    time = 70;
    await check(targets);
    time = 120;
    await check(targets);
    assert.deepEqual(closed, [], "the restart reset the clock");
    time = 130;
    await check(targets);
    assert.deepEqual(closed, [["a"]]);
  });

  it("does nothing when switched off", async () => {
    const check = watchDeadServers(() => assert.fail("closed a tab"), {
      graceMs: 0,
      isDown: () => assert.fail("probed a server"),
    });
    await check([page("a", "http://shop.localhost/")]);
  });
});

describe("closing tabs of stopped servers", () => {
  const DEAD = "http://shop.localhost/";

  function fakeCdp(tabs) {
    return {
      async call(method, params) {
        if (method === "Target.getTargets") {
          return {
            targetInfos: [...tabs].map(([targetId, url]) => ({
              type: "page",
              targetId,
              url,
            })),
          };
        }
        if (method === "Target.getTargetInfo") {
          if (!tabs.has(params.targetId)) {
            throw new Error("No target with given id found");
          }
          return { targetInfo: { url: tabs.get(params.targetId) } };
        }
        if (method === "Target.closeTarget") tabs.delete(params.targetId);
        return {};
      },
    };
  }

  function space(id, targetIds, extra = {}) {
    const at = Date.now() - 5 * MINUTE;
    return {
      id,
      taskId: id,
      name: `space ${id}`,
      createdAt: at,
      lastContentAt: at,
      touchedAt: at,
      ownership: "agent",
      createdBy: "agent",
      targetIds,
      ...extra,
    };
  }

  it("closes only quiet agent tabs still on the dead page", async () => {
    const tabs = new Map([
      ["dead", DEAD],
      ["mixed-dead", DEAD],
      ["mixed-live", "https://example.com/"],
      ["users", DEAD],
      ["busy", DEAD],
      ["moved", "https://example.com/"],
    ]);
    const spaces = [
      space(1, ["dead"]),
      space(2, ["mixed-dead", "mixed-live"]),
      space(3, ["users"], { ownership: "user" }),
      space(4, ["busy"], { touchedAt: Date.now() }),
      space(5, ["moved"]),
    ];
    await mkdir(STATE_DIR, { recursive: true });
    await writeFile(
      TASK_SPACE_FILE,
      // Selected: the space used last is the one most often left behind.
      JSON.stringify({ spaces, selectedId: 1, nextId: 9 }),
    );

    const api = createTaskSpacesApi(fakeCdp(tabs));
    const dead = new Map(
      ["dead", "mixed-dead", "users", "busy", "moved"].map((id) => [id, DEAD]),
    );
    assert.deepEqual(await api.closeDeadServerTabs(dead, MINUTE), {
      closed: 2,
    });

    assert.deepEqual(
      [...tabs.keys()],
      ["mixed-live", "users", "busy", "moved"],
    );
    const state = JSON.parse(await readFile(TASK_SPACE_FILE, "utf8"));
    assert.deepEqual(
      state.spaces.map(({ id }) => id),
      [2, 3, 4, 5],
    );
    assert.equal(state.selectedId, null);
    assert.equal(state.closedSpaces[0].reason, "server-stopped");
    assert.deepEqual(state.closedSpaces[0].urls, [DEAD]);
  });
});
