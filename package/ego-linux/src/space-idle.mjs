import { AsyncLocalStorage } from "node:async_hooks";

// The shared SDK accepts only profileId and calls the host's handoff with
// no arguments. Carry the port option through those calls, scoped to this
// async operation even when two factories run concurrently.
const minutes = new AsyncLocalStorage();
export const currentCloseMinutes = () => minutes.getStore();

export function closeMinutes(value) {
  if (value !== undefined && (!Number.isFinite(value) || value <= 0)) {
    throw new TypeError("closeAfterMinutes must be a positive number");
  }
  return value;
}

const extended = new WeakSet();
export function wrapSpaceFactory(factory, create) {
  return async (...args) => {
    let duration;
    if (create && args[1]?.closeAfterMinutes !== undefined) {
      const { closeAfterMinutes, ...options } = args[1];
      duration = closeMinutes(closeAfterMinutes);
      args[1] = options;
    }
    const task = await minutes.run(duration, () => factory(...args));
    const proto = Object.getPrototypeOf(task);
    if (proto && !extended.has(proto) && typeof proto.handOff === "function") {
      const handOff = proto.handOff;
      proto.handOff = function (options) {
        return minutes.run(closeMinutes(options?.closeAfterMinutes), () =>
          handOff.call(this),
        );
      };
      extended.add(proto);
    }
    return task;
  };
}

// Runs in Chrome. Listeners survive the CLI disconnecting. A navigation
// replaces them, so count the new document itself as activity. Return only
// timestamps and booleans, never the contents of a field.
// `late`: a sweep looks. A document it sees for the first time may already hold
// what a person typed, in a field that mirrors it into defaultValue.
export function pageActivity(doc = document, late = false) {
  const win = doc.defaultView;
  const key = Symbol.for("ego.linux.spaceActivity");
  const first = !win[key];
  if (first) {
    const state = { at: Date.now(), edited: new WeakSet() };
    win[key] = state;
    const touch = (event) => {
      state.at = Date.now();
      // Controlled inputs may mirror edits into defaultValue.
      if (event?.type === "input") {
        // In a shadow root event.target is the host, not the field.
        state.edited.add(event.composedPath?.()[0] ?? event.target);
      }
    };
    for (const event of [
      "click",
      "keydown",
      "wheel",
      "touchstart",
      "input",
      "visibilitychange",
    ]) {
      win.addEventListener(event, touch, true);
    }
  }
  const result = {
    at: win[key].at,
    visible: doc.visibilityState === "visible",
    busy: false,
  };
  function inspect(root) {
    for (const el of root.querySelectorAll("*")) {
      if (el.shadowRoot) inspect(el.shadowRoot);
      if (
        first &&
        late &&
        el.value &&
        el.matches(
          "textarea,input:is(:not([type]),[type=text],[type=email],[type=tel],[type=url],[type=number],[type=search],[type=password],[type=date],[type=time],[type=datetime-local])",
        )
      ) {
        win[key].edited.add(el);
      }
      if (
        win[key].edited.has(el) &&
        el.matches("textarea,input,select,[contenteditable]")
      ) {
        result.busy = true;
      }
      if (el.matches("iframe,frame")) {
        // Cross-origin or loading frame: cannot rule out edits or playback.
        if (!el.contentDocument) result.busy = true;
        else {
          const child = pageActivity(el.contentDocument, late);
          result.at = Math.max(result.at, child.at);
          result.busy ||= child.busy;
        }
      } else if (el.matches("audio,video")) {
        result.busy ||= !el.paused && !el.ended;
      } else if (el.matches("input[type=checkbox],input[type=radio]")) {
        result.busy ||= el.checked !== el.defaultChecked;
      } else if (el.matches("input:not([type=hidden]),textarea")) {
        result.busy ||= el.value !== el.defaultValue;
      } else if (el.matches("select")) {
        const options = [...el.options];
        const fallback =
          !el.multiple && !options.some((o) => o.defaultSelected);
        result.busy ||= options.some(
          (o, i) => o.selected !== (fallback ? i === 0 : o.defaultSelected),
        );
      } else if (el.isContentEditable && el.textContent.trim()) {
        result.busy = true;
      }
    }
  }
  inspect(doc);
  return result;
}
