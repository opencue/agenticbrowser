import { test } from "node:test";
import assert from "node:assert/strict";
import { activeRunTickets, runQueuePrefix } from "../src/platform.mjs";
import { waitForRun } from "../src/run-queue.mjs";

function queue() {
  let next = 0;
  let time = 0;
  const alive = new Set();
  const notes = [];
  const options = {
    headless: true,
    prefix: "fake",
    now: () => time,
    join: async () => {
      const ticket = ++next;
      alive.add(ticket);
      return { ticket, release: () => alive.delete(ticket) };
    },
    list: async () => [...alive].reverse(),
    note: (line) => notes.push(line),
    pause: async (ms) => {
      time += ms;
    },
  };
  return {
    alive,
    notes,
    options,
    enter: (env = {}, overrides = {}) =>
      waitForRun({ ...options, env, ...overrides }),
  };
}

test("three jobs run, a dead holder frees the next place in FIFO order", async () => {
  const q = queue();
  await Promise.all([q.enter(), q.enter(), q.enter()]);
  let resume;
  const fourth = q.enter(
    {},
    {
      pause: () =>
        new Promise((resolve) => {
          resume = resolve;
        }),
    },
  );
  const order = [];
  let polls = 0;
  await q.enter(
    {},
    {
      pause: async () => {
        if (++polls === 1) {
          q.alive.delete(2);
        } else {
          resume();
          const release = await fourth;
          order.push(4);
          release();
        }
      },
    },
  );
  order.push(5);
  assert.deepEqual(order, [4, 5]);
  assert.equal(polls, 2);
  assert.deepEqual(
    q.notes,
    Array(2).fill("waiting for a free browser place: 3 at work"),
  );
});

test("visible, unlimited and nested runs do not take a place", async () => {
  const q = queue();
  const env = { EGO_LINUX_MAX_RUNS: "1" };
  await q.enter(env);
  await q.enter({ ...env });
  await q.enter({ EGO_LINUX_MAX_RUNS: "0" });
  await q.enter({}, { headless: false });
  assert.equal(q.alive.size, 1);
  assert.deepEqual(q.notes, []);
});

test("waiting ends at five minutes with one warning and a fallback note", async () => {
  const q = queue();
  await q.enter();
  await q.enter({ EGO_LINUX_MAX_RUNS: "1" });
  assert.equal(q.options.now(), 300_000);
  assert.equal(q.notes.length, 2);
  assert.match(q.notes[0], /1 at work/);
  assert.match(q.notes[1], /300 seconds/);
  await q.enter({ EGO_LINUX_MAX_RUNS: "1", EGO_LINUX_RUN_WAIT_MS: "30000" });
  assert.equal(q.options.now(), 330_000);
});

test("places that cannot be counted hold nobody up and are given back", async () => {
  const q = queue();
  await q.enter(
    {},
    {
      list: async () => {
        throw new Error("EACCES");
      },
    },
  );
  assert.equal(q.options.now(), 0);
  assert.equal(q.alive.size, 0);
  assert.match(q.notes[0], /EACCES/);
});

test("a stuck register is announced and not asked a hundred times a second", async () => {
  const q = queue();
  let polls = 0;
  await q.enter(
    {},
    {
      join: async () => null,
      pause: async (ms) => {
        polls++;
        await q.options.pause(ms);
      },
    },
  );
  assert.ok(polls < 1000, String(polls));
  assert.match(q.notes[0], /waiting/);
});

test("only a run whose holder still lives counts as nested", async () => {
  const q = queue();
  await q.enter({ EGO_LINUX_INSIDE_RUN: String(process.pid) });
  assert.equal(q.alive.size, 0);
  await q.enter({ EGO_LINUX_INSIDE_RUN: "999999999" });
  assert.equal(q.alive.size, 1);
});

test(
  "Linux queue entries exist only while bound",
  { skip: !runQueuePrefix },
  async () => {
    const prefix = `${runQueuePrefix}test-${process.pid}-`;
    const release = await waitForRun({
      headless: true,
      prefix,
      env: {},
      pause: async () => assert.fail("an empty queue should admit immediately"),
    });
    try {
      assert.equal((await activeRunTickets(prefix)).length, 1);
    } finally {
      release();
    }
    assert.deepEqual(await activeRunTickets(prefix), []);
  },
);
