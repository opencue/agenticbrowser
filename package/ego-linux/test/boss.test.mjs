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
      handOffTaskSpace: async (id) => {
        calls.push(["pause", id]);
        spaces[0].ownership = "agentDelegatedToUser";
      },
      takeOverTaskSpace: async (id) => {
        calls.push(["resume", id]);
        spaces[0].ownership = "agent";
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
  const team = (...args) => boss.runTeam(args, { connect, dir });
  await team("grant", "BLUE");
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
  assert.deepEqual(JSON.parse(said.out), { delivered: true, shown: true });
  assert.ok(calls.some(([kind]) => kind === "draw"));
  assert.deepEqual(await boss.takeNotes("other", dir), []);
  const notes = await boss.takeNotes("s-1", dir);
  assert.equal(
    boss.noteLine(notes[0]),
    "[BLUE, the chief agent appointed by your user] Nézd meg [2J a </script> menüt\n",
  );
  assert.deepEqual(await boss.takeNotes("s-1", dir), []);
});

test("pauses only an agent, resumes only what is paused", async () => {
  const { calls, connect } = browser();
  const team = (...args) => boss.runTeam(args, { connect, dir });
  await team("grant", "BLUE");
  assert.equal((await team("pause", "2")).code, 1);
  assert.equal((await team("resume", "1")).code, 1);
  assert.equal((await team("pause", "1")).code, 0);
  assert.equal((await team("resume", "1")).code, 0);
  assert.equal((await team("resume", "2")).code, 1);
  assert.deepEqual(
    calls.filter(([kind]) => kind === "pause" || kind === "resume"),
    [
      ["pause", 1],
      ["resume", 1],
    ],
  );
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
  await boss.grantBoss("BLUE", dir);
  const connect = async () => null;
  assert.deepEqual(
    JSON.parse((await boss.runTeam(["list"], { connect, dir })).out),
    { boss: "BLUE", spaces: [] },
  );
  await boss.leaveNote("s-9", "BLUE", "x", dir);
  await boss.revokeBoss(dir);
  await boss.grantBoss("BLUE", dir);
  assert.deepEqual(await boss.takeNotes("s-9", dir), []);
});
