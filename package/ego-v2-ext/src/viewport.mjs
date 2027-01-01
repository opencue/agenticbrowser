/** What each page was last given by page.setViewportSize, for page.shots(). */
export const ownViewports = new WeakMap();

/**
 * page.setViewportSize({ width, height }), as in Playwright.
 *
 * In a visible browser the CLI turns a desktop-sized viewport back into the
 * real window size; phone and tablet widths always apply.
 */
export function installViewport(proto, define) {
  define(proto, "setViewportSize", async function (size) {
    const { width, height } = size ?? {};
    if (![width, height].every((side) => Number.isInteger(side) && side > 0)) {
      throw new TypeError(
        "page.setViewportSize expects { width, height } in whole pixels",
      );
    }
    const viewport = { width, height, deviceScaleFactor: 0, mobile: false };
    await this.cdp("Emulation.setDeviceMetricsOverride", viewport);
    ownViewports.set(this, viewport);
  });
}
