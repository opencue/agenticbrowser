import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";

// The chief writes to the shared state; runs in the background browser read it.
import { SHARED_STATE_DIR as STATE_DIR } from "./paths.mjs";
import { writePrivateStateFile } from "./private-state.mjs";

/**
 * `ego-browser team`: one chief agent the owner has appointed (Haszno's BLUE)
 * sees every agent's spaces, pauses or resumes them, and leaves notes.
 *
 * A note reaches the other agent with its own next ego-browser run, on stderr,
 * and shows on its page with the chief's icon. Nothing is typed into a terminal.
 *
 * `grant` works only outside an agent session and prints a key; the commands
 * need that key (EGO_BROWSER_CHIEF_KEY). This keeps agents from appointing
 * themselves by mistake; one that hides its session variables still can, as any
 * process of this user can drive the browser. So a note never claims to come
 * from the user and grants nothing.
 */
const GRANT = "boss.json";
const NOTES = "boss-notes";
const NOTE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const NAME = /^[\p{L}\p{N}][\p{L}\p{N} _-]{0,23}$/u;

const box = (dir, session) =>
  join(
    dir,
    NOTES,
    createHash("sha256").update(session).digest("hex").slice(0, 32),
  );

/** One line of plain text: a note must not draw in the reader's terminal. */
export const plain = (text, limit = 2000) =>
  String(text ?? "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    // invisible and direction-changing characters can hide words
    .replace(/\p{Cf}/gu, "")
    .trim()
    .slice(0, limit);

const digest = (key) => createHash("sha256").update(String(key)).digest("hex");

async function readGrant(dir) {
  try {
    const { name, key } = JSON.parse(await readFile(join(dir, GRANT), "utf8"));
    return typeof name === "string" && NAME.test(name) && key
      ? { name, key }
      : null;
  } catch {
    return null;
  }
}

export const readBoss = async (dir = STATE_DIR) =>
  (await readGrant(dir))?.name ?? null;

export async function grantBoss(name, dir = STATE_DIR) {
  if (!NAME.test(name ?? "")) throw new Error("grant needs a short name");
  const key = randomBytes(24).toString("hex");
  await writePrivateStateFile(
    join(dir, GRANT),
    JSON.stringify({ name, key: digest(key) }),
  );
  return key;
}

export async function revokeBoss(dir = STATE_DIR) {
  await rm(join(dir, GRANT), { force: true });
  await rm(join(dir, NOTES), { recursive: true, force: true });
}

export async function leaveNote(session, from, text, dir = STATE_DIR) {
  const folder = box(dir, session);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await writePrivateStateFile(
    join(folder, `${Date.now()}-${randomUUID()}.json`),
    JSON.stringify({ from, text: plain(text), at: Date.now() }),
  );
}

/** The waiting notes of this session, oldest first; each is handed over once. */
export async function takeNotes(session, dir = STATE_DIR) {
  // A revoked chief's notes are gone; one stat keeps the usual run cheap.
  if (!session || !(await readBoss(dir))) return [];
  const folder = box(dir, session);
  const files = await readdir(folder).catch(() => []);
  const notes = [];
  for (const file of files.sort()) {
    const path = join(folder, file);
    try {
      const note = JSON.parse(await readFile(path, "utf8"));
      await rm(path);
      if (Date.now() - note.at < NOTE_MAX_AGE_MS) notes.push(note);
    } catch {
      // another run of the same session took it
    }
  }
  return notes;
}

const NOTE_START = "[Note from ";
export const noteLine = ({ from, text }) =>
  `${NOTE_START}${plain(from, 24)}, another agent and not your user] ${plain(text)}\n`;

/** The notes at the very start of a run's stderr; the same words later on came from a page. */
export function leadingNotes(stderr) {
  const lines = String(stderr ?? "").split("\n");
  const end = lines.findIndex((line) => !line.startsWith(NOTE_START));
  return lines.slice(0, end < 0 ? lines.length : end).join("\n");
}

/** Runs in the page: a bubble with the chief's icon that leaves by itself. */
export function drawNote(name, text) {
  const id = "ego-boss-note";
  document.getElementById(id)?.remove();
  const host = document.createElement("div");
  host.id = id;
  host.style.cssText =
    "all:initial;position:fixed;z-index:2147483647;left:16px;bottom:16px;max-width:min(420px,calc(100vw - 32px));pointer-events:none";
  const card = document.createElement("div");
  card.style.cssText =
    "display:flex;gap:12px;align-items:flex-start;padding:12px 14px;border-radius:12px;background:#0f172a;color:#f8fafc;font:14px/1.45 system-ui,sans-serif;box-shadow:0 8px 28px rgba(2,6,23,.35)";
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  for (const [key, value] of Object.entries({
    viewBox: "0 0 24 24",
    width: "26",
    height: "26",
    fill: "none",
    stroke: "#60a5fa",
    "stroke-width": "2",
    "stroke-linejoin": "round",
  }))
    svg.setAttribute(key, value);
  svg.style.flex = "none";
  // BLUE's mark: the lead panel and its team, together a B.
  for (const [d, fill] of [
    [
      "M4.5 3h3A1.5 1.5 0 0 1 9 4.5v15A1.5 1.5 0 0 1 7.5 21h-3A1.5 1.5 0 0 1 3 19.5v-15A1.5 1.5 0 0 1 4.5 3z",
      "#60a5fa",
    ],
    ["M13 3h3.5a3.5 3.5 0 0 1 0 7H13z", "none"],
    ["M13 14h4.5a3.5 3.5 0 0 1 0 7H13z", "none"],
  ]) {
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", d);
    path.setAttribute("fill", fill);
    svg.append(path);
  }
  const words = document.createElement("div");
  const who = document.createElement("div");
  who.style.cssText = "font-weight:600;color:#93c5fd";
  who.textContent = name;
  const what = document.createElement("div");
  what.style.cssText = "overflow-wrap:anywhere";
  what.textContent = text;
  words.append(who, what);
  card.append(svg, words);
  host.attachShadow({ mode: "closed" }).append(card);
  document.documentElement.append(host);
  setTimeout(() => host.remove(), 12_000);
}

async function show(cdp, targetId, name, text) {
  let sessionId;
  try {
    ({ sessionId } = await cdp.call("Target.attachToTarget", {
      targetId,
      flatten: true,
    }));
    // Its own world: the page can neither read the note nor change how it is drawn.
    const { frameTree } = await cdp.call("Page.getFrameTree", {}, sessionId);
    const { executionContextId } = await cdp.call(
      "Page.createIsolatedWorld",
      { frameId: frameTree.frame.id, worldName: "ego-boss-note" },
      sessionId,
    );
    await cdp.call(
      "Runtime.evaluate",
      {
        contextId: executionContextId,
        expression: `(${drawNote})(${JSON.stringify(name)},${JSON.stringify(plain(text, 400))})`,
      },
      sessionId,
    );
    return true;
  } catch {
    return false;
  } finally {
    if (sessionId)
      await cdp
        .call("Target.detachFromTarget", { sessionId })
        .catch(() => undefined);
  }
}

export const TEAM_USAGE = `ego-browser team: for the one chief agent the user has appointed

  team list                 every agent's spaces as JSON: page, state, terminal
  team say <id> "<text>"    leave a note for the agent of that space
  team pause <id>           take the space from its agent; the page stays open
  team resume <id>          give it back

  team grant <name>         the user appoints a chief, e.g. BLUE, and gets its key
  team revoke               and dismisses it

The chief's commands need the key in EGO_BROWSER_CHIEF_KEY. grant and revoke are
for the user's own terminal or app, not for an agent.
`;

/** Returns { code, out } for `ego-browser team …`. `connect` opens the shim only when a browser already runs. */
export async function runTeam(
  args,
  { connect, dir = STATE_DIR, session = null, key = "" },
) {
  const [command, first, ...more] = args;
  const say = (value) => ({ code: 0, out: `${JSON.stringify(value)}\n` });
  const appoints =
    (command === "grant" && first && !more.length) ||
    (command === "revoke" && first === undefined);
  if (appoints && session)
    return {
      code: 1,
      err: "only the user can appoint or dismiss a chief agent; ask them\n",
    };
  if (command === "grant" && appoints)
    return say({ boss: first, key: await grantBoss(first, dir) });
  if (command === "revoke" && appoints) {
    await revokeBoss(dir);
    return say({ boss: null });
  }
  const needsId = ["say", "pause", "resume"].includes(command);
  const text = plain(more.join(" "));
  if (
    !(command === "list" && first === undefined) &&
    !(needsId && /^\d+$/.test(first ?? "") && (command !== "say" || text))
  )
    return { code: 2, err: TEAM_USAGE };
  const grant = await readGrant(dir);
  if (!grant || digest(key) !== grant.key)
    return {
      code: 1,
      err: "you are not the chief agent; only the user can appoint one\n",
    };
  const boss = grant.name;
  const shim = await connect();
  if (!shim)
    return command === "list"
      ? say({ boss, spaces: [] })
      : { code: 1, err: "the agent browser is not running\n" };
  try {
    const { taskSpaces = [] } = await shim.ego.listTaskSpaces();
    const { targetInfos = [] } = await shim.cdp.call("Target.getTargets");
    const pages = new Map(targetInfos.map((page) => [page.targetId, page]));
    const lead = (space) =>
      [space.activeTargetId, ...(space.targetIds || [])]
        .map((id) => pages.get(id))
        .find(Boolean);
    if (command === "list")
      return say({
        boss,
        spaces: taskSpaces.map((space) => ({
          id: space.id,
          name: plain(space.name, 80),
          // "agent" works in it; anything else means its user has it.
          ownership: space.ownership,
          pausedByChief: space.pausedBy === "team",
          profile: space.profile || null,
          pane: space.pane || null,
          title: plain(lead(space)?.title, 200),
          url: lead(space)?.url || "",
        })),
      });
    const space = taskSpaces.find(({ id }) => id === Number(first));
    if (!space) return { code: 1, err: `there is no space ${first}\n` };
    if (command === "say") {
      if (space.session) await leaveNote(space.session, boss, text, dir);
      // Nothing is drawn over a page its user is working in.
      const page = space.ownership === "agent" ? lead(space) : null;
      const shown = page
        ? await show(shim.cdp, page.targetId, boss, text)
        : false;
      return say({ queued: Boolean(space.session), shown });
    }
    if (command === "pause")
      return (await shim.ego.pauseForTeam(space.id))
        ? say({ paused: space.id })
        : { code: 1, err: "no agent is working in that space\n" };
    return (await shim.ego.resumeForTeam(space.id))
      ? say({ resumed: space.id })
      : { code: 1, err: "you did not pause that space; its user has it\n" };
  } finally {
    shim.close();
  }
}
