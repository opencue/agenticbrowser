/**
 * page.compareShots(): the same part of two addresses, such as the live page and
 * its new version, side by side in one picture per size, with a frame around
 * what differs.
 */
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readOptions } from "./shots.mjs";

export function readCompareOptions(options = {}) {
  const { before, after, labels = ["Before", "After"], ...shots } = options;
  for (const [name, url] of Object.entries({ before, after })) {
    if (typeof url !== "string" || !URL.canParse(url)) {
      throw new TypeError(`page.compareShots: ${name} is a full address`);
    }
  }
  if (
    !Array.isArray(labels) ||
    labels.length !== 2 ||
    labels.some((label) => typeof label !== "string")
  ) {
    throw new TypeError("page.compareShots: labels is two texts");
  }
  return { before, after, labels, shots, ...readOptions(shots) };
}

/**
 * Runs in the page, as source text: the browser is what can read and write a
 * PNG here. It takes bytes, not an address, which a page's CSP could refuse.
 */
async function sideBySide(before, after, labels) {
  const BLOCK = 16;
  const GAP = 24;
  const HEAD = 44;
  const read = (text) =>
    createImageBitmap(
      new Blob([Uint8Array.from(atob(text), (c) => c.charCodeAt(0))]),
    );
  const images = [await read(before), await read(after)];
  const width = Math.max(...images.map((image) => image.width));
  const height = Math.max(...images.map((image) => image.height));
  const [a, b] = images.map((image) => {
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("2d", { willReadFrequently: true });
    context.drawImage(image, 0, 0);
    return context.getImageData(0, 0, width, height).data;
  });

  const columns = Math.ceil(width / BLOCK);
  const rows = Math.ceil(height / BLOCK);
  const counts = new Uint16Array(columns * rows);
  for (let i = 0; i < a.length; i += 4) {
    // Alpha too: one picture can be longer than the other.
    const apart = Math.max(
      Math.abs(a[i] - b[i]),
      Math.abs(a[i + 1] - b[i + 1]),
      Math.abs(a[i + 2] - b[i + 2]),
      Math.abs(a[i + 3] - b[i + 3]),
    );
    if (apart <= 24) continue;
    const pixel = i / 4;
    const row = Math.floor(Math.floor(pixel / width) / BLOCK);
    counts[row * columns + Math.floor((pixel % width) / BLOCK)]++;
  }
  // A few pixels are how the same letter is smoothed twice.
  const differs = Array.from(counts, (count) => count >= 4);

  // Blocks that are near each other are one change.
  const areas = [];
  const seen = new Set();
  for (let first = 0; first < differs.length; first++) {
    if (!differs[first] || seen.has(first)) continue;
    const open = [first];
    seen.add(first);
    let [left, top, right, bottom] = [columns, rows, 0, 0];
    while (open.length > 0) {
      const at = open.pop();
      const x = at % columns;
      const y = Math.floor(at / columns);
      left = Math.min(left, x);
      right = Math.max(right, x + 1);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y + 1);
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const next = (y + dy) * columns + x + dx;
          const inside = x + dx >= 0 && x + dx < columns;
          if (!inside || !differs[next] || seen.has(next)) continue;
          seen.add(next);
          open.push(next);
        }
      }
    }
    areas.push({
      x: left * BLOCK,
      y: top * BLOCK,
      width: Math.min(right * BLOCK, width) - left * BLOCK,
      height: Math.min(bottom * BLOCK, height) - top * BLOCK,
    });
  }

  const sheet = new OffscreenCanvas(width * 2 + GAP * 3, height + HEAD + GAP);
  const draw = sheet.getContext("2d");
  draw.fillStyle = "#f1f3f5";
  draw.fillRect(0, 0, sheet.width, sheet.height);
  images.forEach((image, side) => {
    const x = GAP + side * (width + GAP);
    draw.fillStyle = "#16191d";
    draw.font = "600 20px system-ui, sans-serif";
    draw.textBaseline = "middle";
    draw.fillText(labels[side], x, HEAD / 2, width);
    draw.drawImage(image, x, HEAD);
    draw.strokeStyle = "#e8590c";
    draw.lineWidth = 3;
    for (const area of areas) {
      draw.strokeRect(x + area.x, HEAD + area.y, area.width, area.height);
    }
  });
  const bytes = new Uint8Array(
    await (await sheet.convertToBlob({ type: "image/png" })).arrayBuffer(),
  );
  let text = "";
  for (let i = 0; i < bytes.length; i += 32768) {
    text += String.fromCharCode(...bytes.subarray(i, i + 32768));
  }
  return {
    data: btoa(text),
    width: sheet.width,
    height: sheet.height,
    changed: differs.filter(Boolean).length / differs.length,
    areas,
  };
}

/**
 * Runs `fn` beside the page, in a world of its own: the page on show may be
 * another site than the one in the pictures, and must not get to see them.
 */
async function apart(page, fn, args) {
  const { frameTree } = await page.cdp("Page.getFrameTree");
  const { executionContextId } = await page.cdp("Page.createIsolatedWorld", {
    frameId: frameTree.frame.id,
    worldName: "ego-compare-shots",
  });
  const { result, exceptionDetails } = await page.cdp(
    "Runtime.evaluate",
    {
      expression: `(${fn})(${args.map((arg) => JSON.stringify(arg)).join()})`,
      contextId: executionContextId,
      awaitPromise: true,
      returnByValue: true,
    },
    { timeout: 60_000 },
  );
  if (exceptionDetails) {
    throw new Error(
      `page.compareShots: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`,
    );
  }
  return result.value;
}

export function installCompareShots(proto, define, report = async () => {}) {
  define(proto, "compareShots", async function (options) {
    const read = readCompareOptions(options);
    const { labels, shots, dir, timeout } = read;
    if (dir) await mkdir(dir, { recursive: true });
    const folder = dir ?? (await mkdtemp(join(tmpdir(), "ego-browser-shots-")));
    const taken = {};
    for (const side of ["before", "after"]) {
      await this.goto(read[side], { waitUntil: "domcontentloaded", timeout });
      taken[side] = await this.shots({ ...shots, dir: join(folder, side) });
    }
    const pairs = [];
    for (const [index, { name, path: before }] of taken.before.entries()) {
      const after = taken.after[index].path;
      const files = await Promise.all(
        [before, after].map((file) => readFile(file, "base64")),
      );
      const { data, ...found } = await apart(this, sideBySide, [
        ...files,
        labels,
      ]);
      const path = join(folder, `${name}.png`);
      await writeFile(path, Buffer.from(data, "base64"));
      await report(this, path);
      pairs.push({ name, path, ...found, before, after });
    }
    return pairs;
  });
}
