import { createServer } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import {
  activeRunTickets,
  processIsAlive,
  runQueuePrefix,
} from "./platform.mjs";

async function bind(name) {
  const server = createServer((socket) => socket.destroy());
  return new Promise((resolve, reject) => {
    server.once("error", (error) =>
      error.code === "EADDRINUSE" ? resolve(null) : reject(error),
    );
    server.listen("\0" + name, () => {
      server.unref();
      resolve(() => server.close());
    });
  });
}

// Serialize ticket assignment only. A paused process cannot publish an
// earlier ticket after a later arrival has already started working.
async function enqueue(prefix) {
  const unlock = await bind(prefix + "register");
  if (!unlock) return null;
  try {
    const ticket = process.hrtime.bigint();
    const release = await bind(prefix + ticket);
    return release && { ticket, release };
  } finally {
    unlock();
  }
}

function insideRun(env) {
  const pid = Number(env.EGO_LINUX_INSIDE_RUN);
  return pid > 0 && processIsAlive(pid);
}

export async function waitForRun({
  headless,
  env = process.env,
  prefix = runQueuePrefix,
  join = enqueue,
  list = activeRunTickets,
  now = () => performance.now(),
  pause = sleep,
  note = (line) => process.stderr.write(line + "\n"),
} = {}) {
  const value = Number(env.EGO_LINUX_MAX_RUNS?.trim() || 3);
  const limit = Number.isSafeInteger(value) && value >= 0 ? value : 3;
  if (!headless || !prefix || !limit || insideRun(env)) return;

  // A caller with a time limit of its own (the MCP server) bounds the wait.
  const bound = Number(env.EGO_LINUX_RUN_WAIT_MS) || 300_000;
  const begun = now();
  const deadline = begun + Math.min(bound, 300_000);
  let entry;
  let announced = false;
  while (now() < deadline) {
    try {
      entry ??= await join(prefix);
      if (entry) {
        const tickets = await list(prefix);
        if (!tickets.includes(entry.ticket))
          throw new Error("missing run ticket");
        if (tickets.filter((t) => t < entry.ticket).length < limit) break;
      }
      if (!announced && (entry || now() - begun >= 1000)) {
        note(`waiting for a free browser place: ${limit} at work`);
        announced = true;
      }
    } catch (error) {
      // Waiting does not repair this, and a run is worth more than the limit.
      note(
        `browser places cannot be counted, running without one: ${error.message}`,
      );
      entry?.release();
      entry = undefined;
      break;
    }
    await pause(entry || announced ? 500 : 10);
  }
  if (now() >= deadline) {
    note(
      `waited ${Math.round((deadline - begun) / 1000)} seconds for a browser place, running anyway`,
    );
  }
  // Inherited by scripts launched from this script. The CLI exits after one
  // run, releasing its socket even when the script throws or calls exit().
  // What outlives this run (an agent started by it) queues like any other.
  env.EGO_LINUX_INSIDE_RUN = String(process.pid);
  return entry?.release;
}
