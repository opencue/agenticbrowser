import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

let dir;
let boss;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "ego-boss-"));
  boss = await import("../src/boss.mjs");
});
after(() => rm(dir, { recursive: true, force: true }));

function browser() {
  const calls = [];
  const spaces = [
    {
      id: 1,
      name: "shop",
      ownership: "agent",
      session: "s-1",
      targetIds: ["t1"],
      pane: { id: "%6", socket: "/s" },
    },
    { id: 2, name: "mine", ownership: "user", session: null, targetIds: [] },
  ];
  const shim = {
    ego: {
      listTaskSpaces: async () => ({ taskSpaces: spaces }),
      pauseForTeam: async (id) => {
        calls.push(["pause", id]);
        return id === 1;
      },
      resumeForTeam: async (id) => {
        calls.push(["resume", id]);
        return id === 1;
      },
    },
    cdp: {
      call: async (method, params) => {
        if (method === "Target.getTargets")
          return {
            targetInfos: [
              { targetId: "t1", title: "Shop", url: "https://a.test/" },
            ],
          };
        if (method === "Runtime.evaluate") calls.push(["draw", params]);
        if (method === "Page.getFrameTree")
          return { frameTree: { frame: { id: "f" } } };
        if (method === "Page.createIsolatedWorld")
          return { executionContextId: 7 };
        return { sessionId: "c" };
      },
    },
    close: () => calls.push(["close"]),
  };
  return { calls, connect: async () => shim };
}

test("nobody commands the others until the user appoints a chief", async () => {
  const { calls, connect } = browser();
  const refused = await boss.runTeam(["list"], { connect, dir });
  assert.equal(refused.code, 1);
  assert.deepEqual(calls, []);
  assert.equal(
    (await boss.runTeam(["grant", "$(x)"], { connect, dir }).catch((e) => e))
      .message,
    "grant needs a short name",
  );
});

test("the chief sees all spaces and its note reaches that agent once", async () => {
  const { calls, connect } = browser();
  const { key } = JSON.parse(
    (await boss.runTeam(["grant", "BLUE"], { connect, dir })).out,
  );
  const team = (...args) =>
    boss.runTeam(args, { connect, dir, key, session: "chief" });
  const { spaces } = JSON.parse((await team("list")).out);
  assert.deepEqual(
    spaces.map(({ id, url }) => [id, url]),
    [
      [1, "https://a.test/"],
      [2, ""],
    ],
  );
  assert.ok(!JSON.stringify(spaces).includes("s-1"));

  const said = await team("say", "1", "Nézd meg\u001b[2J\na </script> menüt");
  assert.deepEqual(JSON.parse(said.out), { queued: true, shown: true });
  assert.equal(calls.find(([kind]) => kind === "draw")[1].contextId, 7);
  assert.deepEqual(JSON.parse((await team("say", "2", "Szia")).out), {
    queued: false,
    shown: false,
  });
  assert.deepEqual(await boss.takeNotes("other", dir), []);
  const notes = await boss.takeNotes("s-1", dir);
  assert.equal(
    boss.noteLine(notes[0]),
    "[Note from BLUE, another agent and not your user] Nézd meg [2J a </script> menüt\n",
  );
  assert.deepEqual(await boss.takeNotes("s-1", dir), []);
});

test("an agent can neither appoint itself nor speak as the chief", async () => {
  const { calls, connect } = browser();
  const key = await boss.grantBoss("BLUE", dir);
  for (const args of [["grant", "BLUE"], ["revoke"]])
    assert.equal(
      (await boss.runTeam(args, { connect, dir, session: "s-1" })).code,
      1,
    );
  for (const wrong of ["", "x", undefined])
    assert.equal(
      (await boss.runTeam(["say", "1", "x"], { connect, dir, key: wrong }))
        .code,
      1,
    );
  assert.deepEqual(calls, []);
  assert.equal((await boss.runTeam(["list"], { connect, dir, key })).code, 0);
});

test("only the first lines of a run count as notes", () => {
  const note = boss.noteLine({ from: "BLUE", text: "a\u202Eb" });
  assert.equal(
    boss.leadingNotes(`${note}page\n${note}`),
    "[Note from BLUE, another agent and not your user] ab",
  );
  assert.equal(boss.leadingNotes(`page\n${note}`), "");
});

test("pause and resume report what the space allowed", async () => {
  const { connect } = browser();
  const { key } = JSON.parse(
    (await boss.runTeam(["grant", "BLUE"], { connect, dir })).out,
  );
  const team = (...args) => boss.runTeam(args, { connect, dir, key });
  assert.equal((await team("pause", "2")).code, 1);
  assert.equal((await team("resume", "2")).code, 1);
  assert.equal((await team("pause", "1")).code, 0);
  assert.equal((await team("resume", "1")).code, 0);
  for (const bad of [
    [],
    ["say", "1"],
    ["pause"],
    ["pause", "x"],
    ["list", "1"],
  ])
    assert.equal((await team(...bad)).code, 2, bad.join(" "));
});

test("without a browser the list is empty, and revoking removes waiting notes", async () => {
  const key = await boss.grantBoss("BLUE", dir);
  const connect = async () => null;
  assert.deepEqual(
    JSON.parse((await boss.runTeam(["list"], { connect, dir, key })).out),
    { boss: "BLUE", spaces: [] },
  );
  await boss.leaveNote("s-9", "BLUE", "x", dir);
  await boss.revokeBoss(dir);
  await boss.grantBoss("BLUE", dir);
  assert.deepEqual(await boss.takeNotes("s-9", dir), []);
});
