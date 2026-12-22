import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { get } from "node:http";
import { test } from "node:test";

import {
  confirmationUrl,
  connectHaszno,
  createLoginRequest,
  hasznoOrigin,
  listenForCode,
} from "../src/connect-haszno.mjs";
import { openInDefaultBrowser } from "../src/platform.mjs";

const CODE = "c".repeat(43);

test("only Haszno or a loopback server can be connected", () => {
  assert.equal(hasznoOrigin(), "https://haszno.com");
  assert.equal(
    hasznoOrigin("http://127.0.0.1:5173/x"),
    "http://127.0.0.1:5173",
  );
  for (const bad of [
    "https://evil.example",
    "http://haszno.com",
    "https://haszno.com.evil.example",
  ]) {
    assert.throws(() => hasznoOrigin(bad), /not a Haszno address/);
  }
});

test("the confirmation link carries the challenge, never the verifier", () => {
  const login = createLoginRequest();
  const url = confirmationUrl("https://haszno.com", login, 45123);
  assert.ok(!url.includes(login.verifier));
  assert.equal(
    new URL(url).searchParams.get("belepes"),
    createHash("sha256").update(login.verifier).digest("base64url"),
  );
  assert.equal(new URL(url).searchParams.get("ego"), `45123.${login.state}`);
});

test("the listener ignores a wrong state and redeems one code once", async () => {
  const seen = [];
  const listener = await listenForCode({
    state: "right",
    redeem: async (code) => {
      seen.push(code);
      return { email: "a@b.hu" };
    },
  });
  const base = `http://127.0.0.1:${listener.port}/callback`;
  try {
    assert.equal((await fetch(`${base}?state=wrong&code=${CODE}`)).status, 404);
    assert.equal((await fetch(`${base}?state=right&code=short`)).status, 404);
    const malformed = await new Promise((resolve, reject) => {
      get(
        { host: "127.0.0.1", port: listener.port, path: "//" },
        (response) => {
          response.resume();
          resolve(response.statusCode);
        },
      ).on("error", reject);
    });
    assert.equal(malformed, 404);
    assert.deepEqual(seen, []);
    assert.equal((await fetch(`${base}?state=right&code=${CODE}`)).status, 200);
    assert.equal((await fetch(`${base}?state=right&code=${CODE}`)).status, 410);
    assert.deepEqual(await listener.result, { email: "a@b.hu" });
    assert.deepEqual(seen, [CODE]);
  } finally {
    listener.close();
  }
});

test("closing the tab early does not turn a sign-in into a failure", async () => {
  let gone;
  const closed = new Promise((resolve) => (gone = resolve));
  const listener = await listenForCode({
    state: "s",
    redeem: async () => {
      request.destroy();
      await closed;
      return { email: "a@b.hu" };
    },
    timeoutMs: 2000,
  });
  const request = get({
    host: "127.0.0.1",
    port: listener.port,
    path: `/callback?state=s&code=${CODE}`,
  });
  // The client's own close comes first; give the server a moment to see it.
  request.on("error", () => {});
  request.on("close", () => setTimeout(gone, 100));
  try {
    assert.deepEqual(await listener.result, { email: "a@b.hu" });
  } finally {
    listener.close();
  }
});

test("waiting for the confirmation ends", async () => {
  const listener = await listenForCode({
    state: "s",
    redeem: async () => {},
    timeoutMs: 20,
  });
  await assert.rejects(listener.result, /in time/);
  listener.close();
});

test("a missing browser opener does not stop the command", async () => {
  const opened = [];
  const run = (command, args) => {
    opened.push([command, ...args]);
    const child = new EventEmitter();
    queueMicrotask(() => child.emit("error", new Error("ENOENT")));
    return child;
  };
  await openInDefaultBrowser("https://haszno.com/", { platform: "linux", run });
  assert.deepEqual(opened, [["xdg-open", "https://haszno.com/"]]);
});

function fakeBrowser({ account = null, status = 200 } = {}) {
  const calls = [];
  let signedIn = account;
  return {
    calls,
    async call(method, params) {
      calls.push([method, params]);
      if (method === "Target.createTarget") return { targetId: "t" };
      if (method === "Target.attachToTarget") return { sessionId: "s" };
      if (method !== "Runtime.evaluate") return {};
      if (params.expression.includes("readyState")) {
        return { result: { value: true } };
      }
      if (params.expression.includes("session-handoff")) {
        if (status === 200) signedIn = { email: "uj@bolt.hu", shop: "Bolt" };
        return { result: { value: status } };
      }
      return { result: { value: signedIn } };
    },
  };
}

const confirm = async (url) => {
  const [port, state] = new URL(url).searchParams.get("ego").split(".");
  void fetch(`http://127.0.0.1:${port}/callback?state=${state}&code=${CODE}`);
};

test("connects after the confirmation and closes its own tab", async () => {
  const cdp = fakeBrowser();
  assert.deepEqual(await connectHaszno({ cdp, openUrl: confirm }), {
    email: "uj@bolt.hu",
    shop: "Bolt",
    already: false,
  });
  assert.equal(cdp.calls.at(-1)[0], "Target.closeTarget");
});

test("keeps an existing sign-in unless a switch is asked for", async () => {
  const account = { email: "regi@bolt.hu", shop: null };
  const openUrl = () => assert.fail("must not open the browser");
  assert.equal(
    (await connectHaszno({ cdp: fakeBrowser({ account }), openUrl })).already,
    true,
  );
  const switched = await connectHaszno({
    cdp: fakeBrowser({ account }),
    openUrl: confirm,
    switchAccount: true,
  });
  assert.equal(switched.email, "uj@bolt.hu");
});

test("reports a refused code", async () => {
  await assert.rejects(
    connectHaszno({ cdp: fakeBrowser({ status: 410 }), openUrl: confirm }),
    /HTTP 410/,
  );
});
