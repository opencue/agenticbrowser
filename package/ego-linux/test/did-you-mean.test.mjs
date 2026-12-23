// Wrong calls must be answered without starting a browser. The child gets a
// private state root and an unreachable CDP endpoint, so a regression fails
// here instead of touching a real browser.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  closest,
  ignoredFlagHint,
  redact,
  wrongCallHint,
} from "../src/did-you-mean.mjs";

const BIN = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "bin",
  "ego-browser.mjs",
);
const USAGE = `ego-browser

  ego-browser nodejs <<'JS'
  const task = await taskSpace('demo')
  JS

  skill                     print the guide
  --doctor [--json]         inspect
  --cleanup-session [--tabs-only]
  --stop                    stop
`;
const posix = { usage: USAGE, windows: false };

let sandbox;
before(async () => {
  sandbox = await mkdtemp(join(tmpdir(), "ego-did-you-mean-"));
});
after(() => rm(sandbox, { recursive: true, force: true }));

function run(args, input = "") {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      env: {
        ...process.env,
        EGO_LINUX_CDP_URL: "ws://127.0.0.1:1/must-not-connect",
        EGO_LINUX_CHROME: process.execPath,
        EGO_LINUX_PROFILE: join(sandbox, "profile"),
        XDG_DATA_HOME: join(sandbox, "data"),
        XDG_STATE_HOME: join(sandbox, "state"),
        EGO_BROWSER_STATE_DIR: join(sandbox, "ego-browser-state"),
      },
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 10000);
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(input);
  });
}

test("a mistyped subcommand or flag gets the corrected call", async () => {
  for (const [args, fix] of [
    [["--hlep"], "ego-browser --help"],
    [["statsu"], "ego-browser --status"],
  ]) {
    const result = await run(args);
    assert.equal(result.code, 2, result.stderr);
    assert.equal(result.stdout, "");
    assert.ok(result.stderr.includes(`Use \`${fix}\` instead.`), result.stderr);
  }
});

test("a script file or URL argument shows the form that works", async () => {
  const url = await run(["https://example.com/a?token=abc123"]);
  assert.equal(url.code, 2);
  assert.match(url.stderr, /page\.goto\(/);
  assert.doesNotMatch(url.stderr, /abc123/);

  const file = await run(["nodejs", "task.mjs"]);
  assert.equal(file.code, 2);
  assert.match(file.stderr, /task\.mjs/);
});

test("empty input shows the script form and keeps exit 0", async () => {
  const result = await run(["nodejs"], "\n");
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /^WARNING! No script to run\./);
});

test("a destructive command needs an unmistakable typo", () => {
  const names = ["--stop", "--status"];
  assert.equal(closest("--stpo", names), "--stop");
  assert.equal(closest("--stap", ["--stop"]), null);
  assert.equal(closest("frobnicate", names), null);
});

test("credentials are not echoed", () => {
  for (const text of [
    "--api-key=hunter2",
    "https://me:hunter2@example.com",
    "fetch(u,{headers:{Authorization:'Bearer hunter2'}})",
    "const password = 'hunter2'",
  ]) {
    assert.doesNotMatch(redact(text), /hunter2/, text);
  }
});

test("a script and the value of a secret flag are never printed back", () => {
  assert.equal(
    wrongCallHint(["nodjs", "-e", "fill('#pw', 'hunter2')"], posix),
    "WARNING! Unknown command `nodjs`. Use `ego-browser nodejs -e '<your script>'` instead.\n",
  );
  for (const args of [
    ["-e", "a", "hunter2"],
    ["statsu", "--password", "hunter2"],
    ["nodjs", "-e", "fill(#pw,", "hunter2)"],
    ["statsu", "-e", "a", "hunter2"],
    ["statsu", "--password=correct hunter2"],
    ["fill('#pw', 'hunter2')"],
    ["nodjs", "fill('#pw', 'hunter2')"],
  ]) {
    assert.doesNotMatch(wrongCallHint(args, posix), /hunter2/);
  }
});

test("an option next to -e or --sdk-path is not taken for a script", () => {
  assert.match(
    wrongCallHint(["-e", "1", "--json"], posix),
    /Unknown option `--json`\. Only `--headless`/,
  );
  assert.match(
    wrongCallHint(["--sdk-pat", "./build.mjs"], posix),
    /Use `ego-browser --sdk-path \.\/build\.mjs`/,
  );
  assert.match(
    wrongCallHint(["--sdk-path=/x/b.js"], posix),
    /Use `ego-browser --sdk-path \/x\/b\.js`/,
  );
});

test("script paths are quoted for the shell", () => {
  assert.equal(
    wrongCallHint(["my task.mjs"], posix),
    "WARNING! A script file is not an argument. Use `ego-browser nodejs < 'my task.mjs'` instead.\n",
  );
  assert.match(
    wrongCallHint(["task.mjs"], { usage: USAGE, windows: true }),
    /-e "await import\('file:/,
  );
});

test("an ignored option is named, known ones are not", () => {
  assert.equal(ignoredFlagHint(["--doctor", "--json"], posix), "");
  assert.match(
    ignoredFlagHint(["--cleanup-session", "--tabs-onyl"], posix),
    /`ego-browser --cleanup-session --tabs-only`/,
  );
});
