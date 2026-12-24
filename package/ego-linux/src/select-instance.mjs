/**
 * Decide which browser this process works with. paths.mjs fixes the profile and
 * state directories when it loads, so the CLI imports this before anything else.
 */
import {
  BACKGROUND_FLAG,
  useBackgroundInstance,
  wantsBackgroundInstance,
} from "./instance.mjs";

if (process.argv[2] === BACKGROUND_FLAG) {
  process.argv.splice(2, 1);
  useBackgroundInstance();
} else if (wantsBackgroundInstance(process.argv.slice(2))) {
  useBackgroundInstance();
}
