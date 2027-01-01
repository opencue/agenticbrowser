/**
 * page.goto() carries on when only the page's extras are still loading.
 *
 * By default v2 waits for `load`, and throws after 15 s when an image, a font
 * or a long request holds that event back. The script then stops on a page that
 * was there to read: most navigation timeouts of agents were this one. Once the
 * page's own scripts have run (DOMContentLoaded is over) the call returns and
 * says so on stderr. A caller that names `waitUntil` still gets the error.
 */
const STATE = `({
  url: location.href,
  ready: (performance.getEntriesByType("navigation")[0]?.domContentLoadedEventEnd ?? 0) > 0,
})`;

/** Asked once and briefly; `url` tells whether another navigation came between. */
async function scriptsRan(page, url) {
  try {
    const { result } = await page.cdp(
      "Runtime.evaluate",
      { expression: STATE, returnByValue: true, timeout: 200 },
      { timeout: 500 },
    );
    return result?.value?.ready === true && result.value.url === url;
  } catch {
    return false;
  }
}

/** Only the origin: a login callback carries secrets in the rest of its URL. */
const originOf = (url) =>
  URL.canParse(url) ? new URL(url).origin : "the page";

export function installSlowLoad(
  proto,
  note = (text) => process.stderr.write(text),
) {
  const goto = proto.goto;
  if (typeof goto !== "function") return;
  Object.defineProperty(proto, "goto", {
    value: async function (...args) {
      try {
        return await goto.apply(this, args);
      } catch (error) {
        if (
          args[1]?.waitUntil !== undefined ||
          error?.code !== "EGO_NAVIGATION_TIMEOUT" ||
          !error.committed ||
          error.stopped ||
          // Not read at the deadline: the page does not answer.
          !error.readyState
        ) {
          throw error;
        }
        if (!(await scriptsRan(this, error.url))) throw error;
        note(
          `ego-browser: ${originOf(error.url ?? args[0])} is usable but still loading after ` +
            `${error.timeoutMs} ms; page.goto() carried on. Wait for what you need ` +
            `with page.waitForSelector(), or pass { waitUntil: "load" } to insist.\n`,
        );
        return {};
      }
    },
    writable: true,
    configurable: true,
    enumerable: false,
  });
}
