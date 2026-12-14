import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { APP_DIR } from "../src/platform.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const BIN = join(HERE, "..", "bin", "ego-browser.mjs");

function runCli(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("--cleanup-session is a safe no-op without an agent session", async () => {
  const sandbox = await mkdtemp(join(tmpdir(), "ego-cleanup-cli-"));
  const stateRoot = join(sandbox, "state");
  const browserState = join(stateRoot, APP_DIR, "browser.json");
  const env = { ...process.env };
  for (const name of [
    "EGO_BROWSER_SESSION_ID",
    "CLAUDE_CODE_SESSION_ID",
    "CODEX_SESSION_ID",
    "CODEX_THREAD_ID",
    "OMX_SESSION_ID",
  ]) {
    delete env[name];
  }
  Object.assign(env, {
    EGO_LINUX_CDP_URL: "ws://127.0.0.1:1/cleanup-must-not-connect",
    EGO_LINUX_PROFILE: join(sandbox, "profile"),
    XDG_DATA_HOME: join(sandbox, "data"),
    XDG_STATE_HOME: stateRoot,
  });

  try {
    const result = await runCli(["--cleanup-session"], env);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      session: null,
      spacesClosed: 0,
      spacesSkipped: 0,
      serversMatched: 0,
      serversSignaled: 0,
      serversStopped: 0,
      serverPids: [],
      serversRemaining: [],
      skipped: "no-session",
    });
    await assert.rejects(access(browserState), { code: "ENOENT" });
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

async function withDevServer(t, run) {
  if (process.platform === "win32") {
    t.skip("procfs ownership proof is POSIX-only");
    return;
  }
  const sandbox = await mkdtemp(join(tmpdir(), "ego-cleanup-server-cli-"));
  const standIn = join(sandbox, "standin.mjs");
  const marker = sandbox;
  await writeFile(standIn, "setTimeout(() => {}, 60_000);\n");
  const env = {
    ...process.env,
    CODEX_THREAD_ID: marker,
    EGO_BROWSER_STATE_DIR: join(sandbox, "ego-browser-state"),
    EGO_LINUX_CDP_URL: "",
    EGO_LINUX_NOTIFY: "0",
    XDG_DATA_HOME: join(sandbox, "data"),
    XDG_STATE_HOME: join(sandbox, "state"),
    EGO_LINUX_PROFILE: join(sandbox, "profile"),
  };
  // Exercise Codex discovery even when the test itself runs inside an agent.
  delete env.EGO_BROWSER_SESSION_ID;
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.CODEX_SESSION_ID;
  const server = spawn(
    process.execPath,
    [standIn, join(sandbox, "node_modules/next/dist/bin/next"), "dev"],
    { env, stdio: "ignore" },
  );
  try {
    await new Promise((resolve, reject) => {
      server.once("spawn", resolve);
      server.once("error", reject);
    });
    await run(env, server);
  } finally {
    if (server.pid && server.exitCode === null && server.signalCode === null) {
      server.kill("SIGKILL");
    }
    await rm(sandbox, { recursive: true, force: true });
  }
}

test("--cleanup-session stops an exact-session Next development server", (t) =>
  withDevServer(t, async (env, server) => {
    const result = await runCli(["--cleanup-session"], env);
    assert.equal(result.code, 0, result.stderr);
    const receipt = JSON.parse(result.stdout);
    assert.equal(receipt.session, env.CODEX_THREAD_ID);
    assert.equal(receipt.serversMatched, 1);
    assert.equal(receipt.serversSignaled, 1);
    assert.equal(receipt.serversStopped, 1);
    assert.deepEqual(receipt.serverPids, [server.pid]);
    assert.deepEqual(receipt.serversRemaining, []);
    await new Promise((resolve) => {
      if (server.exitCode !== null || server.signalCode !== null) resolve();
      else server.once("exit", resolve);
    });
  }));

test("--cleanup-session --tabs-only closes only this session's spaces and preserves its dev server", (t) =>
  withDevServer(t, async (env, server) => {
    try {
      await checkTabsOnly(env, server);
    } finally {
      const stopped = await runCli(["--stop"], env);
      assert.equal(stopped.code, 0, stopped.stderr);
    }
  }));

async function checkTabsOnly(env, server) {
  const otherEnv = { ...env, CODEX_THREAD_ID: `${env.CODEX_THREAD_ID}-other` };
  for (const owner of [env, otherEnv]) {
    const name = JSON.stringify(owner.CODEX_THREAD_ID);
    const opened = await runCli(
      [
        "nodejs",
        "--headless",
        "-e",
        `const task = await taskSpace(${name}); await task.page("p1").goto("data:text/html,cleanup");`,
      ],
      owner,
    );
    assert.equal(opened.code, 0, opened.stderr);
  }

  const tabsOnly = await runCli(["--cleanup-session", "--tabs-only"], env);
  assert.equal(tabsOnly.code, 0, tabsOnly.stderr);
  const tabsReceipt = JSON.parse(tabsOnly.stdout);
  assert.equal(tabsReceipt.spacesClosed, 1);
  assert.equal(tabsReceipt.serversMatched, 0);
  assert.equal(server.exitCode, null);
  assert.equal(server.signalCode, null);

  const stateFile = join(env.XDG_STATE_HOME, APP_DIR, "task-spaces.json");
  const state = JSON.parse(await readFile(stateFile, "utf8"));
  assert.deepEqual(
    state.spaces.map((space) => space.session),
    [otherEnv.CODEX_THREAD_ID],
  );
}
