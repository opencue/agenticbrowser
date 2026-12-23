/**
 * One-line "did you mean" answers for wrong ego-browser calls. Suggests only,
 * never runs anything. Commands and flags are read from the CLI's usage text.
 */
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { IS_WINDOWS } from "./platform.mjs";

// A near miss must not talk a caller into one of these.
const DESTRUCTIVE = new Set([
  "--stop",
  "--cleanup-session",
  "--prune-spaces",
  "--import-chrome-profile",
]);
const SECRET_NAME =
  "(?:token|secret|passw(?:or)?d|passwd|pwd|api[-_]?key|apikey|authorization|cookie|session|signature|sig|auth|key|code)";

/** Command -> the flags its usage line shows in [brackets]. */
export function usageCommands(usage) {
  const commands = new Map([["--help", []]]);
  const lines = usage.replace(/<<'JS'[\s\S]*?^ {2}JS$/m, "").split("\n");
  for (const line of lines) {
    const match = /^ {2}(?:ego-browser )?(--[\w-]+|[a-z]+)\b(.*)$/.exec(line);
    if (!match) continue;
    const flags = [...match[2].matchAll(/\[(--[\w-]+)/g)].map((m) => m[1]);
    commands.set(match[1], [...(commands.get(match[1]) ?? []), ...flags]);
  }
  return commands;
}

/** Edit distance where swapping two neighbours counts as one edit. */
function distance(a, b) {
  const rows = [Array.from({ length: b.length + 1 }, (_, j) => j)];
  for (let i = 1; i <= a.length; i += 1) {
    rows[i] = [i];
    for (let j = 1; j <= b.length; j += 1) {
      rows[i][j] = Math.min(
        rows[i - 1][j] + 1,
        rows[i][j - 1] + 1,
        rows[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      if (a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        rows[i][j] = Math.min(rows[i][j], rows[i - 2][j - 2] + 1);
      }
    }
  }
  return rows[a.length][b.length];
}

const bare = (word) =>
  word.replace(/^-+/, "").replaceAll("_", "-").toLowerCase();

/** The one clearly closest candidate, or null. */
export function closest(word, candidates) {
  const typed = bare(word);
  if (typed.length < 2) return null;
  const scored = [];
  for (const candidate of new Set(candidates)) {
    const name = bare(candidate);
    const d = distance(typed, name);
    if (d > (name.length <= 4 ? 1 : 2) || d >= typed.length) continue;
    const swapped = [...typed].sort().join() === [...name].sort().join();
    if (
      DESTRUCTIVE.has(candidate) &&
      d > 0 &&
      !(d === 1 && (swapped || name.length >= 8))
    ) {
      continue;
    }
    scored.push({ candidate, d });
  }
  scored.sort((a, b) => a.d - b.d);
  if (!scored.length || scored[1]?.d === scored[0].d) return null;
  return scored[0].candidate;
}

/** Hide credentials before a caller's own argument is printed back. */
export function redact(text) {
  return text
    .replace(/(\/\/)[^/\s'"@]+@/g, "$1***@")
    .replace(/\b(Bearer|Basic)\s+[\w.~+/=-]+/gi, "$1 ***")
    .replace(
      /\b(?:sk|pk|ghp|gho|ghs|github_pat|xox[abp])[-_][\w-]{8,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+/g,
      "***",
    )
    .replace(
      new RegExp(
        `([\\w-]*${SECRET_NAME}[\\w-]*["']?\\s*[=:]\\s*)(["'])(?:(?!\\2).)*\\2`,
        "gi",
      ),
      "$1$2***$2",
    )
    .replace(
      new RegExp(`([\\w-]*${SECRET_NAME}[\\w-]*=)[^&\\s'"#;]+`, "gi"),
      "$1***",
    );
}

function quote(arg, windows) {
  if (/^[\w./:=@,+*-]+$/.test(arg)) return arg;
  return windows
    ? `"${arg.replaceAll('"', '\\"')}"`
    : `'${arg.replaceAll("'", `'\\''`)}'`;
}

// A script can hold any secret in any form, so its text is never printed back.
const SCRIPT = "<your script>";

function command(args, windows) {
  const secretName = new RegExp(`^-.*${SECRET_NAME}`, "i");
  // The port's own flag; "session" in any other one can name a credential.
  const secret = (flag) =>
    flag !== "--cleanup-session" && secretName.test(flag);
  // Everything after -e can be a piece of a badly quoted script.
  const script = args.indexOf("-e");
  const typed =
    script < 0
      ? args
      : [
          ...args.slice(0, script + 1),
          SCRIPT,
          ...args.slice(script + 1).filter((arg) => arg === "--headless"),
        ];
  const shown = typed.map((arg, i) => {
    if (arg === SCRIPT) return arg;
    if (secret((typed[i - 1] ?? "").split("=")[0])) return "***";
    const [name, value] = arg.split(/=(.*)/s);
    return value && secret(name) ? `${name}=***` : redact(arg);
  });
  return ["ego-browser", ...shown.map((arg) => quote(arg, windows))].join(" ");
}

/** The way to pass `lines` of script: a heredoc, or -e where there is none. */
function scriptForm(lines, windows, flags = []) {
  const head = ["ego-browser nodejs", ...flags].join(" ");
  return windows
    ? `${head} -e "${lines.join("; ")}"`
    : `${head} <<'EOF'\n${lines.join("\n")}\nEOF`;
}

const EXAMPLE = [
  "const task = await taskSpace('demo')",
  "const page = task.page('p1')",
];

export function emptyScriptHint({ windows = IS_WINDOWS, flags = [] }) {
  const lines = [
    ...EXAMPLE,
    "await page.goto('https://example.com')",
    "console.log(await page.snapshot())",
  ];
  return `WARNING! No script to run. Pass it like this:\n${scriptForm(lines, windows, flags)}\n`;
}

function isFile(path) {
  return existsSync(path) && statSync(path).isFile();
}

/**
 * What to say about `args` that are neither a port command nor a script form.
 * `headless` says the caller also passed --headless.
 */
export function wrongCallHint(
  args,
  { usage, headless = false, windows = IS_WINDOWS, cwd = process.cwd() },
) {
  const commands = usageCommands(usage);
  const flags = headless ? ["--headless"] : [];
  const say = (problem, fix) => `WARNING! ${problem} Use \`${fix}\` instead.\n`;
  const show = (problem, form) => `WARNING! ${problem} Use:\n${form}\n`;
  const [first, ...others] = args;

  const url = args.find((arg) =>
    /^(https?|file):\/\/|^about:blank$/i.test(arg),
  );
  if (url && first !== "-e") {
    // %-encoded so it cannot end the JS string or expand in a Windows shell.
    const safe = redact(url).replace(
      /['"`$\\\s]/g,
      (c) => `%${c.charCodeAt(0).toString(16).padStart(2, "0")}`,
    );
    const lines = [
      ...EXAMPLE,
      `await page.goto('${safe}')`,
      "console.log(await page.snapshot())",
    ];
    return show(
      "A URL is not an argument; open it from a script.",
      scriptForm(lines, windows, flags),
    );
  }

  const file = args.find(
    (arg) => /\.[cm]?[jt]s$/i.test(arg) || isFile(resolve(cwd, arg)),
  );
  const [name, value] = first.split(/=(.*)/s);
  const sdkPath = closest(name, ["--sdk-path"]);
  if (sdkPath && value) {
    return say(
      "`--sdk-path` takes its file as a separate argument.",
      command([sdkPath, value, ...flags, ...others], windows),
    );
  }
  if (file && first !== "-e" && !sdkPath) {
    // PowerShell has no `<`; an import works in every Windows shell.
    const fix = windows
      ? `${["ego-browser nodejs", ...flags].join(" ")} -e "await import('${pathToFileURL(resolve(cwd, file)).href.replaceAll("'", "%27")}')"`
      : `${command(["nodejs", ...flags], windows)} < ${quote(redact(file), windows)}`;
    return say("A script file is not an argument.", fix);
  }

  if (first === "-e") {
    if (args.length === 1) {
      return say(
        "`-e` needs the script.",
        `${["ego-browser nodejs", ...flags].join(" ")} -e "console.log(await listTaskSpaces())"`,
      );
    }
    const extra = others.slice(1);
    const fixed = extra.map((arg) => closest(arg, ["--headless"]));
    if (fixed.every(Boolean)) {
      return say(
        `Unknown option \`${redact(extra[0])}\`.`,
        command(["nodejs", "-e", others[0], ...fixed], windows),
      );
    }
    const option = extra.find((arg) => /^--[a-z]/i.test(arg));
    if (option) {
      return `WARNING! Unknown option \`${redact(option.split("=")[0])}\`. Only \`--headless\` can be combined with \`-e\`.\n`;
    }
    return say(
      "`-e` takes the script as one argument, in quotes.",
      command(["nodejs", "-e", SCRIPT, ...flags], windows),
    );
  }

  // Code passed without -e may hold secrets too, so it is never printed back.
  if (!args.includes("-e") && args.some((arg) => /[;()]/.test(arg))) {
    return say(
      "A script argument needs `-e` before it.",
      command(["nodejs", "-e", SCRIPT, ...flags], windows),
    );
  }

  const shown = redact(first.split("=")[0]);
  const kind = first.startsWith("-") ? "option" : "command";
  const match = closest(first, [
    ...commands.keys(),
    "nodejs",
    "--sdk-path",
    "--headless",
  ]);
  if (match === "nodejs" || match === "--headless") {
    const extra = match === "--headless" ? ["--headless"] : flags;
    const problem = `Unknown ${kind} \`${shown}\`.`;
    const remaining = others.filter((arg) => arg !== "nodejs");
    if (!remaining.length) {
      return show(problem, scriptForm([SCRIPT], windows, [...new Set(extra)]));
    }
    return say(problem, command(["nodejs", ...extra, ...remaining], windows));
  }
  if (match) {
    // `skill` takes nothing else, so extra words are dropped from the fix.
    const rest = match === "skill" ? [] : others;
    const problem =
      match === first
        ? `\`${shown}\` cannot be used this way.`
        : `Unknown ${kind} \`${shown}\`.`;
    return say(
      problem,
      command(
        [match, ...rest, ...(match === "--sdk-path" ? flags : [])],
        windows,
      ),
    );
  }
  const names = ["nodejs", ...commands.keys()];
  return `WARNING! Unknown ${kind} \`${shown}\`. Valid: ${[...new Set(names)].join(", ")}. See \`ego-browser --help\`.\n`;
}

/** A flag `--doctor` and friends would silently ignore. Empty when all are known. */
export function ignoredFlagHint(argv, { usage, windows = IS_WINDOWS }) {
  const [name, ...args] = argv;
  const flags = usageCommands(usage).get(name) ?? [];
  if (!flags.length) return "";
  const known = [
    ...flags,
    "--headless",
    ...(name === "--doctor" ? ["-j"] : []),
  ];
  const unknown = args.find((arg) => !known.includes(arg));
  if (unknown === undefined) return "";
  const match = closest(unknown, flags);
  const problem = `WARNING! \`${redact(unknown.split("=")[0])}\` is not an option of \`${name}\` and is ignored.`;
  if (!match) return `${problem} Valid: ${flags.join(", ")}.\n`;
  const fixed = args.map((arg) => (arg === unknown ? match : arg));
  return `${problem} Use \`${command([name, ...fixed], windows)}\` instead.\n`;
}
