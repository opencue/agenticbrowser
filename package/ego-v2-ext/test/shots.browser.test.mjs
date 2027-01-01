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

// A box that goes from 0 to 200 px in 10 s, once the page lets it; green when
// the page reads that a light theme is saved. Its CSP allows no inline style.
const MOVING = (extra) => `<!doctype html><link rel="stylesheet" href="/css">
<div id="part"><div id="box"></div><div id="intro"></div>${extra}</div><script src="/js"></script>`;
const CSS = `body{margin:0}#part{position:relative;width:300px;height:160px;background:#fff}
#box{width:20px;height:20px;background:#00f;animation:go 10s linear both paused}
.go #box{animation-play-state:running}.light #part{background:#0f0}
#intro{position:absolute;left:0;top:60px;width:20px;height:20px;background:#f0f;animation:go .1s linear both}
#new{position:absolute;left:200px;top:100px;width:32px;height:32px;background:#000}
@keyframes go{from{margin-left:0}to{margin-left:200px}}`;
const JS = `if (localStorage.theme === "light") document.body.className = "light";
localStorage.theme = localStorage.getItem("theme") ?? "dark";
localStorage["seen-" + localStorage.theme] = Object.keys(localStorage).length;
window.ends = 0;
document.querySelector("#part").addEventListener("animationend", () => ends++);
setTimeout(() => document.body.classList.add("go"), 300)`;

const FILES = {
  "/": ["text/html", PAGE],
  "/moving": ["text/html", MOVING("")],
  "/moving-new": ["text/html", MOVING('<div id="new"></div>')],
  "/css": ["text/css", CSS],
  "/js": ["text/javascript", JS],
};
const server = createServer((request, answer) => {
  const [type, body] = FILES[request.url] ?? ["text/plain", ""];
  answer.setHeader("content-type", type);
  if (request.url.startsWith("/moving")) {
    answer.setHeader("content-security-policy", "default-src 'self'");
  }
  answer.end(body);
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

test("a moment, a saved choice and a comparison", async () => {
  const at = `http://127.0.0.1:${server.address().port}`;
  const out = await run(
    ["nodejs"],
    `await taskSpaces.run("moments", async () => {
      const dir = ${JSON.stringify(SANDBOX)};
      const pixels = (path, points) => page.evaluate(\`(async () => {
        const bytes = Uint8Array.from(atob("\${require("node:fs").readFileSync(path, "base64")}"), (c) => c.charCodeAt(0));
        const img = await createImageBitmap(new Blob([bytes]));
        const at = new OffscreenCanvas(img.width, img.height).getContext("2d"); at.drawImage(img, 0, 0);
        return \${JSON.stringify(points)}.map(([x, y]) => [...at.getImageData(x, y, 1, 1).data].slice(0, 3).join());
      })()\`);
      await page.goto("${at}/moving");
      await page.waitForFunction(() => window.ends === 1);
      const [half] = await page.shots({ selector: "#part", sizes: ["desktop"], moment: 5000, dir: dir + "/half" });
      const box = await pixels(half.path, [[98, 10], [110, 10], [122, 10]]);
      await page.waitForTimeout(600);
      const intro = await page.evaluate("[ends, document.querySelector('#intro').getAnimations()[0].playState].join()");
      const held = await page.evaluate("(document.body.classList.remove('go'), document.querySelector('#box').getAnimations()[0].playState)");
      await page.evaluate("document.body.classList.add('go')");
      const goesOn = await page.evaluate("document.querySelector('#box').getAnimations()[0].playState");
      const [light] = await page.shots({ selector: "#part", sizes: ["phone"], saved: { theme: "light" }, dir: dir + "/light" });
      const [back] = await pixels(light.path, [[150, 120]]);
      const theme = await page.evaluate("[localStorage.theme, 'seen-light' in localStorage, document.body.className.includes('light')].join()");
      const [same] = await page.compareShots({ before: "${at}/moving", after: "${at}/moving", selector: "#part", sizes: ["phone"], moment: 2000, dir: dir + "/same" });
      const [other] = await page.compareShots({ before: "${at}/moving", after: "${at}/moving-new", selector: "#part", sizes: ["phone"], moment: 2000, dir: dir + "/other" });
      console.log("RESULT " + JSON.stringify({ box, intro, held, goesOn, back, theme, same: same.areas, other: other.areas, width: other.width }));
    }, { keep: false })`,
  );
  const result = JSON.parse(out.match(/^RESULT (.*)$/m)[1]);
  assert.deepEqual(result, {
    box: ["255,255,255", "0,0,255", "255,255,255"],
    intro: "1,finished",
    held: "paused",
    goesOn: "running",
    back: "0,255,0",
    theme: "dark,false,false",
    same: [],
    other: [{ x: 192, y: 96, width: 48, height: 48 }],
    width: 300 * 2 + 24 * 3,
  });
});
