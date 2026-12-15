import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, isAbsolute, join } from "node:path";

import { APP_DIR, terminateProcess } from "../src/platform.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const BIN = join(HERE, "..", "bin", "ego-browser.mjs");
const FIXTURE_URL = `file://${join(HERE, "fixture", "index.html")}`;

// The suite drives a browser of its own, in its own profile and state dir.
// Sharing the default ones would make `npm test` hijack — and on teardown kill —
// whatever browser the user's agent sessions are currently driving.
const SANDBOX = await mkdtemp(join(tmpdir(), "ego-linux-test-"));
const TEST_ENV = {
  XDG_STATE_HOME: join(SANDBOX, "state"),
  EGO_LINUX_PROFILE: join(SANDBOX, "profile"),
  // v2 keeps its Page-label ledgers here; without this the suite writes them
  // into the real ~/.ego-browser/state.
  EGO_BROWSER_STATE_DIR: join(SANDBOX, "ego-browser-state"),
  // The badge names whichever harness is driving, so without a fixed name these
  // assertions would pass under Claude and fail under codex — the suite would
  // encode who happened to run it.
  EGO_LINUX_CURSOR_NAME: "Testbot",
  // Never pop "Ego Lite needs your input" on the developer's desktop.
  EGO_LINUX_NOTIFY: "0",
};
// APP_DIR, not the literal: the directory is named ego-lite-linux on Linux and
// ego-lite on Windows, so a hardcoded name here reads no state file at all on
// the other platform -- teardown then finds no pid, kills nothing, and the
// surviving browser holds the profile open until the suite times out.
const TEST_BROWSER_STATE = join(SANDBOX, "state", APP_DIR, "browser.json");
const TEST_TASK_SPACE_STATE = join(
  SANDBOX,
  "state",
  APP_DIR,
  "task-spaces.json",
);

/** Run a script through the real CLI, exactly as an agent would. */
function runScript(scriptPath, { timeout = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, "--headless"], {
      env: { ...process.env, ...TEST_ENV, FIXTURE_URL },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`timed out after ${timeout}ms\n${stdout}\n${stderr}`));
    }, timeout);

    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`exit ${code}\n${stdout}\n${stderr}`));
        return;
      }
      resolve(stdout);
    });

    readFile(scriptPath, "utf8").then(
      (code) => child.stdin.end(code),
      (error) => reject(error),
    );
  });
}

after(async () => {
  try {
    const state = JSON.parse(await readFile(TEST_BROWSER_STATE, "utf8"));
    // Not process.kill: on Windows that terminates only the browser process,
    // and Chrome's renderer and GPU children survive holding the profile
    // directory open -- which is what left four orphan chrome processes and a
    // node that would not exit behind the first Windows CI run.
    if (state.pid) await terminateProcess(state.pid);
  } catch {
    // nothing running
  }
  // Chrome keeps writing to its profile while shutting down, so a removal
  // racing that hits ENOTEMPTY. Cleanup is best-effort — a leftover temp dir is
  // not a test failure.
  await new Promise((resolve) => setTimeout(resolve, 1000));
  await rm(SANDBOX, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 300,
  }).catch(() => {});
});

describe("ego-browser Linux port", () => {
  it("observes a page: navigation, tabs, refs and nested iframes", async () => {
    const out = await runScript(join(HERE, "smoke.js"));

    assert.match(
      out,
      /TITLE:\s+ego linux port fixture/,
      "page title read back",
    );
    assert.match(
      out,
      /TABS:\s+\d+ \(active: 1\)/,
      "exactly one tab reports active",
    );

    // Snapshot content: the semantic tree the agent reads.
    assert.match(out, /Helper e2e fixture/, "page text is in the snapshot");
    assert.match(
      out,
      /button "Increment counter" \[ref=\d+/,
      "button carries a ref",
    );
    assert.match(
      out,
      /link "Go to nav target".*url=\/nav-target/,
      "link exposes its href",
    );
    assert.match(
      out,
      /textbox "Your name".*loc=css:#name-input/,
      "input gets a stable locator",
    );

    // Iframe piercing, two levels deep — the case the native snapshot is built for.
    assert.match(out, /iframe "nested frame"/, "first-level iframe is entered");
    assert.match(out, /iframe "deep frame"/, "second-level iframe is entered");
    assert.match(
      out,
      /button "Deep button" \[ref=\d+/,
      "element inside the deep iframe gets a ref",
    );

    // Layout-driven visibility, not a DOM dump.
    assert.doesNotMatch(
      out,
      /hidden text must not appear/,
      "display:none content is excluded",
    );
  });

  it("acts on a page: refs, locators, pointer input and screenshots", async () => {
    const out = await runScript(join(HERE, "interact.js"));

    assert.match(
      out,
      /2\. @ref center:\s+\{"x":\d/,
      "@ref resolves to coordinates",
    );
    assert.match(
      out,
      /3\. after mouse click:\s+clicked/,
      "a synthesised click reaches the element",
    );
    assert.match(
      out,
      /5\. after locator click:\s+clicked/,
      "locator click reaches the element",
    );
    assert.match(
      out,
      /6\. locator fill:\s+Vikt/,
      "locator fill writes into the input",
    );
    assert.match(
      out,
      /7\. deep iframe ref:\s+\{"x":\d/,
      "a ref inside the deep iframe resolves",
    );
    assert.match(
      out,
      /8\. getByRole count:\s+1/,
      "getByRole matches the computed accessible name",
    );
    // Matching a leading "/" would be asserting that this is not Windows, where
    // the path is `C:\...`. Checking the path it actually printed is both
    // platform-neutral and closer to what the message claims.
    const shot = /9\. screenshot:\s+(\S.*?\.png)\s*$/m.exec(out)?.[1];
    assert.ok(shot, `no screenshot path in:\n${out}`);
    assert.ok(isAbsolute(shot), `the screenshot path is not absolute: ${shot}`);
    assert.ok(existsSync(shot), `the screenshot path names no file: ${shot}`);
  });

  it("draws the agent's cursor without disturbing the page it acts on", async () => {
    const out = await runScript(join(HERE, "cursor.js"));

    assert.match(
      out,
      /1\. overlay present:\s+true/,
      "the overlay is injected on a click",
    );
    assert.match(
      out,
      /2\. cursor tracks click:\s+true/,
      "the cursor sits where the click landed",
    );
    assert.match(
      out,
      /3\. badge text:\s+Testbot · counting/,
      "the task state label is shown",
    );

    // The overlay must stay invisible to everything the harness relies on.
    assert.match(
      out,
      /4\. hit test at cursor:\s+click-button/,
      "elementFromPoint still sees the page",
    );
    assert.match(
      out,
      /5\. click still landed:\s+clicked/,
      "the click reached the element",
    );
    assert.match(
      out,
      /5a\. click trail:\s+clicked Increment counter/,
      "a click is recorded by what it hit",
    );
    assert.match(
      out,
      /6\. overlay in snapshot:\s+false/,
      "the overlay is absent from the agent's snapshot",
    );
    assert.match(
      out,
      /7\. cursor held on wheel:\s+true/,
      "a scroll does not drag the cursor to (0, 0)",
    );

    // The pressed look tracks the button, not a fixed animation: it holds for as
    // long as the button is down, and lets go when it comes up.
    assert.match(
      out,
      /8\. pressed on down:\s+true/,
      "the cursor holds pressed while the button is down",
    );
    assert.match(
      out,
      /9\. released on up:\s+true/,
      "and springs back once it is released",
    );

    // It marks an element, so it is anchored to the page rather than the screen.
    assert.match(
      out,
      /10\. travels with page:\s+true/,
      "the cursor scrolls with the element it is on",
    );

    // Shape and label both come from whatever sits under the cursor.
    assert.match(
      out,
      /11\. hand over a link:\s+hand/,
      "a link gets the hand, as the page itself asks",
    );
    assert.match(
      out,
      /12\. names what it is on:\s+Testbot · Go to nav target/,
      "the badge names it unprompted",
    );
    assert.match(
      out,
      /13\. beam over a field:\s+beam/,
      "a text field gets the beam",
    );

    // fill() dispatches no pointer event at all, so this is the action that
    // would otherwise happen with nothing on screen to explain it.
    assert.match(
      out,
      /14\. says it is typing:\s+Testbot · typing…/,
      "typing is announced",
    );
    assert.match(
      out,
      /15\. marks the field:\s+on/,
      "and the field being typed into is ringed",
    );
    assert.match(
      out,
      /16\. lets go when done:\s+true/,
      "the ring clears once the keystrokes stop",
    );

    // The highlighter — a marker drawn to explain something, not a selection.
    assert.match(
      out,
      /17\. highlight lines:\s+1/,
      "a phrase is found by its text and measured per line",
    );
    assert.match(out, /18\. bands drawn:\s+1/, "and gets a band");
    assert.match(
      out,
      /19\. note in badge:\s+Testbot · explaining this/,
      "the note says why",
    );
    assert.match(
      out,
      /20\. band matches text:\s+[0-2],[0-2]/,
      "the band sits on the text, within 2px",
    );
    assert.match(
      out,
      /21\. miss draws nothing:\s+true/,
      "text that is not there draws nothing",
    );
    assert.match(out, /22\. cleared:\s+true/, "and it can be wiped off again");

    // Reading dispatches no input at all, so without the sweep a snapshotting
    // agent drew nothing and the window looked idle while it worked.
    assert.match(
      out,
      /23\. says what it reads:\s+Testbot · reading “.+”/,
      "the badge names the line being read",
    );
    assert.match(
      out,
      /24\. marks the lines:\s+true/,
      "and the lines it has passed are marked",
    );
    assert.match(
      out,
      /25\. input ends the read:\s+true/,
      "real input takes the cursor back from the sweep",
    );

    // The trail the Spaces panel reads back. One entry per transition: the
    // fill() above sent dozens of key events and must appear once.
    assert.match(
      out,
      /26\. trail:.*typed into Your name/,
      "named by the field's own label, not its placeholder",
    );
    assert.match(
      out,
      /26\. trail:.*highlighted explaining this/,
      "so is a highlight, by its note",
    );
    assert.match(
      out,
      /26\. trail:.*read Helper e2e fixture/,
      "and a read, by what it started on",
    );

    // Anchored to its element, the cursor rides a long scroll off the screen —
    // which used to leave the window blank while the agent was still working.
    assert.match(
      out,
      /27\. cursor leaves view:\s+true/,
      "a long scroll carries the cursor off screen",
    );
    assert.match(
      out,
      /28\. badge stays in it:\s+true/,
      "but the badge stays legible",
    );
    assert.match(
      out,
      /29\. and points back:\s+↑/,
      "pointing back the way the cursor went",
    );
    // Measuring in the right place is not proof of being drawn there: a badge
    // parented to the off-screen pointer passes check 28 and paints nothing.
    assert.match(
      out,
      /30\. drawn independently:\s+true/,
      "and does not depend on the off-screen pointer layer",
    );
    assert.match(
      out,
      /31\. motion scales:\s+true/,
      "a nudge and a jump do not take the same time",
    );

    // The label used to trail at a fixed offset, which put it on the heading
    // whenever the cursor rested near one — covering the very thing it names.
    assert.match(
      out,
      /32\. label clears words:\s+true/,
      "the label steps around the words the cursor is parked over",
    );
    assert.match(
      out,
      /33\. clears when on them:\s+true/,
      "and around them when the cursor is on the words themselves",
    );
    assert.match(
      out,
      /34\. and stays on screen:\s+true/,
      "without stepping off the screen to do it",
    );
    assert.match(
      out,
      /35\. CSP styles active:\s+true/,
      "the overlay stays styled when the page blocks inline styles",
    );
  });

  it("keeps the last cursor visible between CLI processes", async () => {
    const seeded = await runScript(join(HERE, "cursor-persist-seed.js"));
    assert.match(seeded, /SEEDED: true/);

    const resumed = await runScript(join(HERE, "cursor-persist-probe.js"));
    assert.match(
      resumed,
      /AFTER RECONNECT: \{"present":true,"visible":true,"label":"Testbot · staying here"\}/,
      "a fresh heredoc sees the cursor where the previous one left it",
    );
  });

  it("shares live non-cookie profile storage across task spaces", async () => {
    const out = await runScript(join(HERE, "storage.js"));

    assert.match(
      out,
      /1\. first read:\s+from-first-space/,
      "the first space writes localStorage",
    );
    assert.match(
      out,
      /2\. second read:\s+from-first-space/,
      "a different space sees the same live profile storage",
    );
  });

  it("emulates task spaces with scoped tabs, ownership and lifecycle", async () => {
    const out = await runScript(join(HERE, "spaces.js"));

    assert.match(
      out,
      /1\. created:\s+\{"id":\d+.*"ownership":"agent"/,
      "a space is created agent-owned",
    );
    assert.match(
      out,
      /2\. alpha page:\s+ego linux port fixture/,
      "the agent works inside the space",
    );
    assert.match(
      out,
      /3\. second space: \{"id":\d+/,
      "a second, independent space is created",
    );
    assert.match(
      out,
      /4\. beta page:\s+about:blank#beta/,
      "the second space navigates on its own",
    );
    assert.match(
      out,
      /5\. back in alpha:ego linux port fixture/,
      "switching returns the agent to that space's page",
    );
    assert.match(
      out,
      /7\. after handOff:\["agentDelegatedToUser"/,
      "handOff flips ownership",
    );
    assert.match(
      out,
      /8\. after cleanup:\[\]/,
      "completing a space closes its window",
    );
  });

  it("resumes each space's active tab across heredoc processes", async () => {
    const seeded = await runScript(join(HERE, "active-tab-seed.js"));
    assert.match(seeded, /"active":"Persisted second tab"/);

    const resumed = await runScript(join(HERE, "active-tab-resume.js"));
    assert.match(
      resumed,
      /RESUMED: Persisted second tab/,
      "a fresh CLI process resumes the tab selected by the previous one",
    );
  });

  it("closes a task space when its CLI run ends before navigation", async () => {
    const out = await runScript(join(HERE, "empty-space.js"));
    assert.match(out, /CREATED EMPTY: \d+/);

    const state = JSON.parse(await readFile(TEST_TASK_SPACE_STATE, "utf8"));
    assert.equal(
      state.spaces.some((space) => space.name === "cli empty space"),
      false,
      "a successful run must not strand its targetless space record",
    );
  });

  it("shows an interactive human-action panel and receives Done", async () => {
    const out = await runScript(join(HERE, "user-action.js"));
    assert.match(
      out,
      /1\. shown: \{"done":true,"alreadyVisible":false,"targetFound":true\}/,
      "the panel highlights the requested target",
    );
    assert.match(
      out,
      /2\. panel: \{"visible":true,"shadowAccessible":false,"actionAccessible":false\}/,
      "the website can see the host but cannot read or forge the decision state",
    );
    assert.match(out, /3\. result: \{"done":true,"result":"done"\}/);
    assert.match(out, /4\. cleared: true/);
  });

  it("submits an autofilled login without exposing credential values", async () => {
    const out = await runScript(join(HERE, "login-preflight.js"));
    assert.match(
      out,
      /1\. preflight: \{"detected":true,"ready":true,"needsUser":false,"fieldCount":2,"filledCount":2,"submitted":true\}/,
    );
    assert.match(out, /2\. submitted: true/);
    assert.doesNotMatch(out, /saved@example|saved-secret/);
  });
});

/**
 * Run the real CLI with arguments only, no stdin. With `ownParent`, the CLI is
 * started by a short-lived intermediate node process, so each call has a
 * different parent pid — the way each round from an agent's shell does.
 */
function runArgs(args, { timeout = 120000, ownParent = false } = {}) {
  return new Promise((resolve, reject) => {
    const argv = ownParent
      ? [
          "-e",
          "const r = require('node:child_process').spawnSync(process.execPath, process.argv.slice(1), { stdio: 'inherit' }); process.exit(r.status ?? 1)",
          BIN,
          ...args,
        ]
      : [BIN, ...args];
    // Headless through the environment: a leading --headless would hide the
    // `nodejs` / `skill` word the CLI reads from argv[0].
    const child = spawn(process.execPath, argv, {
      env: {
        ...process.env,
        ...TEST_ENV,
        FIXTURE_URL,
        EGO_LINUX_HEADLESS: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`timed out after ${timeout}ms\n${stdout}\n${stderr}`));
    }, timeout);
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(`exit ${code}\n${stdout}\n${stderr}`));
      else resolve(stdout);
    });
  });
}

describe("script forms the usage guide documents", () => {
  it("runs `nodejs -e '<code>'` on the v2 runtime by default", async () => {
    const out = await runArgs([
      "nodejs",
      "-e",
      // v2 runs by default; the ego-v2-ext compat layer also provides the
      // documented v1 globals (taskSpaces, page) on top of it.
      "console.log('v2:', typeof taskSpace === 'function', 'compat:', typeof globalThis.taskSpaces?.run === 'function')",
    ]);
    assert.match(out, /v2: true compat: true/);
  });

  it("prints the Skill's usage guide for `skill`, without frontmatter", async () => {
    const out = await runArgs(["skill"]);
    assert.match(out, /^> \*\*This is the Linux and Windows port\*\*/);
    assert.match(out, /createTaskSpace\(/);
    assert.match(out, /useTaskSpace\(/);
    assert.doesNotMatch(out, /^---\n/);
  });

  it("closes failed one-shot tasks but keeps a task retained by an earlier run", async () => {
    const out = await runArgs([
      "nodejs",
      "-e",
      `
        const retained = 'retained failure ' + process.pid;
        const disposable = 'disposable failure ' + process.pid;
        const url = ${JSON.stringify(FIXTURE_URL)};
        await taskSpaces.run(retained, () => page.goto(url), { complete: false });
        await taskSpaces.run(retained, fail).catch(expectFailure);
        await taskSpaces.run(disposable, async () => { await page.goto(url); fail(); }).catch(expectFailure);
        console.log('failure cleanup:', JSON.stringify(
          (await taskSpaces.list()).filter(({ name }) => [retained, disposable].includes(name)).map(({ name }) => name)
        ));
        await taskSpaces.complete(retained, { keep: false });
        function fail() { throw new Error('test failure'); }
        function expectFailure(error) { if (error.message !== 'test failure') throw error; }
      `,
    ]);
    assert.match(out, /failure cleanup: \["retained failure \d+"\]/);
  });
});

describe("v2 rounds", () => {
  // Each round is its own CLI process with a different parent pid. v2 scopes its
  // Page-label ledger by parent pid, so without pinning it to the browser the
  // second round found no p1 and finish() gave the space to the user.
  it("keeps Page labels from one CLI process to the next", async () => {
    const name = `labels across rounds ${process.pid}`;
    const first = await runArgs(
      [
        "nodejs",
        "-e",
        `const task = await taskSpace(${JSON.stringify(name)}); const page = task.page('p1'); await page.goto(${JSON.stringify(FIXTURE_URL)}, { waitUntil: 'load' }); console.log('space', task.spaceId, 'instance', process.ppid)`,
      ],
      { ownParent: true },
    );
    const spaceId = /space (\d+)/.exec(first)?.[1];
    assert.ok(spaceId, first);

    const second = await runArgs(
      [
        "nodejs",
        "-e",
        `const task = await taskSpace(${spaceId}); const page = task.page('p1'); console.log('p1', await page.url()); const done = await task.finish({ keep: [] }); console.log('finished', JSON.stringify(done))`,
      ],
      { ownParent: true },
    );
    // The scope v2 sees is the browser, not the (different) parent process.
    assert.match(first, /instance browser-[0-9a-f-]+/);
    // The browser reports the fixture as a normalized file:// URL
    // (forward slashes on Windows too), so match its tail, not FIXTURE_URL.
    assert.match(second, /p1 file:\/\/\S*fixture\/index\.html/);
    assert.match(second, /"closedSpace":true/);
    assert.doesNotMatch(second, /belongs to the user|unknown origin/);
  });
});
