import assert from "node:assert/strict";
import { test } from "node:test";

import { createPaneLabels, currentPane } from "../src/tmux-pane.mjs";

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
