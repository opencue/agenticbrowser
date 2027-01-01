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

// The second list has a yellow bar more, and below it a blue square for a black.
const LIST = (extra, square) => `<!doctype html><style>body{margin:0}
#part{width:300px}#part>*{height:50px;background:#204060}#b{height:30px;background:#c0c0c0}
#c{height:60px;background:#fff;position:relative}#d{height:40px;background:#80a040}
#new{height:40px;background:#ffd000}i{position:absolute;left:32px;top:8px;width:20px;height:20px}</style>
<div id="part"><div></div>${extra}<div id="b"></div><div id="c"><i style="background:${square}"></i></div><div id="d"></div></div>`;
// Two seconds red, then two seconds blue.
const FILM = `data:video/webm;base64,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`;
const VIDEOS = `<!doctype html><style>body{margin:0}video{display:block;width:64px;height:64px}</style>
<div id="part"><video id="plays" muted autoplay loop src="${FILM}"></video><video id="waits" muted src="${FILM}"></video><video id="once" muted autoplay src="${FILM}"></video></div>`;

// Wider, and with a bar more: what is below it has still only moved.
const WIDER = LIST('<div id="new"></div>', "#000").replace("300px", "320px");

const FILES = {
  "/list-wider": ["text/html", WIDER],
  "/list": ["text/html", LIST("", "#000")],
  "/list-new": ["text/html", LIST('<div id="new"></div>', "#00f")],
  "/videos": ["text/html", VIDEOS],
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
    other: [
      {
        kind: "changed",
        before: { x: 192, y: 96, width: 48, height: 48 },
        after: { x: 192, y: 96, width: 48, height: 48 },
      },
    ],
    width: 300 * 2 + 24 * 3,
  });
});

test("only what is new and what differs is framed, and videos are at the moment", async () => {
  const at = `http://127.0.0.1:${server.address().port}`;
  const out = await run(
    ["nodejs"],
    `await taskSpaces.run("lists", async () => {
      const dir = ${JSON.stringify(SANDBOX)};
      const [list] = await page.compareShots({ before: "${at}/list", after: "${at}/list-new", selector: "#part", sizes: ["phone"], dir: dir + "/list" });
      const [wider] = await page.compareShots({ before: "${at}/list", after: "${at}/list-wider", selector: "#part", sizes: ["phone"], dir: dir + "/wider" });
      await page.goto("${at}/videos");
      // Chrome itself stops a silent video in a tab that is not in front.
      const awake = () => page.cdp("Emulation.setFocusEmulationEnabled", { enabled: true });
      await awake();
      // So slow that it does not come to its end by itself.
      await page.evaluate("once.currentTime = 0; once.playbackRate = 0.1; once.addEventListener('ended', () => { document.title = 'ended' }); once.play()");
      await page.waitForFunction(() => document.querySelector("#plays").currentTime > 0);
      const colours = [];
      for (const moment of [1000, 3000, 5000]) {
        const [shot] = await page.shots({ selector: "#part", sizes: ["phone"], moment, dir: dir + "/film" });
        colours.push(await page.evaluate(\`(async () => {
          const bytes = Uint8Array.from(atob("\${require("node:fs").readFileSync(shot.path, "base64")}"), (c) => c.charCodeAt(0));
          const at = new OffscreenCanvas(64, 128).getContext("2d"); at.drawImage(await createImageBitmap(new Blob([bytes])), 0, 0);
          return [32, 96].map((y) => { const [r, , b] = at.getImageData(32, y, 1, 1).data; return r > 150 && b < 100 ? "red" : b > 150 && r < 100 ? "blue" : r + "," + b; }).join();
        })()\`));
      }
      await awake();
      await page.waitForFunction(() => !document.querySelector("#plays").paused && !document.querySelector("#once").paused);
      const after = await page.evaluate("[plays.paused, plays.playbackRate, waits.paused, waits.playbackRate, waits.currentTime, once.playbackRate, once.currentTime < 3, document.title].join()");
      console.log("RESULT " + JSON.stringify({ areas: list.areas, added: wider.areas.filter((area) => area.kind === "added"), colours, after }));
    }, { keep: false })`,
  );
  assert.deepEqual(JSON.parse(out.match(/^RESULT (.*)$/m)[1]), {
    areas: [
      {
        kind: "added",
        before: null,
        after: { x: 0, y: 50, width: 300, height: 40 },
      },
      {
        kind: "changed",
        before: { x: 32, y: 82, width: 32, height: 32 },
        after: { x: 32, y: 122, width: 32, height: 32 },
      },
    ],
    added: [
      {
        kind: "added",
        before: null,
        after: { x: 0, y: 50, width: 320, height: 40 },
      },
    ],
    // At 5 s the one that loops is in its second round, the other at its end.
    colours: ["red,red", "blue,blue", "red,blue"],
    after: "false,1,true,1,0,0.1,true,",
  });
});
