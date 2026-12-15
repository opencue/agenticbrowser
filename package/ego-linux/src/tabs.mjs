/**
 * Tab surface: ego.listTabs() and ego.createTab(url).
 *
 * Contract (package/ego-browser-v2/src/driver/nav.ts):
 *   listTabs()    -> { tabs: [{ targetId, title, url, active, index }] }
 *   createTab(url)-> { targetId }
 *
 * `active` matters more than it looks: ensureSession() attaches its CDP session
 * to `tabs.find(t => t.active)`, so getting it wrong points every helper at the
 * wrong page. CDP has no "which tab is focused" query, so the DevTools HTTP
 * endpoint is used instead — it lists targets most-recently-used first, which
 * also tracks tabs the user switches to by hand.
 */

export async function targetIsGone(cdp, targetId) {
  try {
    await cdp.call("Target.getTargetInfo", { targetId }, undefined, {
      timeoutMs: 750,
      retries: 0,
    });
  } catch (error) {
    return error?.message === "No target with given id found";
  }
  return false;
}

export function createTabsApi(
  cdp,
  {
    port,
    getScope,
    shouldAutoFocus = async () => true,
    guardBackground = async (_reason, operation) => operation(),
  },
) {
  async function mruOrder() {
    if (!port) return null;
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`, {
        signal: AbortSignal.timeout(2000),
      });
      if (!response.ok) return null;
      const list = await response.json();
      return list
        .filter((entry) => entry.type === "page")
        .map((entry) => entry.id);
    } catch {
      return null;
    }
  }

  return {
    async listTabs() {
      const { targetInfos = [] } = await cdp.call("Target.getTargets");
      let pages = targetInfos.filter(
        (target) =>
          target.type === "page" && !target.url.startsWith("devtools://"),
      );

      // Scoped to the selected space, the way the native app lists only the
      // selected Space's tabs.
      //
      // This was dropped once, for good reason: membership used to be inferred
      // from which window a tab landed in, and Target.createTarget takes no
      // window id — so every heuristic either hid a tab the harness still held
      // ("switchTab: target not found") or leaked one space's tabs into
      // another's list. Browser-context-backed spaces removed the guesswork:
      // Target.getTargets reports each target's browserContextId, and a tab
      // opened for a space is created in that context, so membership is now a
      // fact rather than an inference.
      //
      // Default shared-profile spaces and restart-adopted spaces have no
      // context, so they fall back to the tracked target ids, which are exact
      // for tabs the shim opened.
      const scope = getScope ? await getScope() : null;
      let scopeFallback = false;
      let verifiedScope = false;
      if (scope) {
        const scoped = pages.filter((target) =>
          scope.browserContextId
            ? target.browserContextId === scope.browserContextId
            : scope.targetIds.has(target.targetId),
        );
        // A newly created space intentionally has no target until its
        // first destination is known. Preserve that empty list so page.goto can
        // create the first visible tab directly at the requested URL. Existing
        // spaces retain the old fallback while a tracked target is momentarily
        // absent during navigation.
        const visibleIds = new Set(scoped.map((target) => target.targetId));
        const missingIds = [...scope.targetIds].filter(
          (id) => !visibleIds.has(id),
        );
        // A tab closed externally may still be tracked until reconciliation.
        // Only a definitive individual lookup can distinguish that from an
        // incomplete bulk list.
        verifiedScope = (
          await Promise.all(missingIds.map((id) => targetIsGone(cdp, id)))
        ).every(Boolean);
        if (scoped.length > 0 || verifiedScope) {
          pages = scoped;
        } else {
          scopeFallback = true;
        }
      }

      const order = await mruOrder();
      if (order) {
        const rank = new Map(order.map((id, index) => [id, index]));
        pages.sort(
          (a, b) =>
            (rank.get(a.targetId) ?? Number.MAX_SAFE_INTEGER) -
            (rank.get(b.targetId) ?? Number.MAX_SAFE_INTEGER),
        );
      }

      // An explicit activation by the harness (switchTab, openOrReuseTab) beats
      // the endpoint's MRU guess, which does not always reflect a programmatic
      // Target.activateTarget — especially headless.
      const hinted = cdp.activeHint?.();
      const activeId =
        hinted && pages.some((target) => target.targetId === hinted)
          ? hinted
          : pages[0]?.targetId;
      return {
        ...(scopeFallback ? { scopeFallback: true } : {}),
        ...(scope ? { verifiedScope } : {}),
        ...(scope?.browserContextId ? { retainLastTab: true } : {}),
        tabs: pages.map((target, index) => ({
          targetId: target.targetId,
          title: target.title || "",
          url: target.url || "",
          ...(typeof target.openerId === "string"
            ? { openerId: target.openerId }
            : {}),
          active: target.targetId === activeId,
          index,
        })),
      };
    },

    // browserContextId places the tab in an opt-in isolated task space; without
    // one the tab lands in the default profile, sharing live login/storage state.
    async createTab(url = "about:blank", browserContextId = undefined) {
      const autoFocus = await shouldAutoFocus();
      const create = () =>
        cdp.call("Target.createTarget", {
          url,
          ...(browserContextId ? { browserContextId } : {}),
          ...(!autoFocus ? { background: true, focus: false } : {}),
        });
      const { targetId } = autoFocus
        ? await create()
        : await guardBackground("create-tab", create);
      if (!targetId)
        throw new Error("Target.createTarget returned no targetId");
      // Selection and visibility are separate. The agent must attach to the tab
      // it just opened even when a person's unrelated tab keeps the foreground.
      cdp.selectTarget?.(targetId);
      // Native integrations may still opt into visible activation. The Linux
      // shim keeps this false during agent work and presents only on Open /
      // handoff, so background tabs never steal an unrelated user view.
      if (autoFocus) {
        await cdp.call("Target.activateTarget", { targetId }).catch(() => {});
      }
      return { targetId };
    },
  };
}
