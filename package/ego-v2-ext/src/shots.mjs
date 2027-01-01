/**
 * page.shots(): one part of a page, pictured at several sizes, in one call.
 *
 * Agent tabs stay in the background, so their page believes it is hidden:
 * IntersectionObserver never reports, and what loads on scroll stays away. And
 * in a browser with a window, a desktop-sized viewport is turned back into the
 * size of that window. Both are right while an agent works and wrong for a
 * picture, so they are lifted here, for as long as the pictures take.
 *
 * Nothing on the page is clicked unless the caller names it in `dismiss`:
 * whatever covers the wanted part (a cookie bar, a chat button, a dialog) is
 * made invisible for the picture and comes back after it.
 */
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

import { ownViewports } from "./viewport.mjs";

export const SIZES = {
  phone: { width: 375, height: 812, mobile: true },
  tablet: { width: 768, height: 1024, mobile: true },
  desktop: { width: 1280, height: 900, mobile: false },
};

const OPTIONS = [
  "selector",
  "sizes",
  "colorScheme",
  "dismiss",
  "reload",
  "moment",
  "saved",
  "dir",
  "timeout",
];
const NAME = /^[\w-]+$/;
const wholeSide = (side) => Number.isInteger(side) && side > 0 && side <= 8192;

function readSizes(sizes) {
  if (!Array.isArray(sizes) || sizes.length === 0) {
    throw new TypeError("page.shots: sizes is a list, such as ['phone']");
  }
  const read = sizes.map((size) => {
    if (typeof size === "string") {
      if (!Object.hasOwn(SIZES, size)) {
        throw new TypeError(
          `page.shots: no size "${size}"; use ${Object.keys(SIZES).join(", ")} or { name, width, height }`,
        );
      }
      return { name: size, ...SIZES[size] };
    }
    const { width, height, mobile = width < 1000 } = size ?? {};
    const name = size?.name ?? `${width}x${height}`;
    if (!wholeSide(width) || !wholeSide(height) || !NAME.test(name)) {
      throw new TypeError(
        "page.shots: a size is { name, width, height } in whole pixels; the name is part of the file name",
      );
    }
    return { name, width, height, mobile: Boolean(mobile) };
  });
  if (new Set(read.map(({ name }) => name)).size !== read.length) {
    throw new TypeError("page.shots: two sizes have the same name");
  }
  return read;
}

export function readOptions(options = {}) {
  const unknown = Object.keys(options).find((key) => !OPTIONS.includes(key));
  if (unknown) {
    throw new TypeError(
      `page.shots: unknown option "${unknown}"; it takes ${OPTIONS.join(", ")}`,
    );
  }
  const { selector, colorScheme, dismiss = [], dir } = options;
  const { saved, moment, timeout = 20_000 } = options;
  // What the page reads from its storage it mostly reads once, at the start.
  const { reload = saved !== undefined } = options;
  if (selector !== undefined && (typeof selector !== "string" || !selector)) {
    throw new TypeError("page.shots: selector is a CSS selector");
  }
  if (![undefined, "light", "dark"].includes(colorScheme)) {
    throw new TypeError('page.shots: colorScheme is "light" or "dark"');
  }
  if (!Array.isArray(dismiss) || dismiss.some((x) => typeof x !== "string")) {
    throw new TypeError("page.shots: dismiss is a list of button names");
  }
  if (typeof reload !== "boolean") {
    throw new TypeError("page.shots: reload is true or false");
  }
  if (saved !== undefined) {
    const values = saved && typeof saved === "object" && Object.values(saved);
    if (!values || values.some((x) => x !== null && typeof x !== "string")) {
      throw new TypeError(
        "page.shots: saved is { key: text }, or null for a key that is not there",
      );
    }
    if (!reload) throw new TypeError("page.shots: saved needs reload");
  }
  if (moment !== undefined && !(Number.isFinite(moment) && moment >= 0)) {
    throw new TypeError("page.shots: moment is a number of milliseconds");
  }
  if (dir !== undefined && !(typeof dir === "string" && isAbsolute(dir))) {
    throw new TypeError("page.shots: dir is an absolute path");
  }
  if (!(Number.isFinite(timeout) && timeout > 0)) {
    throw new TypeError("page.shots: timeout is a number of milliseconds");
  }
  const sizes = readSizes(options.sizes ?? ["phone", "desktop"]);
  return {
    selector,
    sizes,
    colorScheme,
    dismiss,
    reload,
    moment,
    saved,
    dir,
    timeout,
  };
}

/**
 * Runs in the page, as source text: what shots() does there, and `bare`, which
 * undoes all of it.
 */
function kit() {
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const hidden = [];
  const stopped = new Map();
  const ended = [];
  const films = new Map();
  const quiet = new Map();
  let timer;

  // The port's own pointer and cards. They come and go by themselves and draw
  // in closed shadow roots, so a rule hides them, whenever they come.
  const ownThings = new CSSStyleSheet();
  ownThings.replaceSync(
    `:is(#ego-agent-cursor-overlay, #ego-user-action-overlay, #ego-boss-note) {
      visibility: hidden !important;
    }`,
  );

  /**
   * Should the user take the page over, nothing of ours reaches it any more:
   * then the page brings its things back by itself.
   */
  const arm = (ms) => {
    clearTimeout(timer);
    timer = setTimeout(bare, ms);
  };

  function setStyle(el, style) {
    hidden.push([el, el.getAttribute("style")]);
    for (const [name, value] of Object.entries(style)) {
      el.style.setProperty(name, value, "important");
    }
  }

  /** Goes down the page, step by step, until the part is there; false when it is not after `ms`. */
  async function seek(selector, ms) {
    for (const end = Date.now() + ms; ; ) {
      if (document.querySelector(selector)) return true;
      if (Date.now() >= end) return false;
      const last = document.documentElement.scrollHeight - innerHeight;
      const next = scrollY >= last - 2 ? 0 : scrollY + innerHeight * 0.8;
      scrollTo({ top: next, behavior: "instant" });
      await pause(150);
    }
  }

  /** Where the part is on the page; null when it has gone. */
  function where(selector) {
    const part = selector ? document.querySelector(selector) : null;
    if (selector && !part) return null;
    const view = { x: 0, y: 0, width: innerWidth, height: innerHeight };
    const { x, y, width, height } = part?.getBoundingClientRect() ?? view;
    return {
      clip: { x: x + scrollX, y: y + scrollY, width, height },
      tall: height > innerHeight,
    };
  }

  /**
   * Stops what moves. A page that moves draws itself anew all the time, and a
   * picture waits for several such frames: seconds on a busy computer. Speed 0
   * and not pause(), after which `animation-play-state` has no say any more. One
   * driven by scrolling has no time to stop.
   */
  function stop() {
    for (const animation of document.getAnimations()) {
      const running = animation.playState === "running";
      const timed = animation.timeline === document.timeline;
      if (running && timed) freeze(animation);
    }
  }

  function freeze(animation) {
    if (stopped.has(animation)) return;
    stopped.set(animation, { speed: animation.playbackRate });
    animation.playbackRate = 0;
  }

  /** What the page moves in the part, by time. */
  function moving(selector) {
    const part = selector ? document.querySelector(selector) : document;
    const options = selector ? { subtree: true } : undefined;
    return part
      .getAnimations(options)
      .filter(({ timeline }) => timeline === document.timeline);
  }

  /**
   * A page may hold its animations until it has seen that the part is in view.
   * For a moment of them `all` have to have begun.
   */
  function held(selector, all) {
    const states = moving(selector)
      .filter((animation) => !stopped.has(animation))
      .map((animation) => animation.playState);
    return states.includes("paused") && (all || !states.includes("running"));
  }

  /**
   * What is about to end is mostly the part's own arrival. Instead of waiting
   * for it, everything in the part goes ahead by the time that it still takes.
   */
  function goAhead(selector) {
    const ours = moving(selector).filter((animation) => stopped.has(animation));
    const left = ours
      .map(
        (animation) =>
          (animation.effect?.getComputedTiming().endTime ?? 0) -
          animation.currentTime,
      )
      .filter((ms) => ms > 0 && ms < 1500);
    if (left.length === 0) return;
    const ahead = Math.max(...left);
    for (const animation of ours) animation.currentTime += ahead;
  }

  /**
   * What comes in as it is scrolled into view is shown as it is when it has
   * come: a tall part reaches beyond the screen, and its end would be pale.
   * Without its animation, which begins anew afterwards, where the scrolling is.
   */
  function arrive(selector) {
    const part = selector ? document.querySelector(selector) : document;
    const options = selector ? { subtree: true } : undefined;
    const comes = ({ timeline, rangeEnd }) =>
      timeline?.constructor.name === "ViewTimeline" &&
      rangeEnd?.rangeName === "entry";
    const all = part.getAnimations(options);
    for (const { effect } of all.filter(comes)) {
      const { target, pseudoElement } = effect ?? {};
      if (!target?.style || pseudoElement) continue;
      if (!target.getAnimations().every(comes)) continue;
      setStyle(target, { animation: "none" });
    }
  }

  /** Puts what moves in the part where it is `moment` ms after its start. */
  function goTo(selector, moment) {
    for (const animation of moving(selector)) {
      // One that the page itself has stopped waits for its turn.
      if (animation.playState === "finished") {
        // It has to be at its end again afterwards, and the page must not hear
        // of a second end.
        const { currentTime, animationName, effect } = animation;
        freeze(animation);
        stopped.get(animation).end = currentTime;
        ended.push({ animationName, target: effect?.target });
      }
      if (!stopped.has(animation)) continue;
      animation.currentTime = moment;
    }
  }

  /**
   * The same for the videos in the part. They get speed 0 and not pause(), for
   * which many players lay a button over the picture. One whose data does not
   * come within 3 s stays as it is.
   */
  async function goToInVideos(selector, moment) {
    const part = selector ? document.querySelector(selector) : document;
    const videos = [...part.querySelectorAll("video")];
    if (part instanceof HTMLVideoElement) videos.push(part);
    const heard = (video, name) =>
      Promise.race([
        new Promise((resolve) =>
          video.addEventListener(name, () => resolve(true), { once: true }),
        ),
        pause(3000),
      ]);
    await Promise.all(
      videos.map(async (video) => {
        const { paused, currentTime, playbackRate, preload } = video;
        if (!films.has(video)) {
          const untouched = paused && video.played.length === 0;
          // A player whose script feeds the video would lose its data by load().
          const fed = video.srcObject || video.currentSrc.startsWith("blob:");
          const poster = untouched && currentTime === 0 && video.poster && !fed;
          const film = { currentTime, playbackRate, preload };
          films.set(video, { ...film, paused, poster: Boolean(poster) });
        }
        if (video.readyState < HTMLMediaElement.HAVE_METADATA) {
          video.preload = "auto";
          if (!(await heard(video, "loadedmetadata"))) return;
        }
        // Without an end it is live: there is no such moment.
        if (!Number.isFinite(video.duration)) return;
        const film = films.get(video);
        if (!film) return; // put back while this one was waiting
        // Also of one that waits: it may begin by itself now the page is awake.
        video.playbackRate = 0;
        const at = moment / 1000;
        const { duration } = video;
        const seeked = heard(video, "seeked");
        const last = Math.max(0, duration - 0.05); // at the end it would stop
        video.currentTime = video.loop ? at % duration : Math.min(at, last);
        film.moved = true;
        await seeked;
      }),
    );
    // The new picture is on the screen with one of the next frames.
    if (videos.length > 0) await pause(100);
  }

  function startVideos() {
    for (const [video, film] of films) {
      video.preload = film.preload;
      if (!film.moved) continue;
      // Only loading it anew brings back the picture shown before it plays.
      if (film.poster) video.load();
      else video.currentTime = film.currentTime;
      video.playbackRate = film.playbackRate; // load() resets it
      // Chrome takes one that stands close to its end for ended, and stops it.
      const stands = video.isConnected && !film.paused && video.paused;
      if (stands) video.play().catch(() => {});
      quiet.set(video, Date.now() + 1000);
    }
    films.clear();
  }

  // Of a stop or an end that comes from the above, the page must not hear: a
  // player would go to its next video.
  const notItsOwn = (event) => {
    const { target } = event;
    const ours = films.get(target)?.moved || quiet.get(target) > Date.now();
    if (ours) event.stopImmediatePropagation();
  };
  for (const name of ["pause", "ended"])
    addEventListener(name, notItsOwn, true);

  const secondEnd = (event) => {
    const { target, animationName } = event;
    const known = ended.some(
      (one) => one.target === target && one.animationName === animationName,
    );
    if (known) event.stopImmediatePropagation();
  };
  const hearing = ["animationstart", "animationend"];
  for (const name of hearing) addEventListener(name, secondEnd, true);

  function start() {
    for (const [animation, { speed, end }] of stopped) {
      // Gone, or the page has set a speed itself.
      if (animation.playState === "idle" || animation.playbackRate !== 0) {
        continue;
      }
      animation.playbackRate = speed;
      if (end !== undefined) animation.currentTime = end;
    }
    stopped.clear();
    // The browser tells of it with the next frame.
    setTimeout(() => ended.splice(0), 300);
  }

  /**
   * Brings the part to the middle and waits until it stands still and the
   * pictures in it are in, 4 s at most.
   */
  async function settle(selector, all, ms) {
    arm(ms);
    const sheets = document.adoptedStyleSheets;
    if (!sheets.includes(ownThings)) {
      document.adoptedStyleSheets = [...sheets, ownThings];
    }
    let was;
    let since = Date.now();
    for (const end = Date.now() + 4000; ; ) {
      const part = selector ? document.querySelector(selector) : null;
      if (selector && !part) return null;
      // Again and again: what loads above it moves it away.
      part?.scrollIntoView({ block: "center", behavior: "instant" });
      const waits = held(selector, all);
      // What one waits for may not begin while the rest is stopped.
      if (!waits) stop();
      const found = where(selector);
      const loading = [...(part ?? document).querySelectorAll("img")].some(
        (img) => {
          const box = img.getBoundingClientRect();
          const near = box.bottom > 0 && box.top < innerHeight && box.width > 0;
          return near && !img.complete;
        },
      );
      const now = JSON.stringify(found.clip);
      const still =
        now === was && !loading && !waits && document.fonts.status === "loaded";
      if (!still) since = Date.now();
      was = now;
      if (Date.now() - since >= 400 || Date.now() >= end) {
        return { ...found, waits };
      }
      await pause(80);
    }
  }

  /** Has something in the part begun to move since it was stopped? */
  function begun(selector) {
    if (selector && !document.querySelector(selector)) return false;
    return moving(selector).some(
      (animation) =>
        animation.playState === "running" && !stopped.has(animation),
    );
  }

  function press(names) {
    const buttons = document.querySelectorAll("button, [role='button']");
    const wanted = [...buttons].filter(
      (el) => names.includes(el.textContent.trim()) && el.checkVisibility(),
    );
    for (const el of wanted) el.click();
    return wanted.length;
  }

  /**
   * Makes what lies over the part invisible. Every fixed or sticky thing is
   * looked at, also in open shadow roots, and not just what is hit at some
   * point: a tall part reaches beyond the screen, and a bar can let clicks
   * through.
   */
  function uncover(selector) {
    const part = document.querySelector(selector);
    const box = part.getBoundingClientRect();
    const inside = (outer, el) => {
      for (let at = el; at; at = at.parentNode ?? at.host) {
        if (at === outer) return true;
      }
      return false;
    };
    const visit = (root) => {
      for (const el of root.querySelectorAll("*")) {
        if (el.shadowRoot) visit(el.shadowRoot);
        const { position, zIndex } = getComputedStyle(el);
        const floats = position === "fixed" || position === "sticky";
        if (!(floats && !(zIndex < 0)) && !el.matches("dialog[open]")) continue;
        if (inside(el, part) || inside(part, el)) continue;
        // What it holds may stick out of it.
        const over = [el, ...el.querySelectorAll("*")].some((x) => {
          const { left, right, top, bottom } = x.getBoundingClientRect();
          return (
            right > left &&
            bottom > top &&
            right > box.left &&
            left < box.right &&
            bottom > box.top &&
            top < box.bottom
          );
        });
        if (!over) continue;
        // Also what in it says `visibility: visible` for itself.
        for (const x of [el, ...el.querySelectorAll("*")]) {
          if (!x.style) continue;
          setStyle(x, { transition: "none", visibility: "hidden" });
        }
      }
    };
    visit(document);
  }

  /** All that is left to do before the picture; returns where the part is then. */
  async function ready(selector, moment, ms) {
    arm(ms);
    if (selector && !document.querySelector(selector)) return null;
    stop();
    arrive(selector);
    if (moment === undefined) goAhead(selector);
    else {
      goTo(selector, moment);
      await goToInVideos(selector, moment);
      if (selector && !document.querySelector(selector)) return null;
    }
    if (selector) uncover(selector);
    return where(selector);
  }

  function bare() {
    clearTimeout(timer);
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter(
      (sheet) => sheet !== ownThings,
    );
    for (const [el, style] of hidden.splice(0).reverse()) {
      if (style === null) el.removeAttribute("style");
      else el.style.cssText = style; // a strict CSP refuses setAttribute
    }
    start();
    startVideos();
  }

  return { seek, settle, press, ready, where, begun, bare };
}

/**
 * Runs in every new document of `origin`: instead of its localStorage the page
 * gets a copy in memory, with `values` in it. The real one is the user's, and
 * their other tabs have the same one: nothing of the page reaches it. After `ms`
 * the page has the real one again, should nobody be there to load it anew.
 */
function pretend(origin, values, ms) {
  if (location.origin !== origin) return;
  const real = Object.getOwnPropertyDescriptor(window, "localStorage");
  const items = new Map(Object.entries(window.localStorage));
  for (const [key, value] of Object.entries(values)) {
    if (value === null) items.delete(key);
    else items.set(key, value);
  }
  const methods = {
    getItem: (key) => items.get(`${key}`) ?? null,
    setItem: (key, value) => void items.set(`${key}`, `${value}`),
    removeItem: (key) => void items.delete(`${key}`),
    clear: () => items.clear(),
    key: (index) => [...items.keys()][index] ?? null,
  };
  const copy = new Proxy(Object.create(Storage.prototype), {
    get(target, key) {
      if (key === "length") return items.size;
      if (Object.hasOwn(methods, key)) return methods[key];
      return items.has(key) ? items.get(key) : Object.prototype[key];
    },
    set: (target, key, value) => Boolean(items.set(`${key}`, `${value}`)),
    defineProperty: (target, key, { value }) =>
      Boolean(items.set(`${key}`, `${value}`)),
    has: (target, key) => items.has(key) || key in Storage.prototype,
    deleteProperty: (target, key) => items.delete(key) || true,
    ownKeys: () => [...items.keys()],
    getOwnPropertyDescriptor: (target, key) =>
      items.has(key)
        ? {
            value: items.get(key),
            writable: true,
            enumerable: true,
            configurable: true,
          }
        : undefined,
  });
  Object.defineProperty(window, "localStorage", {
    get: () => copy,
    enumerable: true,
    configurable: true,
  });
  setTimeout(() => Object.defineProperty(window, "localStorage", real), ms);
}

const VIEW =
  "({ width: innerWidth, height: innerHeight, zoom: devicePixelRatio, x: scrollX, y: scrollY })";
const list = (args) =>
  args.map((arg) => JSON.stringify(arg) ?? "undefined").join();
const call = (name, ...args) =>
  `(globalThis.__egoShots ??= (${kit})()).${name}(${list(args)})`;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function find(page, selector, timeout) {
  const deadline = Date.now() + timeout;
  do {
    // In slices, as an evaluate has a time limit of its own.
    const slice = Math.min(3000, Math.max(0, deadline - Date.now()));
    if (await page.evaluate(call("seek", selector, slice))) return;
  } while (Date.now() < deadline);
  throw new Error(
    `page.shots: nothing matches ${JSON.stringify(selector)} after ${timeout} ms, looked for down the whole page`,
  );
}

function checked(found, selector) {
  if (!(found.clip.width >= 1 && found.clip.height >= 1)) {
    throw new Error(`page.shots: ${selector ?? "the page"} has no size`);
  }
  return found;
}

/**
 * One picture. A page may build itself anew, for the new size or once its code
 * has loaded: the part moves or goes, and comes back. Then it is taken again.
 */
async function capture(page, { selector, moment, timeout }, zoom, grow) {
  const spare = timeout + 10_000;
  const timed = moment !== undefined;
  const ask = (...args) => page.evaluate(call(...args));
  let grown = false;
  for (let tries = 0; tries < 6; tries++) {
    if (selector) await find(page, selector, timeout);
    const until = Date.now() + Math.min(timeout, 8000);
    let calm;
    do {
      calm = await ask("settle", selector, timed, spare);
      // A moment of what has not begun would be a picture of nothing.
    } while (timed && calm?.waits && Date.now() < until);
    if (!calm) continue;
    const { height } = calm.clip;
    if (calm.tall && !grown && height <= 8192) {
      // Chrome would make the screen as tall as the picture while it takes it,
      // and a page that sees this begins its scenes anew. So before.
      grown = true;
      await grow(Math.ceil(height) + 2);
      const now = await ask("settle", selector, timed, spare);
      // A part that grows with the screen would be another one: back.
      if (now && Math.abs(now.clip.height - height) > 1) await grow();
      continue;
    }
    const found = await ask("ready", selector, moment, spare);
    if (!found) continue;
    const { clip, tall } = checked(found, selector);
    const picture = {
      format: "png",
      clip: {
        x: clip.x * zoom,
        y: clip.y * zoom,
        width: clip.width * zoom,
        height: clip.height * zoom,
        scale: 1 / zoom,
      },
      captureBeyondViewport: tall,
    };
    // On a busy computer one picture can take longer than a command usually may.
    const { data } = await page.cdp("Page.captureScreenshot", picture, {
      timeout,
    });
    // What began just now is at its start in the picture. Not for ever, as some
    // pages begin something new all the time.
    if (tries < 4 && (await ask("begun", selector)) === true) continue;
    if (!selector) return { clip, data };
    const then = await ask("where", selector);
    const stayed =
      then &&
      Object.keys(clip).every(
        (side) => Math.abs(clip[side] - then.clip[side]) <= 1,
      );
    if (stayed) return { clip, data };
  }
  throw new Error(`page.shots: ${selector} does not stand still`);
}

export function installShots(proto, define, report = async () => {}) {
  define(proto, "shots", async function (options) {
    const read = readOptions(options);
    const { selector, sizes, colorScheme, dismiss, reload, saved } = read;
    const { dir, timeout } = read;
    if (dir) await mkdir(dir, { recursive: true });
    const folder = dir ?? (await mkdtemp(join(tmpdir(), "ego-browser-shots-")));
    const before = await this.evaluate(VIEW);
    const again = () => this.reload({ waitUntil: "domcontentloaded", timeout });
    const taken = [];
    let script;
    try {
      // To the page it is now in front, so it loads what it shows.
      await this.cdp("Emulation.setFocusEmulationEnabled", { enabled: true });
      if (colorScheme) {
        await this.cdp("Emulation.setEmulatedMedia", {
          features: [{ name: "prefers-color-scheme", value: colorScheme }],
        });
      }
      if (saved) {
        const origin = await this.evaluate("location.origin");
        // Longer than one size can take: each of 6 tries may look for the part
        // and take a picture, with `timeout` for either.
        const ms = 13 * timeout + 60_000;
        const source = `(${pretend})(${list([origin, saved, ms])})`;
        script = await this.cdp("Page.addScriptToEvaluateOnNewDocument", {
          source,
        });
      }
      for (const { name, width, height, mobile } of sizes) {
        const resize = (zoom, tall = height) =>
          this.cdp("Emulation.setDeviceMetricsOverride", {
            width: Math.round(width * zoom),
            height: Math.round(tall * zoom),
            mobile,
            deviceScaleFactor: 1,
            // Read and removed by the port (ego-linux/src/transport.mjs).
            egoExact: true,
          });
        await resize(1);
        // The owner may have zoomed this site: then the page gets fewer pixels
        // of its own than it was given, and a clip is counted in those given.
        const zoom = await this.evaluate("devicePixelRatio");
        if (zoom !== 1) await resize(zoom);
        if (reload) await again();
        if (selector) await find(this, selector, timeout);
        if (dismiss.length && (await this.evaluate(call("press", dismiss)))) {
          await pause(400);
        }
        try {
          const { clip, data } = await capture(this, read, zoom, (tall) =>
            resize(zoom, tall),
          );
          const path = join(folder, `${name}.png`);
          await writeFile(path, Buffer.from(data, "base64"));
          taken.push({
            name,
            path,
            width: Math.round(clip.width),
            height: Math.round(clip.height),
          });
          await report(this, path);
        } finally {
          await this.evaluate(call("bare")).catch(() => {});
        }
      }
      return taken;
    } finally {
      if (script) {
        const { identifier } = script;
        await this.cdp("Page.removeScriptToEvaluateOnNewDocument", {
          identifier,
        }).catch(() => {});
        // The page still believes what it was told.
        await again().catch(() => {});
      }
      await restore(this, before, Boolean(colorScheme));
    }
  });
}

/** Each step for itself: a page that is gone must not hide the first error. */
async function restore(page, before, scheme) {
  const quietly = (step) => step().catch(() => {});
  await quietly(() => page.cdp("Emulation.clearDeviceMetricsOverride"));
  await quietly(async () => {
    // The agent had a viewport of its own: page.setViewportSize, a phone.
    const now = await page.evaluate(VIEW);
    // A zoomed site tells its zoom only once it has been awake, so the window
    // is compared in pixels of the screen.
    const same = (side) =>
      Math.abs(now[side] * now.zoom - before[side] * before.zoom) < 3;
    if (same("width") && same("height")) return;
    const own = ownViewports.get(page);
    // The ratio is the zoom of the site, or that of a sharp display.
    const isOwn =
      own &&
      [1, before.zoom].some(
        (ratio) => Math.abs(own.width - before.width * ratio) < 3,
      );
    await page.cdp(
      "Emulation.setDeviceMetricsOverride",
      // Otherwise it was set with raw CDP: a phone, as far as can be seen.
      isOwn
        ? own
        : {
            width: before.width,
            height: before.height,
            deviceScaleFactor: before.zoom,
            mobile: before.width < 1000,
          },
    );
  });
  if (scheme) {
    await quietly(() =>
      page.cdp("Emulation.setEmulatedMedia", { features: [] }),
    );
  }
  await quietly(() =>
    page.evaluate(
      `scrollTo({ left: ${before.x}, top: ${before.y}, behavior: "instant" })`,
    ),
  );
  await quietly(() =>
    page.cdp("Emulation.setFocusEmulationEnabled", { enabled: false }),
  );
}
