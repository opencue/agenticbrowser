import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const providers = {
  chatgpt: [
    "https://chatgpt.com/",
    '#prompt-textarea,textarea[aria-label="Chat with ChatGPT"]',
  ],
  codex: [
    "https://chatgpt.com/codex/",
    'main #prompt-textarea,main textarea[placeholder*="task" i],main .ProseMirror[contenteditable=true]',
  ],
  claude: [
    "https://claude.ai/new",
    '[data-testid="chat-input"],.ProseMirror[contenteditable=true]',
  ],
  gemini: ["https://gemini.google.com/app", ".ql-editor[contenteditable=true]"],
  perplexity: [
    "https://www.perplexity.ai/",
    "#ask-input,[contenteditable=true][data-lexical-editor=true]",
  ],
};

export function jobsFor(names, prompt) {
  if (
    !names.length ||
    !names.every((name) => Object.hasOwn(providers, name)) ||
    !prompt.trim() ||
    prompt.length > 8000
  )
    throw Error(
      "Pipe 1–8000 characters into node ai-spaces.mjs <chatgpt|codex|claude|gemini|perplexity> ...",
    );
  return Array.from(new Set(names), (name) => {
    const [url, selector] = providers[name];
    return { name, url, selector, space: name + " draft " + randomUUID() };
  });
}

// Runs inside ego-browser nodejs. Do not rely on module bindings here.
export async function openSpaces(taskSpace, jobs, prompt) {
  const results = [];
  for (const job of jobs) {
    const result = { provider: job.name, status: "unavailable" };
    results.push(result);
    try {
      const task = await taskSpace(job.space);
      result.taskSpaceId = task.spaceId;
      const page = task.page("p1");
      await page.goto(job.url);
      for (let attempt = 0; attempt < 12; attempt++) {
        const status = await page.evaluate(
          async ({ url, selector, prompt }) => {
            const target = new URL(url);
            if (location.origin !== target.origin) return "redirected";
            if (/^\/(?:auth\/)?login\b/.test(location.pathname))
              return "login-required";
            if (
              location.pathname.replace(/\/$/, "") !==
              target.pathname.replace(/\/$/, "")
            )
              return "redirected";
            const editors = [...document.querySelectorAll(selector)].filter(
              (el) =>
                el.getClientRects().length &&
                (el.isContentEditable ||
                  (el.tagName === "TEXTAREA" && !el.disabled && !el.readOnly)),
            );
            if (editors.length !== 1) return "composer-unavailable";
            const el = editors[0];
            const value = () => el.value ?? el.innerText;
            if (value().trim()) return "existing-draft";
            el.focus();
            if (value().trim() || !el.isConnected) return "existing-draft";
            if (document.activeElement !== el) return "not-verified";
            if (el.dataset.lexicalEditor === "true") {
              const clipboardData = new DataTransfer();
              clipboardData.setData("text/plain", prompt);
              el.dispatchEvent(
                new ClipboardEvent("paste", {
                  clipboardData,
                  bubbles: true,
                  cancelable: true,
                }),
              );
            } else if (el.isContentEditable) {
              document.execCommand("insertText", false, prompt);
            } else {
              const setter = Object.getOwnPropertyDescriptor(
                HTMLTextAreaElement.prototype,
                "value",
              ).set;
              setter.call(el, prompt);
              el.dispatchEvent(new Event("input", { bubbles: true }));
            }
            await new Promise((resolve) => setTimeout(resolve, 350));
            return el.isConnected && value().trim() === prompt.trim()
              ? "draft"
              : "not-verified";
          },
          { url: job.url, selector: job.selector, prompt },
        );
        result.status = status;
        if (status !== "composer-unavailable") break;
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      if (
        result.status === "composer-unavailable" &&
        (await page.evaluate(() =>
          /log in|sign in|bejelentkezés/i.test(document.body.innerText),
        ))
      )
        result.status = "login-required";
    } catch {
      result.status = "unavailable";
    }
  }
  return results;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const prompt = readFileSync(0, "utf8").trim();
  const jobs = jobsFor(process.argv.slice(2), prompt);
  const input =
    "console.log(JSON.stringify(await (" +
    openSpaces.toString() +
    ")(taskSpace," +
    JSON.stringify(jobs) +
    "," +
    JSON.stringify(prompt) +
    ")))";
  const child = spawnSync("ego-browser", ["nodejs"], {
    input,
    encoding: "utf8",
    timeout: 180000,
  });
  if (child.status !== 0) {
    console.error(
      "Ego Browser unavailable or timed out. Check open spaces before retrying.",
    );
    process.exitCode = 1;
  } else process.stdout.write(child.stdout);
}
