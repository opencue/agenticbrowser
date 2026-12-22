import assert from "node:assert/strict";
import { test } from "node:test";

import { createPaneLabels, currentPane, showPane } from "../src/tmux-pane.mjs";

test("records the pane only for an agent inside tmux", () => {
  const env = { TMUX: "/tmp/tmux-1000/default,42,1", TMUX_PANE: "%6" };
  assert.deepEqual(currentPane(env), {
    id: "%6",
    socket: "/tmp/tmux-1000/default",
  });
  assert.equal(currentPane({}), null);
  assert.equal(currentPane({ ...env, TMUX_PANE: "6; rm" }), null);
  assert.equal(currentPane({ ...env, EGO_LINUX_PANEL: "1" }), null);
});

test("labels a pane with its live position and title, one lookup per socket", async () => {
  let calls = 0;
  let clock = 0;
  let text = "%6 1:1.2 Google Ads tracking\n%7 0:1.2 \n";
  const label = createPaneLabels({
    list: async () => (calls++, text),
    now: () => clock,
  });
  const pane = { id: "%6", socket: "/s" };
  const both = await Promise.all([
    label(pane),
    label({ id: "%7", socket: "/s" }),
  ]);
  assert.deepEqual(both, ["1:1.2 Google Ads tracking", "0:1.2"]);
  assert.equal(calls, 1);

  text = "";
  clock = 5_000;
  assert.equal(await label(pane), null);
  assert.equal(await label(null), null);
  assert.equal(calls, 2);
});

const PANE = { id: "%6", socket: "/s" };

function fakeTmux({ panes = "%5 $1 @1\n%6 $1 @2\n", clients = "" } = {}) {
  const calls = [];
  const tmux = async (socket, args) => {
    calls.push(args);
    if (args[0] === "list-panes") return panes;
    if (args[0] === "list-clients") return clients;
    return "";
  };
  const selected = () => calls.filter(([name]) => name.startsWith("select-"));
  return { tmux, selected };
}

test("goes to a pane and raises the terminal used last on its session", async () => {
  const { tmux, selected } = fakeTmux({
    clients: "10 100 $1\n30 300 $2\n20 200 $1\n",
  });
  const raised = [];
  const result = await showPane(PANE, {
    tmux,
    windowOf: async (pid) => `window-of-${pid}`,
    activate: async (id) => (raised.push(id), true),
  });
  assert.deepEqual(result, { done: true });
  assert.deepEqual(selected(), [
    ["select-window", "-t", "$1:@2"],
    ["select-pane", "-t", "%6"],
  ]);
  assert.deepEqual(raised, ["window-of-200"]);
});

test("says why a pane could not be shown", async () => {
  const never = async () => assert.fail("must not raise a window");
  const closed = fakeTmux({ panes: "%5 $1 @1\n" });
  const gone = await showPane(PANE, { tmux: closed.tmux, activate: never });
  assert.equal(gone.done, false);
  assert.match(gone.message, /closed/);
  assert.deepEqual(closed.selected(), []);
  assert.equal((await showPane(null)).done, false);
  const silent = await showPane(PANE, { tmux: async () => null });
  assert.match(silent.message, /did not answer/);

  const detached = await showPane(PANE, {
    tmux: fakeTmux().tmux,
    activate: never,
  });
  assert.match(detached.message, /attach/);

  const hidden = await showPane(PANE, {
    tmux: fakeTmux({ clients: "10 100 $1\n" }).tmux,
    windowOf: async () => "7",
    activate: async () => false,
  });
  assert.match(hidden.message, /could not be raised/);
});
