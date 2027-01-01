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
  const { reload = false, timeout = 20_000 } = options;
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
  if (dir !== undefined && !(typeof dir === "string" && isAbsolute(dir))) {
    throw new TypeError("page.shots: dir is an absolute path");
  }
  if (!(Number.isFinite(timeout) && timeout > 0)) {
    throw new TypeError("page.shots: timeout is a number of milliseconds");
  }
  const sizes = readSizes(options.sizes ?? ["phone", "desktop"]);
  return { selector, sizes, colorScheme, dismiss, reload, dir, timeout };
}

// The functions below run in the page, as source text.

/** Goes down the page, step by step, until the part is there; false when it is not after `ms`. */
async function seek(selector, ms) {
  for (const end = Date.now() + ms; ; ) {
    if (document.querySelector(selector)) return true;
    if (Date.now() >= end) return false;
    const last = document.documentElement.scrollHeight - innerHeight;
    const next = scrollY >= last - 2 ? 0 : scrollY + innerHeight * 0.8;
    scrollTo({ top: next, behavior: "instant" });
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

/**
 * Brings the part to the middle and waits until it stands still and the pictures
 * in it are in, `ms` at most. Returns where it is, null when it has gone.
 */
async function settle(selector, ms) {
  let was;
  let since = Date.now();
  for (const end = Date.now() + ms; ; ) {
    const part = selector ? document.querySelector(selector) : null;
    if (selector && !part) return null;
    // Again and again: what loads above it moves it away.
    part?.scrollIntoView({ block: "center", behavior: "instant" });
    const view = { x: 0, y: 0, width: innerWidth, height: innerHeight };
    const { x, y, width, height } = part?.getBoundingClientRect() ?? view;
    const clip = { x: x + scrollX, y: y + scrollY, width, height };
    const loading = [...(part ?? document).querySelectorAll("img")].some(
      (img) => {
        const box = img.getBoundingClientRect();
        const near = box.bottom > 0 && box.top < innerHeight && box.width > 0;
        return near && !img.complete;
      },
    );
    const now = JSON.stringify(clip);
    const still = now === was && !loading && document.fonts.status === "loaded";
    if (!still) since = Date.now();
    was = now;
    if (Date.now() - since >= 400 || Date.now() >= end) {
      return { clip, tall: height > innerHeight };
    }
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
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
 * Makes what lies over the part invisible; `bare` undoes it. Every fixed or
 * sticky thing is looked at, also in open shadow roots, and not just what is hit
 * at some point: a tall part reaches beyond the screen, and a bar can let
 * clicks through.
 */
function uncover(selector) {
  const part = document.querySelector(selector);
  const box = part.getBoundingClientRect();
  const hidden = (globalThis.__egoShotsHidden ??= []);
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
        hidden.push([x, x.getAttribute("style")]);
        x.style.setProperty("transition", "none", "important");
        x.style.setProperty("visibility", "hidden", "important");
      }
    }
  };
  visit(document);
}

function bare() {
  for (const [el, style] of (globalThis.__egoShotsHidden ?? []).reverse()) {
    if (style === null) el.removeAttribute("style");
    else el.style.cssText = style; // a strict CSP refuses setAttribute
  }
  delete globalThis.__egoShotsHidden;
  clearTimeout(globalThis.__egoShotsTimer);
}

const VIEW =
  "({ width: innerWidth, height: innerHeight, zoom: devicePixelRatio, x: scrollX, y: scrollY })";
const call = (fn, ...args) =>
  `(${fn})(${args.map((arg) => JSON.stringify(arg) ?? "undefined").join()})`;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function find(page, selector, timeout) {
  const deadline = Date.now() + timeout;
  do {
    // In slices, as an evaluate has a time limit of its own.
    const slice = Math.min(3000, Math.max(0, deadline - Date.now()));
    if (await page.evaluate(call(seek, selector, slice))) return;
  } while (Date.now() < deadline);
  throw new Error(
    `page.shots: nothing matches ${JSON.stringify(selector)} after ${timeout} ms, looked for down the whole page`,
  );
}

async function place(page, selector) {
  const found = await page.evaluate(call(settle, selector, 4000));
  if (!found) throw new Error(`page.shots: ${selector} left the page`);
  if (!(found.clip.width >= 1 && found.clip.height >= 1)) {
    throw new Error(`page.shots: ${selector ?? "the page"} has no size`);
  }
  return found;
}

/**
 * One picture. A page may build itself anew for the new size, between the look
 * at where the part is and the picture: then it is taken again.
 */
async function capture(page, selector, zoom, timeout) {
  let found = await place(page, selector);
  for (let again = 3; ; again--) {
    if (selector) {
      // Should the user take the page over now, nothing of ours reaches it any
      // more: then the page itself brings its things back.
      await page.evaluate(
        `${call(uncover, selector)}; clearTimeout(globalThis.__egoShotsTimer); globalThis.__egoShotsTimer = setTimeout(${bare}, ${timeout + 10_000}); true`,
      );
    }
    const { clip, tall } = found;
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
    if (!selector) return { clip, data };
    found = await place(page, selector);
    const moved = Object.keys(clip).some(
      (side) => Math.abs(clip[side] - found.clip[side]) > 1,
    );
    if (!moved) return { clip, data };
    if (again === 0) {
      throw new Error(`page.shots: ${selector} does not stand still`);
    }
  }
}

export function installShots(proto, define, report = async () => {}) {
  define(proto, "shots", async function (options) {
    const { selector, sizes, colorScheme, dismiss, reload, dir, timeout } =
      readOptions(options);
    if (dir) await mkdir(dir, { recursive: true });
    const folder = dir ?? (await mkdtemp(join(tmpdir(), "ego-browser-shots-")));
    const before = await this.evaluate(VIEW);
    const taken = [];
    try {
      // To the page it is now in front, so it loads what it shows.
      await this.cdp("Emulation.setFocusEmulationEnabled", { enabled: true });
      if (colorScheme) {
        await this.cdp("Emulation.setEmulatedMedia", {
          features: [{ name: "prefers-color-scheme", value: colorScheme }],
        });
      }
      for (const { name, width, height, mobile } of sizes) {
        const resize = (zoom) =>
          this.cdp("Emulation.setDeviceMetricsOverride", {
            width: Math.round(width * zoom),
            height: Math.round(height * zoom),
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
        if (reload) {
          await this.reload({ waitUntil: "domcontentloaded", timeout });
        }
        if (selector) await find(this, selector, timeout);
        if (dismiss.length && (await this.evaluate(call(press, dismiss)))) {
          await pause(400);
        }
        try {
          const { clip, data } = await capture(this, selector, zoom, timeout);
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
          await this.evaluate(call(bare)).catch(() => {});
        }
      }
      return taken;
    } finally {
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
