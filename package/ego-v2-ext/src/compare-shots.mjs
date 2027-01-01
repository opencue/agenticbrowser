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
 * Which row of one picture belongs to which row of the other, as `git diff` does
 * it with lines: what was put in or taken out must not make a change of all
 * that it has pushed down.
 *
 * A row is given as `cells` mean brightnesses. They are compared with some
 * tolerance and not for being the same: on a zoomed page a part that has moved
 * lies half a pixel off, and every letter is smoothed anew.
 *
 * Returns runs from top to bottom: { a, b, rows } for rows that stand for each
 * other, and with a or b null for rows that are in one picture only.
 */
export function alignRows(a, b, cells) {
  const OPEN = 4; // starting a gap
  const EXTEND = 0.2; // each row in it
  const SAME = 16; // brightness apart (of 255) that makes a row another one
  const rowsOf = (data) => data.length / cells;
  // What a cell of `a` can be between the rows above and below it.
  const low = new Float32Array(a.length);
  const high = new Float32Array(a.length);
  for (let at = 0; at < a.length; at++) {
    const above = at >= cells ? a[at - cells] : a[at];
    const below = at + cells < a.length ? a[at + cells] : a[at];
    low[at] = Math.min(a[at], above, below);
    high[at] = Math.max(a[at], above, below);
  }
  const apart = (i, j) => {
    const limit = SAME * cells;
    let sum = 0;
    let atA = i * cells;
    let atB = j * cells;
    for (const stop = atA + cells; atA < stop && sum < limit; atA++, atB++) {
      const value = b[atB];
      if (value < low[atA]) sum += low[atA] - value;
      else if (value > high[atA]) sum += value - high[atA];
    }
    return sum < limit ? sum / limit : 1;
  };
  const equal = (i, j) => {
    for (let c = 0; c < cells; c++) {
      if (a[i * cells + c] !== b[j * cells + c]) return false;
    }
    return true;
  };

  // What is the same at the top and at the bottom needs no search.
  const [allA, allB] = [rowsOf(a), rowsOf(b)];
  const shorter = Math.min(allA, allB);
  let top = 0;
  while (top < shorter && equal(top, top)) top++;
  let end = 0;
  while (end < shorter - top && equal(allA - 1 - end, allB - 1 - end)) end++;
  const [n, m] = [allA - top - end, allB - top - end];

  const steps = []; // from the bottom up: "pair", "a" or "b"
  // Above this the search would take too long and too much memory; the rows are
  // then taken by their place.
  if (n > 0 && m > 0 && n * m <= 9_000_000) {
    // The cheapest way there, ending in a pair, a row of a only or of b only;
    // `from` keeps, 2 bits for each, where that one came from.
    const width = m + 1;
    const from = new Uint8Array((n + 1) * width);
    let before = [0, 1, 2].map(() => new Float64Array(width).fill(Infinity));
    let now = [0, 1, 2].map(() => new Float64Array(width).fill(Infinity));
    const least = (x, y, z) => (x <= y && x <= z ? 0 : y <= z ? 1 : 2);
    now[0][0] = 0;
    for (let i = 0; i <= n; i++) {
      for (let j = 0; j <= m; j++) {
        if (i === 0 && j === 0) continue;
        let pair = Infinity;
        let onlyA = Infinity;
        let onlyB = Infinity;
        let fromPair = 0;
        let fromA = 0;
        let fromB = 0;
        if (i > 0 && j > 0) {
          const k = j - 1;
          fromPair = least(before[0][k], before[1][k], before[2][k]);
          pair = before[fromPair][k] + apart(top + i - 1, top + k);
        }
        if (i > 0) {
          const costs = before;
          fromA = least(costs[0][j] + OPEN, costs[1][j], costs[2][j] + OPEN);
          onlyA = costs[fromA][j] + (fromA === 1 ? 0 : OPEN) + EXTEND;
        }
        if (j > 0) {
          const k = j - 1;
          fromB = least(now[0][k] + OPEN, now[1][k] + OPEN, now[2][k]);
          onlyB = now[fromB][k] + (fromB === 2 ? 0 : OPEN) + EXTEND;
        }
        now[0][j] = pair;
        now[1][j] = onlyA;
        now[2][j] = onlyB;
        from[i * width + j] = fromPair | (fromA << 2) | (fromB << 4);
      }
      [before, now] = [now, before];
      for (const cost of now) cost.fill(Infinity);
    }
    let [i, j] = [n, m];
    let state = least(before[0][m], before[1][m], before[2][m]);
    while (i > 0 || j > 0) {
      steps.push(["pair", "a", "b"][state]);
      const next = (from[i * width + j] >> (state * 2)) & 3;
      if (state !== 2) i--;
      if (state !== 1) j--;
      state = next;
    }
  } else {
    for (let i = m; i < n; i++) steps.push("a");
    for (let i = n; i < m; i++) steps.push("b");
    for (let i = 0; i < Math.min(n, m); i++) steps.push("pair");
  }
  steps.reverse();

  const runs = [];
  let [atA, atB] = [0, 0];
  const add = (kind, rows) => {
    if (rows === 0) return;
    const last = runs.at(-1);
    if (last?.kind === kind) last.rows += rows;
    else {
      runs.push({
        kind,
        a: kind === "b" ? null : atA,
        b: kind === "a" ? null : atB,
        rows,
      });
    }
    if (kind !== "b") atA += rows;
    if (kind !== "a") atB += rows;
  };
  add("pair", top);
  for (let at = 0; at < steps.length; ) {
    const gone = { a: 0, b: 0 };
    while (steps[at] === "a" || steps[at] === "b") gone[steps[at++]]++;
    // Out here and in there at the same place: that is one thing changed.
    const both = Math.min(gone.a, gone.b);
    add("pair", both);
    add("a", gone.a - both);
    add("b", gone.b - both);
    let pairs = 0;
    while (steps[at] === "pair") {
      pairs++;
      at++;
    }
    add("pair", pairs);
  }
  add("pair", end);
  return runs.map(({ a, b, rows }) => ({ a, b, rows }));
}

/**
 * Runs in the page, as source text: the browser is what can read and write a
 * PNG here. It takes bytes, not an address, which a page's CSP could refuse.
 */
async function sideBySide(alignRows, before, after, labels) {
  const BLOCK = 16;
  const CELLS = 32;
  const GAP = 24;
  const HEAD = 44;
  const COLOURS = { changed: "#e8590c", added: "#2b8a3e", removed: "#c92a2a" };
  const read = (text) =>
    createImageBitmap(
      new Blob([Uint8Array.from(atob(text), (c) => c.charCodeAt(0))]),
    );
  const images = [await read(before), await read(after)];
  const width = Math.max(...images.map((image) => image.width));
  const height = Math.max(...images.map((image) => image.height));
  const [a, b] = images.map((image) => {
    const canvas = new OffscreenCanvas(width, image.height);
    const context = canvas.getContext("2d", { willReadFrequently: true });
    context.drawImage(image, 0, 0);
    return context.getImageData(0, 0, width, image.height).data;
  });

  // Only as far as both pictures go: what one has more at the side would make
  // each of its rows another one.
  const common = Math.min(...images.map((image) => image.width));
  const brightness = (data) => {
    const rows = data.length / 4 / width;
    const means = new Float32Array(rows * CELLS);
    const sizes = new Float32Array(CELLS);
    for (let x = 0; x < common; x++) sizes[Math.floor((x * CELLS) / common)]++;
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < common; x++) {
        const i = (y * width + x) * 4;
        const cell = Math.floor((x * CELLS) / common);
        means[y * CELLS + cell] +=
          (0.3 * data[i] + 0.6 * data[i + 1] + 0.1 * data[i + 2]) / sizes[cell];
      }
    }
    return means;
  };

  /** Is pixel x of row y in `one` unlike the same place, row v, in `other`? */
  const unlike = (one, y, other, v, x) => {
    const at = (y * width + x) * 4;
    const rows = other.length / 4 / width;
    for (let channel = 0; channel < 4; channel++) {
      const value = one[at + channel];
      let [low, high] = [255, 0];
      // What has moved may lie between two rows, or a row off.
      for (let d = -1; d <= 1; d++) {
        const row = Math.min(rows - 1, Math.max(0, v + d));
        const there = other[(row * width + x) * 4 + channel];
        low = Math.min(low, there);
        high = Math.max(high, there);
      }
      if (value < low - 24 || value > high + 24) return true;
    }
    return false;
  };

  /** The places that differ in rows that stand for each other. */
  const changes = (run) => {
    const columns = Math.ceil(width / BLOCK);
    const lines = Math.ceil(run.rows / BLOCK);
    const counts = new Uint16Array(columns * lines);
    for (let y = 0; y < run.rows; y++) {
      for (let x = 0; x < width; x++) {
        const differs =
          unlike(a, run.a + y, b, run.b + y, x) ||
          unlike(b, run.b + y, a, run.a + y, x);
        if (!differs) continue;
        counts[Math.floor(y / BLOCK) * columns + Math.floor(x / BLOCK)]++;
      }
    }
    // A few pixels are how the same letter is smoothed twice.
    const blocks = Array.from(counts, (count) => count >= 4);
    // Blocks that are near each other are one change.
    const found = [];
    const seen = new Set();
    for (let first = 0; first < blocks.length; first++) {
      if (!blocks[first] || seen.has(first)) continue;
      const open = [first];
      seen.add(first);
      let [left, top, right, bottom] = [columns, lines, 0, 0];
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
            if (!inside || !blocks[next] || seen.has(next)) continue;
            seen.add(next);
            open.push(next);
          }
        }
      }
      const place = (from) => ({
        x: left * BLOCK,
        y: from + top * BLOCK,
        width: Math.min(right * BLOCK, width) - left * BLOCK,
        height: Math.min(bottom * BLOCK, run.rows) - top * BLOCK,
      });
      found.push({
        kind: "changed",
        before: place(run.a),
        after: place(run.b),
      });
    }
    const share = blocks.filter(Boolean).length / blocks.length;
    return { found, rows: share * run.rows };
  };

  const areas = [];
  let [rows, changed] = [0, 0];
  for (const run of alignRows(brightness(a), brightness(b), CELLS)) {
    rows += run.rows;
    const all = (y) => ({ x: 0, y, width, height: run.rows });
    if (run.a === null) {
      areas.push({ kind: "added", before: null, after: all(run.b) });
      changed += run.rows;
    } else if (run.b === null) {
      areas.push({ kind: "removed", before: all(run.a), after: null });
      changed += run.rows;
    } else {
      const inRun = changes(run);
      areas.push(...inRun.found);
      changed += inRun.rows;
    }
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
    draw.lineWidth = 3;
    for (const area of areas) {
      const box = [area.before, area.after][side];
      if (!box) continue;
      draw.strokeStyle = COLOURS[area.kind];
      draw.strokeRect(x + box.x, HEAD + box.y, box.width, box.height);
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
    changed: Math.min(1, changed / rows),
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
      expression: `(${fn})(${[alignRows, ...args.map((arg) => JSON.stringify(arg))].join()})`,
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
