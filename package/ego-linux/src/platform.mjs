import { spawn, spawnSync } from "node:child_process";
import { access, readFile, readdir, readlink, rm } from "node:fs/promises";
import { constants, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path, { basename, join } from "node:path";

/**
 * The one place that knows what operating system this is running on.
 *
 * Everything else in this package speaks CDP, HTTP on loopback, or plain
 * `node:fs` — all of which behave the same everywhere. Only five things do not,
 * and they all live here:
 *
 *   1. where per-user data and runtime state belong,
 *   2. where a Chromium binary and a stock browser profile are found,
 *   3. how to read another process's argv and ancestry,
 *   4. how to ask a process to stop,
 *   5. what Chrome leaves behind to guard a profile against a second launch.
 *
 * Adding a platform means adding a branch to each of those, and nothing else.
 * `test/platform-isolation.test.mjs` enforces that: it fails the build if a
 * `/proc` read, a `which` call, an XDG variable or a POSIX signal reappears
 * anywhere outside this file.
 *
 * The platform and the environment are parameters rather than globals so the
 * Windows branch can be run — and proven right — from Linux CI. The module's
 * own exports are that factory bound to this machine, so every caller outside
 * the tests just imports the function it wants.
 */

const HOME = homedir();

/**
 * Keep headed agent Chrome activatable without allowing autonomous launches to
 * steal focus. Native Wayland requires a fresh compositor activation token;
 * short-lived agent processes do not own one, while XWayland lets the explicit
 * presentation gate activate the exact managed-browser PID.
 */
export function browserDisplayFlags({
  headless = false,
  env = process.env,
  platform = process.platform,
} = {}) {
  if (headless || platform !== "linux") return [];
  const requested = (env.EGO_LINUX_WINDOW_BACKEND || "").toLowerCase();
  if (requested === "wayland") return ["--ozone-platform=wayland"];
  if (requested === "x11") return ["--ozone-platform=x11"];
  if (
    (env.XDG_SESSION_TYPE === "wayland" || env.WAYLAND_DISPLAY) &&
    env.DISPLAY
  ) {
    return ["--ozone-platform=x11"];
  }
  return [];
}

/**
 * Keep a page from stepping sideways while the user navigates.
 *
 * A classic scrollbar takes 15px of the page. It is gone while a page is still
 * short and back once it has loaded, so each navigation re-lays the page out
 * 15px narrower and everything centred on it jumps. An overlay scrollbar takes
 * no room: measured on Chrome 148, a page going from short to long goes from
 * 1280px to 1265px with the classic one and stays at 1280px with this one.
 *
 * Linux only: macOS already draws overlay scrollbars, and Windows was not
 * measured. Headless has nobody watching and keeps its widths.
 * EGO_LINUX_OVERLAY_SCROLLBAR=0 brings the classic scrollbar back.
 */
export function steadyScrollbarFlags({
  headless = false,
  env = process.env,
  platform = process.platform,
} = {}) {
  if (headless || platform !== "linux") return [];
  if (env.EGO_LINUX_OVERLAY_SCROLLBAR === "0") return [];
  return ["--enable-features=OverlayScrollbar"];
}

function runCapturedCommand(command, args, { timeoutMs = 2000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    child.stdout.setEncoding("utf8");
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish({ ok: false, stdout, stderr, reason: "timeout" });
    }, timeoutMs);
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      finish({
        ok: false,
        stdout,
        stderr,
        reason: error.code || "spawn-error",
      });
    });
    child.on("close", (code) => {
      finish({ ok: code === 0, stdout, stderr, code });
    });
  });
}

function validWindowId(value) {
  const windowId = String(value ?? "").trim();
  return /^(?:0x[\da-f]+|\d+)$/i.test(windowId) ? windowId : null;
}

/**
 * What /proc/<pid>/cmdline and environ are on Linux: sysctl(KERN_PROCARGS2),
 * reached through the perl every Mac ships. `ps` is no substitute. It joins the
 * arguments with spaces, so a shell or an agent whose text merely mentions our
 * switches would read as a managed browser, and could be terminated as one.
 *
 * Prints "<pid> <hex>" for every process whose block holds the needle; the
 * kernel refuses other people's processes. 202 is __sysctl, {1, 49} the name.
 */
const MAC_PROCESS_ARGS = `
  my ($needle, @pids) = @ARGV;
  @pids = split " ", qx(/bin/ps -axo pid=) unless @pids;
  my $buf = "\\0" x 1048576;
  for my $pid (@pids) {
    next if $pid == $$;
    my $mib = pack("i3", 1, 49, $pid);
    my $size = pack("Q", 1048576);
    next if syscall(202, $mib, 3, $buf, $size, 0, 0) != 0;
    my $block = substr($buf, 0, unpack("Q", $size));
    print "$pid ", unpack("H*", $block), "\\n" if index($block, $needle) >= 0;
  }`;

/** int argc, the executable path, NUL padding, argc arguments, environment. */
export function parseMacProcessArgs(block) {
  if (block.length < 5) return null;
  const argc = block.readInt32LE(0);
  let at = block.indexOf(0, 4);
  while (at >= 0 && at < block.length && block[at] === 0) at += 1;
  if (at < 0) return null;
  const parts = block.toString("utf8", at).split("\0");
  return { argv: parts.slice(0, argc), environment: parts.slice(argc) };
}

async function macProcesses(needle, pids = []) {
  const answer = await runCapturedCommand(
    "/usr/bin/perl",
    ["-e", MAC_PROCESS_ARGS, "--", needle, ...pids.map(String)],
    { timeoutMs: 5000 },
  );
  // Whole lines only: a timeout can cut the last one short.
  const lines = answer.stdout.split("\n").slice(0, -1);
  return lines.flatMap((line) => {
    const [pid, hex] = line.split(" ");
    const parsed = hex && parseMacProcessArgs(Buffer.from(hex, "hex"));
    return parsed ? [{ pid: Number(pid), ...parsed }] : [];
  });
}

/**
 * One question for AppKit, asked through the JavaScript bridge every Mac ships.
 *
 * NSWorkspace and NSRunningApplication need no Accessibility or Automation
 * permission, unlike scripting System Events, so no prompt ever appears.
 */
async function askAppKit(expression, run) {
  const answer = await run("osascript", [
    "-l",
    "JavaScript",
    "-e",
    `ObjC.import("AppKit"); ${expression}`,
  ]);
  return answer.ok ? answer.stdout.trim() : null;
}

/** Bring one application to the front by pid; macOS focuses apps, not windows. */
async function activateMacApp(
  pid,
  run,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  // 3 = all windows, ignoring other apps.
  const answer = await askAppKit(
    `const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${pid}); ` +
      `app.isNil() ? false : app.activateWithOptions(3)`,
    run,
  );
  if (answer !== "true") return false;
  // Since macOS 14 the system may accept the request and still keep the current
  // app in front, so only the frontmost app proves the switch.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const active = await getActiveWindow({ platform: "darwin" }, { run });
    if (active?.pid === pid) return true;
    await sleep(50);
  }
  return false;
}

/** The active X11/XWayland window and its PID, if advertised by the client. */
export async function getActiveWindow(
  { env = process.env, platform = process.platform } = {},
  { run = runCapturedCommand } = {},
) {
  if (platform === "darwin") {
    const pid = Number(
      await askAppKit(
        "$.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier",
        run,
      ),
    );
    // The app is what gets focus back, so its pid also stands in for a window.
    return Number.isInteger(pid) && pid > 0
      ? { windowId: String(pid), pid }
      : null;
  }
  if (platform !== "linux" || !env.DISPLAY) return null;
  const active = await run("xdotool", ["getactivewindow"]);
  const windowId = active.ok ? validWindowId(active.stdout) : null;
  if (!windowId) return null;
  const owner = await run("xdotool", ["getwindowpid", windowId]);
  const pid = owner.ok ? Number(owner.stdout.trim()) : NaN;
  // _NET_WM_PID is optional. We still need the ID to return focus to this
  // window; a missing PID must not look like native Wayland or no window.
  return { windowId, pid: Number.isInteger(pid) && pid > 0 ? pid : null };
}

/**
 * Capture enough desktop state to undo one background focus steal.
 *
 * Native Wayland deliberately does not expose another application's window id.
 * In that case the compositor's previous-window history is the only safe,
 * general restoration target, represented by a marker rather than a guessed id.
 */
export async function captureDesktopFocus(
  { env = process.env, platform = process.platform } = {},
  { run = runCapturedCommand } = {},
) {
  const active = await getActiveWindow({ env, platform }, { run });
  if (active) {
    return {
      kind: platform === "darwin" ? "mac-app" : "x11-window",
      ...active,
    };
  }
  if (
    platform === "linux" &&
    (env.XDG_SESSION_TYPE === "wayland" || env.WAYLAND_DISPLAY)
  ) {
    return { kind: "wayland-history", windowId: null, pid: null };
  }
  return null;
}

/** The X11/XWayland window of the terminal a process runs in, if it says so. */
export async function terminalWindowId(
  pid,
  { platform = process.platform } = {},
) {
  if (platform !== "linux") return null;
  try {
    const env = await readFile(`/proc/${pid}/environ`, "utf8");
    const entry = env.split("\0").find((line) => line.startsWith("WINDOWID="));
    return entry ? validWindowId(entry.slice("WINDOWID=".length)) : null;
  } catch {
    return null;
  }
}

/** Restore one exact X11/XWayland window captured before background work. */
export async function activateWindowById(
  { windowId, env = process.env, platform = process.platform },
  { run = runCapturedCommand } = {},
) {
  if (platform !== "linux" || !env.DISPLAY) return false;
  const exactWindowId = validWindowId(windowId);
  if (!exactWindowId) return false;
  const activation = await run("xdotool", [
    "windowactivate",
    "--sync",
    exactWindowId,
  ]);
  return activation.ok;
}

/** Restore a desktop focus snapshot captured before background work. */
export async function restoreDesktopFocus(
  focus,
  { env = process.env, platform = process.platform, thief } = {},
  { run = runCapturedCommand } = {},
) {
  if (focus?.kind === "mac-app") {
    return platform === "darwin" && activateMacApp(focus.pid, run);
  }
  if (focus?.kind === "x11-window") {
    return activateWindowById(
      { windowId: focus.windowId, env, platform },
      { run },
    );
  }
  if (
    focus?.kind !== "wayland-history" ||
    platform !== "linux" ||
    !(env.XDG_SESSION_TYPE === "wayland" || env.WAYLAND_DISPLAY)
  ) {
    return false;
  }

  // When the thief window has a known X11 window ID, minimize it directly.
  // This is more reliable than a global alt+tab shortcut: it names the exact
  // window, works whether or not a ydotool uinput device is available, and
  // does not depend on compositor focus-follows-pointer ordering.
  if (thief?.windowId && env.DISPLAY) {
    const minimize = await run("xdotool", [
      "windowminimize",
      "--sync",
      String(thief.windowId),
    ]);
    if (minimize.ok) return true;
  }

  // uinput reaches GNOME's global switcher even when the previous application
  // is native Wayland. It is optional; XTest is a useful XWayland fallback on
  // compositors that still honour global shortcuts from the active X11 client.
  const native = await run("ydotool", ["key", "alt+tab"]);
  if (native.ok) return true;
  const xwayland = await run("xdotool", ["key", "--clearmodifiers", "alt+Tab"]);
  return xwayland.ok;
}

/**
 * Activate the visible X11/XWayland window owned by one browser process.
 *
 * Wayland deliberately ignores CDP's Page.bringToFront for application-level
 * focus unless Chromium has a compositor activation token. Agent processes do
 * not have a fresh user-input token, so the managed browser is launched through
 * XWayland and this explicit, user-authorized path activates its exact PID.
 */
export async function activateWindowByClass(
  { wmClass, pid, env = process.env, platform = process.platform },
  {
    run = runCapturedCommand,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = {},
) {
  if (platform === "darwin") return activateMacApp(pid, run, sleep);
  if (platform !== "linux" || !env.DISPLAY) return false;
  if (!wmClass || !Number.isInteger(pid) || pid <= 0) return false;

  const search = await run("xdotool", [
    "search",
    "--onlyvisible",
    "--class",
    wmClass,
  ]);
  if (!search.ok) return false;

  const windowIds = search.stdout
    .split(/\s+/)
    .map((value) => value.trim())
    .filter(Boolean);
  let windowId = null;
  for (const candidate of windowIds) {
    const owner = await run("xdotool", ["getwindowpid", candidate]);
    if (owner.ok && Number(owner.stdout.trim()) === pid) {
      windowId = candidate;
      break;
    }
  }
  if (!windowId) return false;

  const activation = await run("xdotool", ["windowactivate", windowId]);
  if (!activation.ok) return false;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const active = await run("xdotool", ["getactivewindow"]);
    if (active.ok && active.stdout.trim()) {
      const owner = await run("xdotool", [
        "getwindowpid",
        active.stdout.trim(),
      ]);
      if (owner.ok && Number(owner.stdout.trim()) === pid) return true;
    }
    await sleep(50);
  }
  return false;
}

/**
 * Split a Windows command line the way CommandLineToArgvW does, near enough.
 *
 * Only double quotes matter for what reads this: Chrome switches are
 * `--flag=value`, and the one that can contain a space — `--user-data-dir` —
 * arrives quoted whole. Backslash-escaped quotes are not modelled because a
 * profile path never ends in a separator.
 */
export function splitCommandLine(line) {
  const argv = [];
  let current = "";
  let quoted = false;
  let started = false;
  for (const ch of line) {
    if (ch === '"') {
      quoted = !quoted;
      started = true;
      continue;
    }
    if (!quoted && (ch === " " || ch === "\t")) {
      if (started) argv.push(current);
      current = "";
      started = false;
      continue;
    }
    current += ch;
    started = true;
  }
  if (started) argv.push(current);
  return argv;
}

/** Whether a pid is running. Signal 0 tests for existence on Windows too. */
export function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

/** MemAvailable in MiB, or null without /proc/meminfo (Windows, macOS). */
export async function availableMemoryMb() {
  try {
    const meminfo = await readFile("/proc/meminfo", "utf8");
    const match = /^MemAvailable:\s+(\d+)\s+kB/m.exec(meminfo);
    return match ? Math.floor(Number(match[1]) / 1024) : null;
  } catch {
    return null;
  }
}

/**
 * Spawn options for a child that must outlive the process starting it.
 *
 * `windowsHide` is the Windows half of `stdio: "ignore"`: without it every
 * detached child flashes a console window on screen, which for the Spaces
 * daemon means a black rectangle appearing on the user's desktop each time an
 * agent runs a heredoc. It is ignored on POSIX, so there is one shape for both.
 */
export function detachedSpawnOptions(extra = {}) {
  return { detached: true, stdio: "ignore", windowsHide: true, ...extra };
}

const POWERSHELL_ARGS = [
  "-NoProfile",
  "-NonInteractive",
  "-ExecutionPolicy",
  "Bypass",
  "-Command",
];

/** Read a browser version without launching its GUI. */
export async function browserExecutableVersion(
  binary,
  { platform = process.platform, run = runCapturedCommand } = {},
) {
  let command = binary;
  let args = ["--version"];
  if (platform === "win32") {
    const literalPath = binary.replaceAll("'", "''");
    command = "powershell.exe";
    args = [
      ...POWERSHELL_ARGS,
      `$info = (Get-Item -LiteralPath '${literalPath}').VersionInfo; ` +
        `if ($info.ProductVersion) { $info.ProductVersion } else { $info.FileVersion }`,
    ];
  }

  // A cold PowerShell startup can take longer than the POSIX --version probe.
  const result = await run(command, args, {
    timeoutMs: platform === "win32" ? 15_000 : 5_000,
  });
  if (!result.ok) {
    const detail = String(result.stderr || result.reason || "").trim();
    throw new Error(
      `browser version check failed for ${binary}${detail ? `: ${detail}` : ""}`,
    );
  }
  return (
    String(result.stdout || result.stderr)
      .trim()
      .split(/\r?\n/, 1)[0] || "unknown"
  );
}

/**
 * Run a PowerShell script for its effect, and say whether it succeeded.
 *
 * Values the script needs are passed as environment variables rather than
 * interpolated into it: a Windows path is full of backslashes and may contain
 * quotes and spaces, and `$env:NAME` sidesteps every one of those quoting rules
 * at once.
 */
export function runPowerShell(script, { env = {}, timeoutMs = 15000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn("powershell.exe", [...POWERSHELL_ARGS, script], {
      stdio: "ignore",
      windowsHide: true,
      env: { ...process.env, ...env },
    });
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(code === 0);
    });
  });
}

/** Run PowerShell and parse the JSON it prints, or return [] if anything fails. */
function powerShellJson(script, { sync = false, timeoutMs = 6000 } = {}) {
  const parse = (stdout) => {
    // ConvertTo-Json emits a bare object for a single row and nothing at all
    // for none, so neither shape can be assumed to be an array.
    if (!stdout?.trim()) return [];
    try {
      const parsed = JSON.parse(stdout);
      return Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      return [];
    }
  };

  if (sync) {
    const result = spawnSync("powershell.exe", [...POWERSHELL_ARGS, script], {
      encoding: "utf8",
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    });
    return parse(result.stdout);
  }

  return new Promise((resolve) => {
    const child = spawn("powershell.exe", [...POWERSHELL_ARGS, script], {
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    let out = "";
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on("data", (chunk) => {
      out += chunk;
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve([]);
    });
    child.on("close", () => {
      clearTimeout(timer);
      resolve(parse(out));
    });
  });
}

/**
 * Escape a value for use inside a WQL string literal that is itself embedded
 * in a PowerShell double-quoted string.
 *
 * Two layers require escaping:
 *   - PowerShell double-quote metacharacters: backtick (escape char → ``) and
 *     dollar (variable interpolation → `$), which are active even inside the
 *     single-quoted WQL literal because the enclosing PS string is double-quoted.
 *   - WQL string literal metacharacters: backslash (→ \\) and single-quote (→ '').
 *
 * Backtick must be escaped first to avoid double-escaping the backticks we add.
 */
function wqlLiteral(value) {
  return value
    .replace(/`/g, "``")
    .replace(/\$/g, "`$")
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "''");
}

async function exists(target) {
  try {
    await access(target, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Everything that differs between operating systems, for one operating system.
 *
 * @param {object} [options]
 * @param {string} [options.platform] A `process.platform` value.
 * @param {object} [options.env] Read live, so later assignments are seen.
 */
export function createPlatform({
  platform = process.platform,
  env = process.env,
} = {}) {
  const isWindows = platform === "win32";
  const isMac = platform === "darwin";

  /**
   * Path rules for the platform being *described*, not the one running.
   *
   * The conventional locations below — `%LOCALAPPDATA%`, `C:\Program Files` —
   * are Windows facts, and building them with the host's `path.join` would
   * spell them with the host's separator. On Windows this is the same function;
   * off Windows it is what lets the tests check the Windows branch produces
   * real Windows paths.
   *
   * Only path *construction* uses this. Anything that touches the filesystem
   * with a path a caller handed us keeps the plain `join`, because those are
   * real paths on the real machine either way.
   */
  const conventions = isWindows ? path.win32 : path.posix;

  /**
   * The directory name this app owns under the per-user roots.
   *
   * Linux keeps `ego-lite-linux` because that is where every existing install
   * already has its profile and its logins; renaming it would silently orphan
   * them. Windows has no such history, so it gets the name that is true there.
   * macOS gets this port's own name: Citro's native Ego Lite app exists there,
   * and the two must never share a profile.
   */
  const APP_DIR = isWindows
    ? "ego-lite"
    : isMac
      ? "agenticbrowser"
      : "ego-lite-linux";

  const applicationSupport = () =>
    conventions.join(HOME, "Library", "Application Support");

  /** `%LOCALAPPDATA%`, with the documented default when the variable is unset. */
  const localAppData = () =>
    env.LOCALAPPDATA || conventions.join(HOME, "AppData", "Local");

  /**
   * XDG variables win on every platform when they are set.
   *
   * They are the Linux answer, but honouring them on Windows too is what lets a
   * test — or a harness pointing the browser at a scratch tree — redirect state
   * with one assignment, identically on both. Every suite in `test/` relies on
   * that, so this is the reason they run unchanged on Windows.
   */
  function dataRoot() {
    if (env.XDG_DATA_HOME) return env.XDG_DATA_HOME;
    if (isMac) return applicationSupport();
    return isWindows
      ? localAppData()
      : conventions.join(HOME, ".local", "share");
  }

  function stateRoot() {
    if (env.XDG_STATE_HOME) return env.XDG_STATE_HOME;
    if (isMac) return applicationSupport();
    // Windows has no data/state split; both conventionally live under
    // %LOCALAPPDATA%, so the profile and the state files share one directory.
    return isWindows
      ? localAppData()
      : conventions.join(HOME, ".local", "state");
  }

  /**
   * The Start Menu folder a launcher shortcut belongs in, or null off Windows.
   *
   * Roaming, not Local: a Start Menu entry follows the user to another machine
   * on a domain profile, which is where Windows puts every other installed
   * app's shortcut.
   */
  function startMenuProgramsDir() {
    if (!isWindows) return null;
    const roaming = env.APPDATA || conventions.join(HOME, "AppData", "Roaming");
    return conventions.join(
      roaming,
      "Microsoft",
      "Windows",
      "Start Menu",
      "Programs",
    );
  }

  /** Where a stock browser keeps the profile we can import logins from. */
  function stockBrowserProfileDirs() {
    if (isWindows) {
      const local = localAppData();
      return [
        conventions.join(local, "Google", "Chrome", "User Data"),
        conventions.join(local, "Chromium", "User Data"),
        conventions.join(local, "Microsoft", "Edge", "User Data"),
        conventions.join(local, "BraveSoftware", "Brave-Browser", "User Data"),
      ];
    }
    if (isMac) {
      const support = applicationSupport();
      return [
        conventions.join(support, "Google", "Chrome"),
        conventions.join(support, "Chromium"),
        conventions.join(support, "Microsoft Edge"),
        conventions.join(support, "BraveSoftware", "Brave-Browser"),
      ];
    }
    return [
      conventions.join(HOME, ".config", "google-chrome"),
      conventions.join(HOME, ".config", "chromium"),
      conventions.join(HOME, ".config", "microsoft-edge"),
      conventions.join(HOME, ".config", "BraveSoftware", "Brave-Browser"),
    ];
  }

  /**
   * Browser binaries to try, best first.
   *
   * Linux resolves bare names through the PATH; Windows installs browsers at
   * fixed locations and rarely puts them on the PATH at all, so the absolute
   * paths come first there and the bare names are only a backstop for a
   * PATH-registered install.
   */
  function browserBinaryCandidates() {
    const configured = env.EGO_LINUX_CHROME;
    if (isWindows) {
      const local = localAppData();
      const programFiles = env.PROGRAMFILES || "C:\\Program Files";
      const programFilesX86 =
        env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";
      const app = (root, ...vendor) =>
        conventions.join(root, ...vendor, "Application");
      return [
        configured,
        conventions.join(app(programFiles, "Google", "Chrome"), "chrome.exe"),
        conventions.join(
          app(programFilesX86, "Google", "Chrome"),
          "chrome.exe",
        ),
        conventions.join(app(local, "Google", "Chrome"), "chrome.exe"),
        conventions.join(app(local, "Chromium"), "chrome.exe"),
        conventions.join(
          app(programFiles, "BraveSoftware", "Brave-Browser"),
          "brave.exe",
        ),
        conventions.join(
          app(programFilesX86, "Microsoft", "Edge"),
          "msedge.exe",
        ),
        conventions.join(app(programFiles, "Microsoft", "Edge"), "msedge.exe"),
        "chrome",
        "msedge",
      ].filter(Boolean);
    }
    if (isMac) {
      // Apps live in one of two folders and are never on the PATH.
      const names = [
        "Google Chrome",
        "Chromium",
        "Brave Browser",
        "Microsoft Edge",
      ];
      return [
        configured,
        ...names.flatMap((name) =>
          ["/Applications", conventions.join(HOME, "Applications")].map(
            (root) =>
              conventions.join(root, `${name}.app`, "Contents", "MacOS", name),
          ),
        ),
      ].filter(Boolean);
    }
    return [
      configured,
      "google-chrome",
      "google-chrome-stable",
      "chromium",
      "chromium-browser",
      "brave-browser",
      "microsoft-edge",
    ].filter(Boolean);
  }

  /** Resolve a bare command name through the PATH. */
  function lookUpOnPath(name) {
    return new Promise((resolve) => {
      const child = spawn(isWindows ? "where.exe" : "which", [name], {
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      });
      let out = "";
      child.stdout.on("data", (chunk) => {
        out += chunk;
      });
      child.on("error", () => resolve(null));
      child.on("close", (code) => {
        // where.exe prints every match, one per line; the first is the one the
        // shell would have run.
        const [first] = out.split(/\r?\n/);
        resolve(code === 0 && first?.trim() ? first.trim() : null);
      });
    });
  }

  /** The first Chromium we can launch, or a message naming everything tried. */
  async function resolveBrowserBinary() {
    const candidates = browserBinaryCandidates();
    for (const candidate of candidates) {
      if (
        conventions.isAbsolute(candidate) ||
        candidate.includes(conventions.sep) ||
        candidate.includes("/")
      ) {
        if (await exists(candidate)) return candidate;
        continue;
      }
      const found = await lookUpOnPath(candidate);
      if (found) return found;
    }
    throw new Error(
      `no Chrome/Chromium binary found (tried: ${candidates.join(", ")}). ` +
        `Set EGO_LINUX_CHROME to an absolute path.`,
    );
  }

  /**
   * Every process on this machine whose argv contains `contains`, with its argv.
   *
   * `contains` is not an optimisation on Windows, it is the query: WMI can
   * filter on the command line server-side, and asking for all ~300 processes
   * with their command lines instead is both slower and larger. The match is
   * re-checked here either way, because WQL LIKE treats `_` as a wildcard.
   *
   * A process that exits mid-scan is skipped, not an error — that is the normal
   * case for a reaper.
   */
  async function listProcesses({ contains }) {
    if (isWindows) {
      // The query text carries `contains`, so PowerShell's own command line
      // matches it and WMI hands back the process asking the question. $PID is
      // that process, and excluding it is the whole fix; filtering by name
      // afterwards would also drop a browser someone launched from a script.
      const rows = await powerShellJson(
        `@(Get-CimInstance Win32_Process -Filter "CommandLine LIKE '%${wqlLiteral(
          contains,
        )}%'" | Where-Object { $_.ProcessId -ne $PID }` +
          ` | Select-Object ProcessId,CommandLine) | ConvertTo-Json -Compress`,
      );
      return rows
        .filter((row) => row?.CommandLine?.includes(contains))
        .map((row) => ({
          pid: Number(row.ProcessId),
          argv: splitCommandLine(row.CommandLine),
        }))
        .filter((entry) => Number.isInteger(entry.pid) && entry.pid > 0);
    }

    if (isMac) {
      return (await macProcesses(contains))
        .filter(({ argv }) => argv.some((arg) => arg.includes(contains)))
        .map(({ pid, argv }) => ({ pid, argv }));
    }

    let entries;
    try {
      entries = await readdir("/proc");
    } catch {
      return []; // no procfs to walk
    }
    // These are small, kernel-backed reads. On busy desktops the async
    // open/read/close queues cost more than reading each entry directly.
    const found = [];
    for (const pid of entries) {
      if (!/^\d+$/.test(pid)) continue;
      try {
        const raw = readFileSync(`/proc/${pid}/cmdline`, "utf8");
        if (raw.includes(contains)) {
          found.push({ pid: Number(pid), argv: raw.split("\0") });
        }
      } catch {
        // Exited under us, or another user's process.
      }
    }
    return found;
  }

  /**
   * Processes carrying one exact environment value, with their argv.
   *
   * On Linux `/proc/<pid>/environ` is the ownership proof: matching argv or a
   * listening port would let one agent stop another person's server. Windows
   * does not expose another process's environment through Win32_Process, so it
   * safely reports no matches rather than weakening that proof.
   */
  async function listProcessesByEnvironment({ names, value }) {
    const wantedNames = Array.isArray(names)
      ? names.filter((name) => typeof name === "string" && name.length > 0)
      : [];
    if (
      isWindows ||
      wantedNames.length === 0 ||
      typeof value !== "string" ||
      !value
    ) {
      return [];
    }
    if (isMac) {
      const wanted = new Set(wantedNames.map((name) => `${name}=${value}`));
      return (await macProcesses(value))
        .filter(({ environment }) => environment.some((e) => wanted.has(e)))
        .map(({ pid, argv }) => ({ pid, argv }));
    }

    let entries;
    try {
      entries = await readdir("/proc");
    } catch {
      return [];
    }
    const expected = new Set(wantedNames.map((name) => `${name}=${value}`));
    const found = await Promise.all(
      entries
        .filter((entry) => /^\d+$/.test(entry))
        .map(async (pid) => {
          let environment;
          try {
            environment = await readFile(`/proc/${pid}/environ`, "utf8");
          } catch {
            return null;
          }
          if (!environment.split("\0").some((entry) => expected.has(entry))) {
            return null;
          }
          let commandLine;
          try {
            commandLine = await readFile(`/proc/${pid}/cmdline`, "utf8");
          } catch {
            return null;
          }
          return {
            pid: Number(pid),
            argv: commandLine.split("\0").filter(Boolean),
          };
        }),
    );
    return found.filter(Boolean);
  }

  /** One process's argv, or null if it is gone or not ours to read. */
  async function processArgv(pid) {
    if (isWindows) {
      const [row] = await powerShellJson(
        `@(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(
          pid,
        )}" | Select-Object CommandLine) | ConvertTo-Json -Compress`,
      );
      return row?.CommandLine ? splitCommandLine(row.CommandLine) : null;
    }
    if (isMac) {
      const [found] = await macProcesses("", [Number(pid)]);
      return found?.argv ?? null;
    }
    try {
      return (await readFile(`/proc/${pid}/cmdline`, "utf8")).split("\0");
    } catch {
      return null;
    }
  }

  /**
   * Process names from this process up to the root, nearest first.
   *
   * Synchronous because its one caller labels the on-screen cursor while
   * building it, and threading a promise through that would put an await in
   * front of every drawn frame. On Windows that means one blocking PowerShell
   * call, so the answer is cached: a process's own ancestry does not change.
   */
  let cachedMacAncestry = null;
  let cachedWindowsAncestry = null;
  let cachedLinuxAncestry = null;

  function processAncestry(limit = 12) {
    if (isWindows) return windowsAncestry(limit);
    if (isMac) return macAncestry(limit);

    // A process's ancestry is constant for its lifetime; cache the full walk
    // and slice to the requested limit, mirroring the Windows branch.
    if (!cachedLinuxAncestry) {
      const names = [];
      let pid = "self";
      for (let depth = 0; depth < 12; depth += 1) {
        let comm;
        let status;
        try {
          comm = readFileSync(`/proc/${pid}/comm`, "utf8").trim();
          status = readFileSync(`/proc/${pid}/status`, "utf8");
        } catch {
          // The process exited under us, or this is not Linux. Either way the
          // walk is over and what we have is what we know.
          break;
        }
        if (comm) names.push(comm);
        const parent = /^PPid:\s*(\d+)/m.exec(status)?.[1];
        if (!parent || parent === "0") break;
        pid = parent;
      }
      cachedLinuxAncestry = names;
    }
    return cachedLinuxAncestry.slice(0, limit);
  }

  function macAncestry(limit) {
    if (!cachedMacAncestry) {
      const listing = spawnSync("ps", ["-axo", "pid=,ppid=,comm="], {
        encoding: "utf8",
        timeout: 5000,
        maxBuffer: 16 * 1024 * 1024,
      });
      const byPid = new Map(
        String(listing.stdout || "")
          .split("\n")
          .map((line) => /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line))
          .filter(Boolean)
          .map(([, pid, parent, command]) => [
            Number(pid),
            { parent: Number(parent), name: basename(command.trim()) },
          ]),
      );
      const names = [];
      let pid = process.pid;
      while (names.length < 12 && byPid.has(pid)) {
        const entry = byPid.get(pid);
        names.push(entry.name);
        pid = entry.parent;
      }
      cachedMacAncestry = names;
    }
    return cachedMacAncestry.slice(0, limit);
  }

  function windowsAncestry(limit) {
    if (!cachedWindowsAncestry) {
      const rows = powerShellJson(
        "@(Get-CimInstance Win32_Process |" +
          " Select-Object ProcessId,ParentProcessId,Name) | ConvertTo-Json -Compress",
        { sync: true, timeoutMs: 8000 },
      );
      const byPid = new Map(
        rows.map((row) => [
          Number(row.ProcessId),
          { name: row.Name, parent: Number(row.ParentProcessId) },
        ]),
      );

      const names = [];
      const seen = new Set();
      let pid = process.pid;
      // Windows reuses pids, so a stale parent link can point back into the
      // chain; `seen` is what stops that becoming an endless walk.
      while (byPid.has(pid) && !seen.has(pid)) {
        seen.add(pid);
        const entry = byPid.get(pid);
        // `claude.exe` is the same harness as Linux's `claude`, and one table
        // matches both, so the extension comes off here.
        if (entry.name) {
          names.push(entry.name.replace(/\.(exe|com|bat|cmd)$/i, ""));
        }
        if (!entry.parent || entry.parent === 0) break;
        pid = entry.parent;
      }
      cachedWindowsAncestry = names;
    }
    return cachedWindowsAncestry.slice(0, limit);
  }

  /**
   * Ask a process to stop, and say whether the request was taken.
   *
   * POSIX gets SIGTERM. Windows has no signal meaning "please exit" for a GUI
   * process reached by pid, so it gets `taskkill /T /F`, which also takes the
   * renderer children with it. Both are recorded by Chrome as an unclean exit,
   * which is exactly why `clearStaleCrashMark()` exists — so the two platforms
   * need no different handling downstream.
   */
  async function terminateProcess(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    if (isWindows) {
      return new Promise((resolve) => {
        const child = spawn("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
        child.on("error", () => resolve(false));
        child.on("close", (code) => resolve(code === 0));
      });
    }
    try {
      process.kill(pid, "SIGTERM");
      return true;
    } catch {
      return false; // already gone, or not ours to signal
    }
  }

  /**
   * The pid holding a profile's single-instance guard, if it can be identified.
   *
   * POSIX Chrome writes `SingletonLock` as a symlink named `<host>-<pid>`, so
   * the owner is readable straight off the filesystem. Windows Chrome guards
   * the profile with a named mutex and a message window instead — nothing on
   * disk names the owner — so the process list answers it: the browser we
   * launched against this profile is the one whose argv carries it.
   */
  async function readSingletonOwner(profileDir, { marker } = {}) {
    if (isWindows) {
      const running = await listProcesses({ contains: marker });
      const owner = running.find(
        (entry) =>
          entry.argv.includes(`--user-data-dir=${profileDir}`) &&
          !entry.argv.some((arg) => arg.startsWith("--type=")),
      );
      return owner?.pid ?? null;
    }

    let target;
    try {
      target = await readlink(join(profileDir, "SingletonLock"));
    } catch {
      return null; // no lock at all
    }
    const pid = Number(target.slice(target.lastIndexOf("-") + 1));
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  }

  /**
   * Remove whatever a dead browser left behind that would block the next
   * launch. Windows keeps its singleton in kernel objects that die with the
   * process, so only LevelDB's `lockfile` is on disk; POSIX has the three
   * Singleton* links.
   */
  async function clearSingletonArtifacts(profileDir) {
    const names = isWindows
      ? ["lockfile"]
      : ["SingletonLock", "SingletonSocket", "SingletonCookie"];
    await Promise.all(
      names.map((name) => rm(join(profileDir, name), { force: true })),
    );
  }

  return {
    IS_WINDOWS: isWindows,
    IS_MAC: isMac,
    APP_DIR,
    dataRoot,
    stateRoot,
    startMenuProgramsDir,
    stockBrowserProfileDirs,
    browserBinaryCandidates,
    resolveBrowserBinary,
    listProcesses,
    listProcessesByEnvironment,
    processArgv,
    processAncestry,
    terminateProcess,
    readSingletonOwner,
    clearSingletonArtifacts,
    // Carried through so a caller holding a platform object needs nothing else.
    splitCommandLine,
    processIsAlive,
    detachedSpawnOptions,
    runPowerShell,
  };
}

/** This machine, which is what every caller outside the tests wants. */
const native = createPlatform();

export const IS_WINDOWS = native.IS_WINDOWS;
export const IS_MAC = native.IS_MAC;
export const APP_DIR = native.APP_DIR;
export const dataRoot = native.dataRoot;
export const stateRoot = native.stateRoot;
export const startMenuProgramsDir = native.startMenuProgramsDir;
export const stockBrowserProfileDirs = native.stockBrowserProfileDirs;
export const browserBinaryCandidates = native.browserBinaryCandidates;
export const resolveBrowserBinary = native.resolveBrowserBinary;
export const listProcesses = native.listProcesses;
export const listProcessesByEnvironment = native.listProcessesByEnvironment;
export const processArgv = native.processArgv;
export const processAncestry = native.processAncestry;
export const terminateProcess = native.terminateProcess;
export const readSingletonOwner = native.readSingletonOwner;
export const clearSingletonArtifacts = native.clearSingletonArtifacts;

/**
 * macOS hands a link to any running instance of the default browser's bundle,
 * and the agent browser is one. Starting the bundle anew reaches the person's
 * own profile instead: Chromium passes the link on when that one already runs.
 */
async function macOpenArgs(url, ask) {
  const app = await askAppKit(
    '$.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL($.NSURL.URLWithString("https://haszno.com/")).path.js',
    ask,
  );
  return /\/(Google Chrome|Chromium|Brave Browser|Microsoft Edge)\.app\/?$/.test(
    app || "",
  )
    ? ["-n", "-a", app, "--args", url]
    : [url];
}

/** The command that shows one desktop notification. */
export function notificationCommand(
  title,
  body,
  { platform = process.platform } = {},
) {
  if (platform === "darwin") {
    // The text travels as arguments, never as script source.
    return [
      "osascript",
      [
        "-e",
        "on run argv",
        "-e",
        "display notification (item 2 of argv) with title (item 1 of argv)",
        "-e",
        "end run",
        title,
        body,
      ],
    ];
  }
  return [
    "notify-send",
    ["--app-name=Ego Lite", "--urgency=critical", title, body],
  ];
}

/**
 * Open a link in the person's own default browser. Not being able to is no
 * error: the caller prints the link as well.
 */
export async function openInDefaultBrowser(
  url,
  { platform = process.platform, run = spawn, ask = runCapturedCommand } = {},
) {
  const [command, args] =
    platform === "win32"
      ? ["rundll32.exe", ["url.dll,FileProtocolHandler", url]]
      : platform === "darwin"
        ? ["open", await macOpenArgs(url, ask)]
        : ["xdg-open", [url]];
  await new Promise((resolve) => {
    const child = run(command, args, detachedSpawnOptions());
    child.once("error", resolve);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

// Linux abstract Unix sockets disappear with the last open descriptor, even
// on SIGKILL. All profiles of one user share the same headless work budget.
export const runQueuePrefix =
  process.platform === "linux" ? `ego-runs-${process.getuid()}-` : null;

export async function activeRunTickets(prefix) {
  const sockets = await readFile("/proc/net/unix", "utf8");
  const tickets = [];
  for (const line of sockets.split("\n")) {
    if (!line.includes("@" + prefix)) continue;
    const name = line.trim().split(/\s+/)[7];
    if (!name?.startsWith("@" + prefix)) continue;
    const ticket = name.slice(prefix.length + 1);
    if (/^\d+$/.test(ticket)) tickets.push(BigInt(ticket));
  }
  return tickets;
}
