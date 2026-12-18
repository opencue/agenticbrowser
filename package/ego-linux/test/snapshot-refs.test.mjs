import test from "node:test";
import assert from "node:assert/strict";

import { createSnapshotApi } from "../src/snapshot.mjs";

// Minimal DOMSnapshot.captureSnapshot payload: two buttons, one inside the
// viewport and one 5000 px below it. Enough to exercise the scope split without
// dragging a real browser into a unit test.
const S = {
  EMPTY: 0,
  HTML: 1,
  BODY: 2,
  BUTTON: 3,
  TEXT: 4,
  VISIBLE: 5,
  BELOW: 6,
  URL: 7,
};

function capturedFixture() {
  return {
    strings: [
      "",
      "HTML",
      "BODY",
      "BUTTON",
      "#text",
      "Visible button",
      "Below the fold",
      "https://example.test/",
    ],
    documents: [
      {
        documentURL: S.URL,
        nodes: {
          //            html body btn-a btn-b  text-a text-b
          parentIndex: [-1, 0, 1, 1, 2, 3],
          nodeType: [1, 1, 1, 1, 3, 3],
          nodeName: [S.HTML, S.BODY, S.BUTTON, S.BUTTON, S.TEXT, S.TEXT],
          nodeValue: [S.EMPTY, S.EMPTY, S.EMPTY, S.EMPTY, S.VISIBLE, S.BELOW],
          backendNodeId: [1, 2, 100, 200, 101, 201],
          attributes: [[], [], [], [], [], []],
        },
        // Both buttons are laid out; the second sits 5000 px down, well past a
        // 800 px viewport. Their label text carries the same bounds so the
        // accessible name resolves the way it would in a real capture.
        layout: {
          nodeIndex: [2, 3, 4, 5],
          bounds: [
            [0, 10, 120, 30],
            [0, 5000, 120, 30],
            [0, 10, 120, 30],
            [0, 5000, 120, 30],
          ],
          text: [S.EMPTY, S.EMPTY, S.VISIBLE, S.BELOW],
        },
      },
    ],
  };
}

function makeApi() {
  const calls = [];
  const cdp = {
    async call(method) {
      calls.push(method);
      if (method === "Target.attachToTarget") return { sessionId: "sess-1" };
      if (method === "Page.getLayoutMetrics") {
        return {
          cssVisualViewport: {
            pageX: 0,
            pageY: 0,
            clientWidth: 1280,
            clientHeight: 800,
          },
        };
      }
      if (method === "DOMSnapshot.captureSnapshot") return capturedFixture();
      return {};
    },
  };
  const listTabs = async () => ({
    tabs: [{ targetId: "tab-1", active: true }],
  });
  return { api: createSnapshotApi(cdp, { listTabs }), calls };
}

const refIds = (result) => result.refs.map((ref) => ref.backendNodeId).sort();

test("viewport scope keeps off-screen elements addressable", async () => {
  // The regression this pins: refs used to be collected inside the same branch
  // that emitted a line, so anything outside the viewport was left out of the
  // refMap entirely and `@N` came back as "Unknown ref". Callers then had to
  // pick between a cheap snapshot and usable refs. Rendering is scoped; being
  // addressable is not.
  const { api } = makeApi();
  const result = await api.snapshot({ scope: "only_within_viewport" });

  assert.ok(
    result.content.includes("Visible button"),
    "the in-viewport button is rendered",
  );
  assert.ok(
    !result.content.includes("Below the fold"),
    "the off-screen button is not rendered",
  );
  assert.deepEqual(
    refIds(result),
    [100, 200],
    "both buttons stay in the refMap, on-screen or not",
  );
});

test("full_page renders and addresses everything", async () => {
  const { api } = makeApi();
  const result = await api.snapshot({ scope: "full_page" });

  assert.ok(result.content.includes("Visible button"));
  assert.ok(result.content.includes("Below the fold"));
  assert.deepEqual(refIds(result), [100, 200]);
});

test("subtree captures the supplied page session and emits only the root", async () => {
  const { api, calls } = makeApi();
  const result = await api.snapshot(
    { scope: "subtree", root: 100 },
    {
      sessionId: "page",
    },
  );
  assert.match(result.content, /Visible button/);
  assert.doesNotMatch(result.content, /Below the fold/);
  assert.deepEqual(refIds(result), [100]);
  assert.deepEqual(calls, ["DOMSnapshot.captureSnapshot"]);
});

test("remote iframe refs distinguish nodes with the same renderer-local id", async () => {
  const top = capturedFixture();
  top.documents[0].frameId = top.strings.push("top") - 1;
  const hostNodes = top.documents[0].nodes;
  hostNodes.parentIndex.push(1);
  hostNodes.nodeType.push(1);
  hostNodes.nodeName.push(top.strings.push("IFRAME") - 1);
  hostNodes.nodeValue.push(S.EMPTY);
  hostNodes.backendNodeId.push(500);
  hostNodes.attributes.push([]);
  const child = capturedFixture();
  child.documents[0].frameId = child.strings.push("child") - 1;
  child.strings[S.VISIBLE] = "Remote button";
  const frames = new Map([["child", "remote"]]);
  frames.parentFrameIds = new Map([["child", "top"]]);
  const api = createSnapshotApi({
    async call(method, params, session) {
      if (method === "DOMSnapshot.captureSnapshot") {
        return session === "page" ? top : child;
      }
      assert.equal(method, "DOM.getFrameOwner");
      assert.deepEqual(params, { frameId: "child" });
      assert.equal(session, "page");
      return { backendNodeId: 500 };
    },
  });
  const result = await api.snapshot(
    { scope: "full_page" },
    {
      sessionId: "page",
      frames,
    },
  );
  const sameId = result.refs.filter((ref) => ref.backendNodeId === 100);
  assert.equal(sameId.length, 2);
  const remoteRef = sameId.find((ref) => ref.frameId === "child");
  assert.ok(remoteRef.refId > 500);
  assert.match(
    result.content,
    new RegExp(`Remote button.*ref=${remoteRef.refId}`),
  );
  const root = await api.snapshot(
    {
      scope: "subtree",
      frameId: "child",
      root: 100,
    },
    { sessionId: "remote", frames },
  );
  assert.match(root.content, /Remote button/);
  assert.doesNotMatch(root.content, /Below the fold|Visible button/);
  assert.equal(root.refs[0].frameId, "child");
});

test("a stale remote session cannot replace another frame's capture", async () => {
  const top = capturedFixture();
  top.documents[0].frameId = top.strings.push("top") - 1;
  const nodes = top.documents[0].nodes;
  const iframe = top.strings.push("IFRAME") - 1;
  nodes.parentIndex.push(1, 1);
  nodes.nodeType.push(1, 1);
  nodes.nodeName.push(iframe, iframe);
  nodes.nodeValue.push(S.EMPTY, S.EMPTY);
  nodes.backendNodeId.push(500, 501);
  nodes.attributes.push([], []);

  const actual = capturedFixture();
  actual.documents[0].frameId = actual.strings.push("actual-frame") - 1;
  actual.strings[S.VISIBLE] = "Actual frame button";
  const stale = structuredClone(actual);
  stale.strings[S.VISIBLE] = "Stale frame button";
  const frames = new Map([
    ["moved-frame", "old-session"],
    ["actual-frame", "actual-session"],
  ]);
  frames.parentFrameIds = new Map([
    ["moved-frame", "top"],
    ["actual-frame", "top"],
  ]);
  const api = createSnapshotApi({
    async call(method, params, session) {
      if (method === "DOMSnapshot.captureSnapshot") {
        return { page: top, "old-session": stale, "actual-session": actual }[
          session
        ];
      }
      assert.equal(method, "DOM.getFrameOwner");
      assert.equal(session, "page");
      return { backendNodeId: params.frameId === "moved-frame" ? 500 : 501 };
    },
  });
  const result = await api.snapshot(
    { scope: "subtree", frameId: "actual-frame", root: 100 },
    { sessionId: "page", frames },
  );
  assert.match(result.content, /Actual frame button/);
  assert.doesNotMatch(result.content, /Stale frame button/);
});

test("viewport scope still costs one layout-metrics round trip", async () => {
  // Scoping is applied while rendering an already-decoded document, so the only
  // extra CDP traffic it buys is the viewport read. Worth pinning: if this ever
  // grows a second capture, the scope option stops being nearly free.
  const { api, calls } = makeApi();
  await api.snapshot({ scope: "only_within_viewport" });

  assert.equal(
    calls.filter((m) => m === "DOMSnapshot.captureSnapshot").length,
    1,
  );
  assert.equal(calls.filter((m) => m === "Page.getLayoutMetrics").length, 1);
});
