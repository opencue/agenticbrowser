/** page.shots() in a real, headless Chrome: a part that loads on scroll, under a fixed bar. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const BIN = join(HERE, "..", "..", "ego-linux", "bin", "ego-browser.mjs");
const SANDBOX = await mkdtemp(join(tmpdir(), "ego-shots-test-"));
const ENV = {
  ...process.env,
  XDG_STATE_HOME: join(SANDBOX, "state"),
  XDG_DATA_HOME: join(SANDBOX, "data"),
  EGO_LINUX_HEADLESS: "1",
  EGO_LINUX_NOTIFY: "0",
  EGO_LINUX_CURSOR: "0",
  EGO_BROWSER_STATE_DIR: join(SANDBOX, "ego"),
  EGO_LINUX_PROFILE: join(SANDBOX, "profile"),
};

const PAGE = `<!doctype html><meta name="viewport" content="width=device-width">
<style>body{margin:0}.far{height:3000px}#room{min-height:200px}#part{height:400px;background:#008000}
#bar{position:fixed;inset:auto 0 0;height:600px;background:#f00}</style>
<div class="far"></div><div id="room"></div><div class="far"></div><div id="bar"></div>
<script>new IntersectionObserver((seen, io) => {
  if (!seen.some((x) => x.isIntersecting)) return;
  io.disconnect();
  setTimeout(() => { room.innerHTML = '<div id="part"></div>' }, 300);
}).observe(room)</script>`;

const server = createServer((_, answer) => {
  answer.setHeader("content-type", "text/html");
  answer.end(PAGE);
});

const run = (args, input = "") =>
  new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [BIN, ...args],
      { env: ENV, timeout: 90_000 },
      (error, stdout, stderr) =>
        error
          ? reject(new Error(`${error.message}\n${stderr}`))
          : resolve(stdout),
    );
    child.stdin.end(input);
  });

before(() => new Promise((resolve) => server.listen(0, "127.0.0.1", resolve)));
after(async () => {
  server.close();
  await run(["--stop"]).catch(() => {});
  await rm(SANDBOX, { recursive: true, force: true, maxRetries: 5 }).catch(
    () => {},
  );
});

test("a part that loads on scroll is pictured at each size, without the bar over it", async () => {
  const out = await run(
    ["nodejs"],
    `await taskSpaces.run("shots", async () => {
      await page.goto("http://127.0.0.1:${server.address().port}/");
      const shots = await page.shots({ selector: "#part", dir: ${JSON.stringify(SANDBOX)} });
      // Is the red bar in the picture? Asked of the browser, which can read a PNG.
      const red = [];
      for (const { path } of shots) {
        const data = require("node:fs").readFileSync(path).toString("base64");
        red.push(await page.evaluate(\`(async () => {
          const img = new Image(); img.src = "data:image/png;base64,\${data}"; await img.decode();
          const at = new OffscreenCanvas(img.width, img.height).getContext("2d"); at.drawImage(img, 0, 0);
          const { data: px } = at.getImageData(0, 0, img.width, img.height);
          let n = 0; for (let i = 0; i < px.length; i += 4) if (px[i] > 200) n++; return n;
        })()\`));
      }
      const after = await page.evaluate("({ bar: getComputedStyle(bar).visibility, y: scrollY })");
      console.log("RESULT " + JSON.stringify({ shots, red, after }));
    }, { keep: false })`,
  );
  const { shots, red, after } = JSON.parse(out.match(/^RESULT (.*)$/m)[1]);
  assert.deepEqual(
    shots.map(({ name, height }) => [name, height]),
    [
      ["phone", 400],
      ["desktop", 400],
    ],
  );
  assert.equal(shots[0].width, 375);
  // A page this long may keep a scrollbar beside the part.
  assert.ok(shots[1].width > 1240 && shots[1].width <= 1280);
  const png = await readFile(shots[0].path);
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [375, 400]);
  assert.deepEqual(red, [0, 0]);
  assert.deepEqual(after, { bar: "visible", y: 0 });
});
