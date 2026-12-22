/**
 * `ego-browser connect haszno`: sign the agent browser in to Haszno with the
 * account the person already uses in their own browser.
 *
 * The person's browser opens a Haszno page that names the account and asks for
 * one confirming click. Haszno then hands a single-use, two-minute code to a
 * one-shot listener on 127.0.0.1, and the agent browser redeems it together
 * with the PKCE verifier that never left this process. No cookie, password or
 * browser profile is read.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

export const HASZNO_ORIGIN = "https://haszno.com";
const CODE = /^[A-Za-z0-9_-]{43}$/;

/** Production, or a loopback development server; nothing else gets a sign-in. */
export function hasznoOrigin(value = HASZNO_ORIGIN) {
  const url = new URL(value);
  const local =
    url.protocol === "http:" &&
    ["127.0.0.1", "localhost"].includes(url.hostname);
  if (url.origin !== HASZNO_ORIGIN && !local) {
    throw new Error(`not a Haszno address: ${url.origin}`);
  }
  return url.origin;
}

export function createLoginRequest() {
  const verifier = randomBytes(32).toString("base64url");
  return {
    verifier,
    challenge: createHash("sha256").update(verifier).digest("base64url"),
    state: randomBytes(32).toString("base64url"),
  };
}

export function confirmationUrl(origin, { challenge, state }, port) {
  const url = new URL("/app/asztali-app", origin);
  url.searchParams.set("belepes", challenge);
  url.searchParams.set("ego", `${port}.${state}`);
  return url.href;
}

const same = (a, b) => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};

const page = (title, text) =>
  `<!doctype html><html lang="hu"><meta charset="utf-8"><meta name="viewport" content="width=device-width">` +
  `<title>${title}</title><body style="font-family:system-ui;display:grid;place-items:center;min-height:90vh;margin:16px;color:#14201f">` +
  `<main style="max-width:420px"><h1 style="font-size:20px">${title}</h1><p>${text}</p></main>`;

/**
 * Listen on a free loopback port for the one confirmed code. `redeem(code)`
 * runs before the person's tab is answered, so that tab reports the real result.
 */
export async function listenForCode({ state, redeem, timeoutMs = 5 * 60_000 }) {
  let settle;
  const result = new Promise((resolve, reject) => {
    settle = { resolve, reject };
  });
  // The caller may still be opening the browser when this rejects.
  result.catch(() => {});
  let used = false;
  const server = createServer(async (request, response) => {
    // Resolves once the answer has left, so closing cannot cut it off.
    const send = (status, title, text) =>
      new Promise((resolve) => {
        // A tab closed while the code was redeemed: nobody is left to answer.
        if (response.destroyed) return resolve();
        response.once("close", resolve);
        response.writeHead(status, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
          connection: "close",
        });
        response.end(page(title, text));
      });
    const url = URL.parse(request.url, "http://127.0.0.1");
    const code = url?.searchParams.get("code") ?? "";
    if (
      !url ||
      request.method !== "GET" ||
      url.pathname !== "/callback" ||
      !same(url.searchParams.get("state") ?? "", state) ||
      !CODE.test(code)
    ) {
      return send(404, "Nincs itt semmi", "Ez a cím nem érvényes.");
    }
    if (used) {
      return send(410, "Már felhasználva", "Ezt a lapot bezárhatod.");
    }
    used = true;
    try {
      const value = await redeem(code);
      await send(
        200,
        "Az Ego Browser össze van kötve",
        "Ezt a lapot bezárhatod. Az ügynököd már a te Haszno-fiókodat használja az Ego ablakában.",
      );
      settle.resolve(value);
    } catch (error) {
      await send(
        502,
        "Nem sikerült összekötni",
        "Indítsd újra a parancsot a terminálban: ego-browser connect haszno",
      );
      settle.reject(error);
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const timer = setTimeout(
    () => settle.reject(new Error("no confirmation arrived in time")),
    timeoutMs,
  );
  const close = () => {
    clearTimeout(timer);
    server.close();
  };
  return { port: server.address().port, result, close };
}

/** Open a page of `origin` inside the agent browser and evaluate in it. */
async function openOriginPage(cdp, origin) {
  // A small same-origin document: the app itself would start its own requests.
  const { targetId } = await cdp.call("Target.createTarget", {
    url: `${origin}/robots.txt`,
    background: true,
  });
  const close = () =>
    cdp.call("Target.closeTarget", { targetId }).catch(() => {});
  try {
    const { sessionId } = await cdp.call("Target.attachToTarget", {
      targetId,
      flatten: true,
    });
    const evaluate = async (expression) => {
      const { result, exceptionDetails } = await cdp.call(
        "Runtime.evaluate",
        { expression, awaitPromise: true, returnByValue: true },
        sessionId,
      );
      if (exceptionDetails) {
        throw new Error("the Haszno page in the agent browser did not answer");
      }
      return result.value;
    };
    const ready = `location.origin === ${JSON.stringify(origin)} && document.readyState === "complete"`;
    const deadline = Date.now() + 20_000;
    while (!(await evaluate(ready).catch(() => false))) {
      if (Date.now() > deadline) throw new Error(`cannot open ${origin}`);
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    return { evaluate, close };
  } catch (error) {
    await close();
    throw error;
  }
}

const WHO = `fetch("/api/auth/me", { credentials: "same-origin", cache: "no-store" })
  .then((r) => (r.ok ? r.json() : null))
  .then((u) => (u?.email ? { email: u.email, shop: u.shopName ?? null } : null))`;

const redeemExpression = (code, verifier) =>
  `fetch("/api/auth/session-handoff/app/exchange", {
  method: "POST", credentials: "same-origin",
  headers: { "content-type": "application/json" },
  body: ${JSON.stringify(JSON.stringify({ code, verifier }))},
}).then((r) => r.status)`;

export async function connectHaszno({
  cdp,
  openUrl,
  origin = HASZNO_ORIGIN,
  switchAccount = false,
  timeoutMs,
  log = () => {},
}) {
  const tab = await openOriginPage(cdp, origin);
  let listener;
  try {
    const current = await tab.evaluate(WHO);
    if (current && !switchAccount) return { ...current, already: true };
    const login = createLoginRequest();
    listener = await listenForCode({
      state: login.state,
      timeoutMs,
      redeem: async (code) => {
        const status = await tab.evaluate(
          redeemExpression(code, login.verifier),
        );
        if (status !== 200) {
          throw new Error(`Haszno refused the sign-in (HTTP ${status})`);
        }
        const account = await tab.evaluate(WHO);
        if (!account) throw new Error("the sign-in did not take effect");
        return account;
      },
    });
    const url = confirmationUrl(origin, login, listener.port);
    log(`Confirm the account in your own browser:\n  ${url}\n`);
    await openUrl(url);
    return { ...(await listener.result), already: false };
  } finally {
    listener?.close();
    await tab.close();
  }
}
