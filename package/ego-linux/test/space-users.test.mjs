import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.XDG_STATE_HOME = join(
  await mkdtemp(join(tmpdir(), "ego-space-users-")),
  "state",
);
process.env.EGO_LINUX_SPACE_IDLE_MIN = "0";
delete process.env.EGO_LINUX_PANEL;
delete process.env.EGO_LINUX_TASK_SPACE_STORAGE;

const { TASK_SPACE_FILE } = await import("../src/paths.mjs");
const { createTaskSpacesApi } = await import("../src/task-spaces.mjs");

const cdp = { call: async () => ({}) };
let nextTab = 1;
const tabs = { createTab: async () => ({ targetId: `tab-${nextTab++}` }) };
const socket = "/tmp/tmux-1000/default";
/** A run of the agent that has this session, in this panel. */
function runOf(session, pane) {
  process.env.EGO_BROWSER_SESSION_ID = session;
  process.env.TMUX = `${socket},1,0`;
  process.env.TMUX_PANE = pane;
  return createTaskSpacesApi(cdp);
}
const stateOf = async () => JSON.parse(await readFile(TASK_SPACE_FILE, "utf8"));
const usersOf = (space) =>
  space.users.map(({ session, pane }) => [session, pane.id, pane.socket]);

test("a space remembers everyone who used it, the last one last", async () => {
  await runOf("anna", "%1").createTaskSpace("shared");
  const [{ id, users, createdAt }] = (await stateOf()).spaces;
  assert.deepEqual(usersOf({ users }), [["anna", "%1", socket]]);
  assert.ok(users[0].at >= createdAt);

  await runOf("bela", "%2").useTaskSpace(id);
  await runOf("anna", "%1").useTaskSpace(id);
  await runOf("anna", "%3").takeOverTaskSpace(id);
  await runOf("cili", "%4").claimTaskSpace(id);
  const [space] = (await stateOf()).spaces;
  assert.deepEqual(usersOf(space), [
    ["bela", "%2", socket],
    ["anna", "%1", socket],
    ["anna", "%3", socket],
    ["cili", "%4", socket],
  ]);
  // Its opener stays its opener.
  assert.deepEqual([space.session, space.pane.id], ["anna", "%1"]);
  const { taskSpaces } = await runOf("bela", "%2").listTaskSpaces();
  assert.deepEqual(taskSpaces[0].users, space.users, "looking is not using");
});

test("a run that selected nothing is a user of the space it opens a tab in", async () => {
  await runOf("emma", "%6").createTabInSelectedSpace(
    tabs,
    "https://a.example/",
  );
  const [space] = (await stateOf()).spaces;
  assert.deepEqual(usersOf(space).at(-1), ["emma", "%6", socket]);
});

test("the chief who pauses a space is no user of it", async () => {
  const [{ id, users }] = (await stateOf()).spaces;
  await runOf("chief", "%7").pauseForTeam(id);
  await runOf("chief", "%7").resumeForTeam(id);
  assert.deepEqual((await stateOf()).spaces[0].users, users);
});

test("the overview is no user, and a space from before the list gets none", async () => {
  const [{ id, users }] = (await stateOf()).spaces;
  const panel = runOf("dora", "%5");
  process.env.EGO_LINUX_PANEL = "1";
  try {
    await panel.useTaskSpace(id);
    await panel.createTaskSpace("opened by hand");
  } finally {
    delete process.env.EGO_LINUX_PANEL;
  }
  const state = await stateOf();
  assert.deepEqual(state.spaces[0].users, users);
  assert.equal(state.spaces[1].users, undefined, "a person opened it");

  delete state.spaces[0].users;
  await writeFile(TASK_SPACE_FILE, JSON.stringify(state));
  await runOf("bela", "%2").useTaskSpace(id);
  assert.equal((await stateOf()).spaces[0].users, undefined);
});
