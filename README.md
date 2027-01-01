<div align="center">

<img src="docs/assets/banner.png" alt="agenticbrowser" width="100%" />

**A browser you share with your AI agents, on Linux, Windows and macOS**

<p>
  <a href="https://github.com/opencue/agenticbrowser/releases/latest"><img src="https://img.shields.io/badge/Download-Linux-000000?style=for-the-badge&logo=linux&logoColor=white" alt="Download for Linux" /></a>
  <a href="https://github.com/opencue/agenticbrowser/releases/latest/download/ego-lite-setup.exe"><img src="https://img.shields.io/badge/Download-Windows-000000?style=for-the-badge&logo=data:image/svg%2Bxml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCI%2BPHBhdGggZmlsbD0iI2ZmZiIgZD0iTTAgMGgxMS4zNzd2MTEuMzcySDB6bTEyLjYyMyAwSDI0djExLjM3MkgxMi42MjN6TTAgMTIuNjIzaDExLjM3N1YyNEgwem0xMi42MjMgMEgyNFYyNEgxMi42MjN6Ii8%2BPC9zdmc%2B" alt="Download for Windows" /></a>
  <a href="https://github.com/opencue/agenticbrowser/releases/latest"><img src="https://img.shields.io/github/v/release/opencue/agenticbrowser?style=for-the-badge&label=Release&color=1E90FF" alt="Latest release" /></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node-%E2%89%A5%2022-3DA639?style=for-the-badge&logo=nodedotjs&logoColor=white" alt="Node 22 or newer" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-3DA639?style=for-the-badge" alt="License MIT" /></a>
</p>

</div>

agenticbrowser is a browser where you and your AI agents work in parallel. Your
agents (Claude Code, Codex, Cursor or your own) run their browser tasks in their
own **task spaces**, owned sets of tabs inside one shared Chromium, signed in
with your real logins, while you keep browsing in yours. And because the agent
writes **one JavaScript block** for the whole task instead of a `navigate` →
look → `click` → look round trip per step, runs finish faster on fewer tokens.

It is a Linux-first port of [ego lite](https://github.com/citrolabs/ego-lite):
the same `ego-browser` skill and harness, driving the stock Chrome, Chromium,
Brave or Edge you already have over the Chrome DevTools Protocol. No custom
browser build. Native Windows 10/11 and macOS are supported too (beta).

> **Renamed from `opencue/ego-lite-linux`.** GitHub redirects the old URLs; update
> your remote when convenient:
> `git remote set-url origin https://github.com/opencue/agenticbrowser.git`.
> On-disk names (profile directory, `.desktop` entry, icon, window class) keep
> `ego-lite-linux` on purpose, so existing installs are not orphaned.

## Quick Start

### 1. Install

Pick whichever fits your flow.

**1.1 Download a release**

<a href="https://github.com/opencue/agenticbrowser/releases/latest/download/ego-lite-setup.exe"><img src="https://img.shields.io/badge/⬇%20Windows-.exe-000000?style=for-the-badge&logo=data:image/svg%2Bxml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCI%2BPHBhdGggZmlsbD0iI2ZmZiIgZD0iTTAgMGgxMS4zNzd2MTEuMzcySDB6bTEyLjYyMyAwSDI0djExLjM3MkgxMi42MjN6TTAgMTIuNjIzaDExLjM3N1YyNEgwem0xMi42MjMgMEgyNFYyNEgxMi42MjN6Ii8%2BPC9zdmc%2B" alt="Download the Windows installer" /></a>
<a href="https://github.com/opencue/agenticbrowser/releases/latest"><img src="https://img.shields.io/badge/⬇%20Linux%20host-.tgz-000000?style=for-the-badge&logo=linux&logoColor=white" alt="Download the Linux host" /></a>
<a href="https://github.com/opencue/agenticbrowser/releases/latest"><img src="https://img.shields.io/badge/⬇%20Windows%20host-.zip-000000?style=for-the-badge&logo=data:image/svg%2Bxml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCI%2BPHBhdGggZmlsbD0iI2ZmZiIgZD0iTTAgMGgxMS4zNzd2MTEuMzcySDB6bTEyLjYyMyAwSDI0djExLjM3MkgxMi42MjN6TTAgMTIuNjIzaDExLjM3N1YyNEgwem0xMi42MjMgMEgyNFYyNEgxMi42MjN6Ii8%2BPC9zdmc%2B" alt="Download the Windows host" /></a>

Every [release](https://github.com/opencue/agenticbrowser/releases/latest) ships:

| Asset                          | What it is                                                                                         |
| ------------------------------ | -------------------------------------------------------------------------------------------------- |
| `ego-lite-setup.exe`           | Windows installer. Bundles Node, puts `ego-browser` on your `PATH`, drives the Edge you already have. |
| `ego-linux-host-<tag>.tgz`     | The Linux host daemon and CLI, built. Needs Node ≥ 22.                                             |
| `ego-windows-host-<tag>.zip`   | The Windows host with the v2 runtime inside, built. Needs Node ≥ 22.                               |
| `ego-browser-<tag>.zip`        | The `ego-browser` harness bundle.                                                                  |
| `*.sha256`, `SHA256SUMS-hosts.txt` | SHA-256 checksums for the installer and the host archives.                                     |

The Windows installer is not code-signed, so SmartScreen asks once: choose
**More info → Run anyway**.

**1.2 Add the skill with npx**

Install just the `ego-browser` skill:

```bash
npx skills add opencue/agenticbrowser
```

The first time your agent runs a browser task, the skill walks it through
installing the runtime.

**1.3 Let your agent set it up**

Paste this into your agent:

```
Set up agenticbrowser for me: https://github.com/opencue/agenticbrowser

Read `skills/ego-browser/references/install.md` and follow the steps for my operating system.
```

**1.4 From a checkout**

`git clone` and one installer script; see [Install](#install) below.

### 2. Try your first task

Bring your logins across once, then ask your agent in plain language:

```bash
ego-browser --import-chrome-profile
```

```
ego-browser follow @someone on x.com for me
```

The agent picks up the `ego-browser` skill, opens the page in its own task
space, reads a snapshot (the page turned into structured text), acts on the
page, and reports back, all while your own tabs stay untouched. The browser,
its profile and the task-space state all run locally; nothing is hosted.

## Highlights

| Feature                                   | What it does                                                                                                                                                                                       |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Code-based, not CLI-based**             | The browser is exposed as JavaScript functions the agent calls directly. It composes a multi-step task into one block instead of a "run a command, look, run another" loop: fewer tool calls, fewer tokens. |
| **Stock Chromium, no custom build**       | Drives the Chrome, Chromium, Brave or Edge you already have, over the Chrome DevTools Protocol.                                                                                                    |
| **Your logins carry over**                | Import your Chrome profile once, and agents land on pages already signed in.                                                                                                                      |
| **Parallel, owned task spaces**           | Each task gets its own tabs and an owner, so agents don't collide, and you can hand a space over or take it back halfway through.                                                                |
| **Any agent, CLI or MCP**                 | A heredoc CLI for agents with a shell, and one MCP server for browser automation and web search.                                                                                                  |
| **Upstream v2 runtime, extended**        | Upstream's `taskSpace` / `task.page` API, plus the port's locators, fast observe/act loop, debug dumps and user-action requests. |
| **Linux, Windows and macOS**              | Linux first (X11 and Wayland), plus native Windows 10/11 without WSL, and macOS.                                                                                                                              |

## agenticbrowser vs existing products

Most tools can automate a browser. The real questions are what browser the agent
gets, whether you can keep working at the same time, and whether the tool is
built for the agent you already use or a built-in one.

| Feature                          | agenticbrowser | Browser extensions<br><sub>Claude/Codex in Chrome</sub> | Built-in browsers<br><sub>Claude/ChatGPT built-in browser</sub> | Cloud browsers<br><sub>Browserbase/Browser Use</sub> | Browser CLIs<br><sub>playwright-cli/Browser Harness</sub> | AI browsers<br><sub>Comet/Dia</sub> |
| -------------------------------- | :------------: | :-----------------------------------------------------: | :-------------------------------------------------------------: | :--------------------------------------------------: | :-------------------------------------------------------: | :---------------------------------: |
| Works with any AI agent          |       ✓        |                            —                            |                                —                                |                          ✓                           |                             ✓                             |                  —                  |
| Uses your browser logins         |       ✓        |                            ✓                            |                                —                                |                          —                           |                             —                             |                  ✓                  |
| Works across your whole computer |       ✓        |                            —                            |                                ✓                                |                          —                           |                             ✓                             |                  —                  |
| Doesn't hijack your browser      |       ✓        |                            —                            |                                ✓                                |                          ✓                           |                             —                             |                  —                  |
| Parallel multitasking            |       ✓        |                            —                            |                                —                                |                          ✓                           |                             —                             |                  —                  |
| Runs large scraping jobs         |       ✓        |                            —                            |                                —                                |                          ✓                           |                             ✓                             |                  —                  |
| Works as your daily browser      |       —        |                            ✓                            |                                —                                |                          —                           |                             —                             |                  ✓                  |
| Runs on Linux                    |       ✓        |                            ✓                            |                                —                                |                          ✓                           |                             ✓                             |                  —                  |
| Free and open source             |       ✓        |                            —                            |                                —                                |                          —                           |                             ✓                             |                  —                  |
| Data stored locally              |       ✓        |                            ✓                            |                                ✓                                |                          —                           |                             ✓                             |                  —                  |
| Reusable site skills             |       ✓        |                            —                            |                                —                                |                          —                           |                             —                             |                  —                  |

The competitor columns follow [upstream's comparison](https://github.com/citrolabs/ego-lite#ego-lite-vs-existing-products).
agenticbrowser drives a separate agent profile, so it sits beside your daily
browser rather than replacing it, and its reusable site skills ship today in
[`skills/ego-browser/learnings`](skills/ego-browser/learnings).

### External integrations

| Repository | Status | What it adds |
| ---------- | ------ | ------------ |
| [Sharp Search](https://github.com/Belluxx/sharp-search) | Available (optional) | Web search via `ego_browser_search` on the same MCP server as browser automation, with Docker running the search backend on demand. See [MCP setup](#mcp-host-integration). |
| [Orca](https://github.com/stablyai/orca) | Available (optional) | Snapshot, click, and fill on a specific worktree and tab in Orca's built-in browser, through the same MCP server. See [Orca setup](#orca-browser). |

---

## Requirements

|             |                                                                                                                         |
| ----------- | ----------------------------------------------------------------------------------------------------------------------- |
| **OS**      | Linux (primary), or native Windows 10/11 (beta). WSL is not required.                                                   |
| **Node**    | 22 or newer for checkout installs; the packaged Windows setup bundles it.                                               |
| **Browser** | Chrome, Chromium, Brave, or Edge. Linux searches `PATH` or `EGO_LINUX_CHROME`; Windows searches standard install paths. |

## Install

### Install on Linux

```bash
git clone https://github.com/opencue/agenticbrowser.git
cd agenticbrowser
sh skills/ego-browser/scripts/install.sh
```

The installer checks Node and your browser, builds the harness, installs the MCP
runtime dependencies, links `ego-browser` and `ego-browser-mcp` into
`~/.local/bin` (override with `EGO_LINUX_BIN_DIR`), and runs diagnostics.

<details>
<summary>Doing it by hand</summary>

```bash
cd package/ego-browser-v2 && CI=true npm ci && CI=true npm run build
cd ../ego-linux && npm ci && npm test # verify the port: headless, throwaway profile
ln -s "$PWD/bin/ego-browser.mjs" ~/.local/bin/ego-browser
ln -s "$PWD/bin/ego-browser-mcp.mjs" ~/.local/bin/ego-browser-mcp
```

`CI=true` is required, not cosmetic: the harness's `prepare` script runs
`lefthook install`, which fails on any machine with a global `core.hooksPath`,
and `CI=true` is that script's own escape hatch.

</details>

### Install on macOS (beta)

The same steps as on Linux, on Apple Silicon and Intel. It needs Git, Node 22 or
newer, and Chrome, Chromium, Brave or Edge in an Applications folder:

```bash
git clone https://github.com/opencue/agenticbrowser.git
cd agenticbrowser
sh skills/ego-browser/scripts/install.sh
```

This is not Citro's native Ego Lite app, and it can sit next to it: the profile
and state live in `~/Library/Application Support/agenticbrowser`.

Give the agent a different browser app than your own, for example with
`EGO_LINUX_CHROME="/Applications/Chromium.app/Contents/MacOS/Chromium"`. If both
use the same app, macOS may treat them as one: a link from Mail or Slack, or a
click on the Dock icon, can land in the agent's window, above all while your own
browser is closed. Agents can read whatever you open or sign in to there.

Not on macOS yet: the launcher icon.

### Install on Windows

From a checkout, run the native PowerShell installer (no WSL needed):

```powershell
git clone https://github.com/opencue/agenticbrowser.git
cd agenticbrowser
powershell -ExecutionPolicy Bypass -File .\skills\ego-browser\scripts\install-windows.ps1
```

It builds the harness, installs per-user `ego-browser.cmd` and
`ego-browser-mcp.cmd`, updates the user `PATH`, and runs diagnostics without
opening the browser. Open a new PowerShell afterwards. Tagged releases also
attach a bundled `ego-lite-setup.exe` for machines without Node.

---

## Walkthrough

Five steps, one command each.

### 1. Bring your logins across

```bash
ego-browser --import-chrome-profile
```

Copies the `Default` directory of your real Chrome, Chromium, Edge or Brave
profile into the agent's own profile, so cookies and logins carry into agent
tasks. Stop the backing browser first (`ego-browser --stop`) if it is running.

### 2. Open the agent browser

```bash
ego-browser --open
```

A Chromium window appears. It is **not** your everyday browser: it runs from a
separate profile under `~/.local/share/ego-lite-linux/profile`, has its own
window class, and its profile chip reads **`ego lite — agent`**, so you can always
tell which window an agent is driving. Run it again any time to raise it.

### 3. Run your first task

The interface is a heredoc of JavaScript on stdin, with every helper preloaded:

```bash
ego-browser nodejs <<'JS'
const task = await taskSpace('first task')
const page = task.page('p1')          // every new space opens with page p1
await page.goto('https://example.com')
console.log(await page.snapshot())
await task.finish({ keep: [] })       // or keep: ['p1'] to leave it open for you
JS
```

`page.snapshot()` returns the semantic view of the page: the roles, accessible
names and refs a model reads to "see" it. From an agent CLI you normally don't
type this yourself; the agent loads the `ego-browser` skill and writes the block
for you:

```
ego-browser follow @someone on x.com for me
```

No heredoc in your shell? `ego-browser nodejs -e '<code>'` takes the same script
as one argument, and `ego-browser nodejs < task.mjs` reads it from a file.
`ego-browser skill` prints the full usage guide.

### 4. Work in a task space

A task space is a named set of pages with an owner. Spaces use the live agent
profile by default, so cookies, `localStorage`, IndexedDB and service-worker
state are shared everywhere you are signed in (see
[below](#task-spaces-share-live-login-state)).

| Call                              | What it means                                                                 |
| --------------------------------- | ----------------------------------------------------------------------------- |
| `await taskSpace(nameOrId)`       | Create the space, or resume one still in the agent's control. Names are unique. |
| `task.page('p1')`, `task.newPage()` | Pages keep their labels (`p1`, `p2`, …) across rounds until `finish()`. |
| `await task.handOff()`            | Pass the space to you (login, captcha, manual confirmation).                  |
| `await takeOverTaskSpace(id)`     | The agent takes back a space it handed to you.                                |
| `await claimTaskSpace(id)`        | Resume a space the agent finished with pages kept open for you.               |
| `await task.finish({ keep })`     | Done. `keep` lists the pages to leave open as yours; `[]` closes them all.    |

Spaces whose tabs you close by hand are reconciled away on the next call.

> **Ownership is enforced at the bridge.** While you control a space, the agent's
> page operations fail with `EGO_TASK_SPACE_USER_IN_CONTROL` until control is
> handed back.

#### Port extensions

On top of upstream's v2 API the port adds Playwright-style locators
(`page.getByRole(...)`, `page.locator(...)`), `page.fastObserve()` /
`fastAct()`, `page.shots()` (one part of a page at phone and desktop size),
`page.compareShots()` (two addresses side by side, changes framed),
`page.debug()`, `task.requestUserAction()`,
`task.loginPreflight()` / `handleChallenge()`, `page.waitForRequest()` /
`waitForResponse()`, `page.screencast` and `page.trace()`. See
[`skills/ego-browser/references/port-extensions.md`](skills/ego-browser/references/port-extensions.md).

### 5. Put it on your app launcher (Linux)

```bash
ego-browser --install-desktop-entry
```

Writes an XDG desktop entry and a scalable icon, then refreshes the desktop and
icon caches. Clicking it runs `--launch`, which opens each URL `xdg-open` passes,
or the Spaces overview with no arguments.

The entry pins **the absolute path of the node that installed it**, because a
desktop session's `PATH` is not your shell's: a node from nvm, fnm or asdf would
be invisible and the icon would fail silently. **Re-run this after switching Node
versions.**

## MCP host integration

A local stdio MCP server (modular `@modelcontextprotocol/server` v2 SDK)
negotiates the `2026-07-28` protocol with current clients and keeps the legacy
fallback for older hosts. Point your host at `ego-browser-mcp` with no arguments.

Codex (`~/.codex/config.toml`):

```toml
[mcp_servers.ego-browser]
command = "ego-browser-mcp"
```

Claude Code:

```bash
claude mcp add ego-browser -- ego-browser-mcp
```

The server exposes `ego_browser_run` and `ego_browser_search` on the same
connection. The browser tool's `script` argument is the same JavaScript you
would send through a heredoc; `timeoutMs` defaults to 120 seconds:

```json
{
  "script": "await page.goto('https://example.com'); console.log(await page.snapshot())",
  "timeoutMs": 120000
}
```

Each browser call runs through the CLI in an owned child process: protocol stdout stays
separate from script output, calls on one connection are serialized,
cancellation kills the child, and captured output is capped at 1 MiB.

For search, have Docker running and pull the [Sharp Search](https://github.com/Belluxx/sharp-search)
image once with `docker pull ghcr.io/belluxx/sharp-search-mcp:latest`, or set
`EGO_SHARP_SEARCH_IMAGE` in the Ego MCP server's environment to a local build
tag. No second MCP entry is needed. Call `ego_browser_search` with
`{"query":"Python documentation","limit":5}`, then open a result with
`ego_browser_run`. The search tool starts a short-lived container on demand,
without pulling images or mounting your browser data. Browser scripts still
work when Docker is unavailable.

### Orca browser

Start Orca and register its [CLI](https://orca.dev/docs/cli/overview).
Set `EGO_ORCA_CLI` in the same `ego-browser` MCP server's environment to the
absolute path to the Stably Orca CLI executable (on Windows, use the bundled
`resources/bin/orca.exe`, not a `.cmd` shim). Restart the MCP server to expose
the Orca tools. Use an Orca release that supports `--page` and `--expect-url`.

1. Call `ego_browser_orca_tabs` with `worktree` set to an explicit selector
   such as `path:/home/me/project` or `id:<worktree-id>`. Choose a `browserPageId`
   from the result.
2. Call `ego_browser_orca_snapshot` with that `worktree` and `pageId`.
3. Call `ego_browser_orca_click` or `ego_browser_orca_fill` with the same target,
   an element `ref` such as `@e1`, and the snapshot's exact URL as `expectedUrl`.
   Fill also takes `value`, sent over stdin rather than on the command line.

The tools never fall back to the active tab. Orca checks the expected HTTP(S)
URL before click or fill. Take a new snapshot after an action or a page change
to verify the result and get fresh refs. After a timeout, check the page
state before retrying: the action may already have reached Orca.

---

## How it works

Every heredoc is its own short-lived Node process. The browser, not the process,
is what has to survive, so state lives in files.

```mermaid
flowchart LR
    A["agent session<br/>Claude Code, Codex, ..."]
    B["node process<br/>harness + CDP bridge<br/>exits when the block ends"]
    C["Chromium<br/>one window, your imported profile<br/>persists between runs"]
    F["~/.local/state/ego-lite-linux/<br/>task-spaces.json, browser.json"]

    A -->|"heredoc on stdin"| B
    B -->|"CDP over WebSocket"| C
    B <-->|"reads / writes"| F
```

- **One browser, reused.** The first run launches Chromium with
  `--remote-debugging-port=0`, reads the negotiated port from `DevToolsActivePort`
  and records it. Later runs attach to that port if it answers, so consecutive
  commands see the same browser and tabs.
- **Page zoom is forced to 100%.** An imported profile brings your zoom along; at
  150% a 1280px window lays out as 853 CSS px, and coordinate clicks land on
  nothing.
- **The window is 1280×900 at device scale factor 1**, so layout doesn't depend on
  your desktop's HiDPI setting.
- **Stale `SingletonLock` is cleared** before launch, so a browser killed without
  a clean shutdown doesn't block the next one with "Failed to create a
  ProcessSingleton".
- **Low memory → headless.** If `EGO_LINUX_HEADLESS` is unset and available
  memory is below `EGO_LINUX_LOW_MEMORY_MB` (default 4096), the browser starts
  headless and trimmed.
- **Agent tabs open in the background.** Use **Open** to deliberately raise a
  task window. Some Linux window managers can still focus a newly mapped window
  despite Chromium's inactive-window request. Use `--headless` from a fresh
  browser session if no desktop window should appear; `--open` then starts a new
  visible session, not a live handoff.

### Task spaces share live login state

Default task-space tabs live in the agent profile's default browser context. That
is the only stock-Chromium path that shares **all** login state live (cookies,
`localStorage`, IndexedDB, CacheStorage, service workers), so a login made in
one space is visible in the next without a copy step.

If storage isolation matters more than live logins, set
`EGO_LINUX_TASK_SPACE_STORAGE=isolated`. Each space then gets its own browser
context seeded with cookies only; non-cookie auth stores don't carry over. See
[`docs/isolation-with-inherited-logins.md`](docs/isolation-with-inherited-logins.md).

Bridge internals, method by method, are in
[`package/ego-linux/README.md`](package/ego-linux/README.md).

## Command reference

| Command                               | What it does                                                                                       |
| ------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `ego-browser --status`                | Connection state of the backing browser, as JSON.                                                  |
| `ego-browser --open`                  | Open or raise the shared agent browser window.                                                     |
| `ego-browser --launch [url\|file …]`  | Open each URL or file in a tab and raise the window; no arguments shows the Spaces overview.       |
| `ego-browser --spaces`                | Open the Spaces overview panel.                                                                    |
| `ego-browser --doctor [--json]`       | Inspect installation and runtime state without starting or attaching to the browser.               |
| `ego-browser --cleanup-session`       | Close this agent session's spaces and stop its recognised dev servers.                             |
| `ego-browser --stop`                  | Terminate the backing browser and clear its profile lock.                                          |
| `ego-browser connect haszno [--switch]` | Sign the agent browser in to haszno.com with the account open in your own browser, after one confirming click. |
| `ego-browser --import-chrome-profile` | Copy your real Chrome profile in, so agent tasks inherit your logins.                              |
| `ego-browser --install-desktop-entry` | Add it to your app launcher, with an icon.                                                         |
| `ego-browser --headless`              | Run the backing browser headless. Only affects the first launch.                                   |
| `ego-browser --help`                  | Usage.                                                                                             |

### Where things live

| Path                                                            | What                                                                     |
| --------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `~/.local/share/ego-lite-linux/profile`                         | The agent's browser profile, where imported Chrome data goes.            |
| `~/.local/state/ego-lite-linux/`                                | `browser.json` and `task-spaces.json`, the state shared across runs.     |
| `~/.local/share/applications/ego-lite-linux.desktop`            | The app launcher entry.                                                  |
| `~/.local/share/icons/hicolor/scalable/apps/ego-lite-linux.svg` | Its icon.                                                                |

Both roots follow `XDG_DATA_HOME` / `XDG_STATE_HOME` when set.

### Environment overrides

| Variable                         | Effect                                                                                                    |
| -------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `EGO_LINUX_CHROME`               | Which browser binary to launch.                                                                           |
| `EGO_LINUX_PROFILE`              | Which profile directory to use.                                                                           |
| `EGO_LINUX_CDP_URL`              | Attach to an already-running DevTools endpoint instead of launching one.                                  |
| `EGO_LINUX_BIN_DIR`              | Where `install.sh` links the CLI. Defaults to `~/.local/bin`.                                             |
| `EGO_LINUX_HEADLESS`             | `1` launches headless by default; `--open` still gives a visible window.                                  |
| `EGO_LINUX_LOW_MEMORY_MB`        | Below this much available memory (default `4096`) a launch is headless and trimmed; `0` turns it off.     |
| `EGO_LINUX_TASK_SPACE_STORAGE`   | `isolated` or `isolated-sync` for per-space browser contexts (cookies only).                              |
| `EGO_LINUX_CURSOR`               | `0` hides the agent cursor overlay in screenshots.                                                        |
| `EGO_BROWSER_ARTIFACT_TTL_HOURS` | How long screenshots, failure artifacts and temp download dirs are kept. Default 24 hours.               |

## Troubleshooting

| Symptom                                 | Cause and fix                                                                                                                     |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `Failed to create a ProcessSingleton`   | A browser died without releasing `SingletonLock`. The launcher clears it automatically; if it persists, run `ego-browser --stop`. |
| Clicking the launcher icon does nothing | Usually a Node version switch; the entry pins an absolute node path. Re-run `ego-browser --install-desktop-entry`.                |
| `no Chrome/Chromium binary found`       | None of the candidates are on `PATH`. Set `EGO_LINUX_CHROME` to an absolute path.                                                 |
| No window appears                       | The browser is headless (an earlier `--headless`, `EGO_LINUX_HEADLESS`, or low memory). `ego-browser --open` swaps it for a visible one. |
| `npm ci` fails in `package/ego-browser-v2` | A global `core.hooksPath` breaks `lefthook install`. Use `CI=true npm ci`.                                                        |

## Verification

Run the suites one at a time, since each drives a browser:

```bash
cd package/ego-linux && npm test        # the bridge, headless, against a local fixture
cd package/ego-v2-ext && npm test       # the port extensions, headless
cd package/ego-browser-v2 && npm run e2e   # upstream's real-browser suite, needs ego-browser on PATH
```

> **Known flake: canvas drawing under load.** The three canvas cases occasionally
> count one stroke too many. `driver/pointer.ts` `finishDragProbe` waits 50 ms for
> a trusted `mouseup` and re-synthesises the drag in JavaScript if it hasn't seen
> one; when the real events land late, the page gets both. Details in
> [`docs/canvas-drag-flake.md`](docs/canvas-drag-flake.md).

## Community

- [Issues](https://github.com/opencue/agenticbrowser/issues), bugs and feature requests
- [Releases](https://github.com/opencue/agenticbrowser/releases), changelogs and downloads
- Upstream: [citrolabs/ego-lite](https://github.com/citrolabs/ego-lite), the macOS/Windows app this port follows

## Star History

<a href="https://www.star-history.com/?repos=opencue%2Fagenticbrowser&amp;type=date">
<!-- star-history:start -->
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/star-history/star-history-dark.svg">
  <img alt="Star history" src="assets/star-history/star-history-light.svg">
</picture>
<!-- star-history:end -->
</a>

## License

[MIT](LICENSE). Originally derived from
[`citrolabs/ego-lite`](https://github.com/citrolabs/ego-lite); its
`Copyright (c) 2026 CitroLabs` notice is retained as the license requires. This
project is not affiliated with or endorsed by CitroLabs.
