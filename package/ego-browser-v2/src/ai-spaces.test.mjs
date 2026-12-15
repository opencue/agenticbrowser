import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import {
  jobsFor,
  openSpaces,
} from "../../../skills/ego-browser/scripts/ai-spaces.mjs";

test("only named providers with a bounded nonempty prompt, one new space per provider", () => {
  for (const names of [[], ["constructor"], ["chatgpt", "https://example.com"]])
    assert.throws(() => jobsFor(names, "hello"));
  for (const text of [" ", "a".repeat(8001)])
    assert.throws(() => jobsFor(["claude"], text));
  const jobs = jobsFor(
    ["claude", "claude", "codex", "gemini", "chatgpt", "perplexity"],
    "hello",
  );
  assert.equal(jobs.length, 5);
  assert.equal(new Set(jobs.map((job) => job.space)).size, 5);
  assert.notEqual(jobsFor(["claude"], "hello")[0].space, jobs[0].space);
});

test("login, redirect, failure and existing drafts are not edited; the next composer gets literal text only", async () => {
  const prompt = 'What is "x"?\n\${x}; throw Error()';
  const jobs = jobsFor(
    ["claude", "codex", "gemini", "perplexity", "chatgpt"],
    prompt,
  );
  const writes = [];
  const taskSpace = async (space) => {
    const job = jobs.find((j) => j.space === space);
    const location = new URL(job.url);
    if (job.name === "claude") location.pathname = "/login";
    if (job.name === "codex") location.hostname = "other.example";
    if (job.name === "gemini") throw Error("offline");
    const editor = {
      innerText: job.name === "perplexity" ? "previous" : "",
      isContentEditable: true,
      isConnected: true,
      dataset: {},
      getClientRects: () => [1],
      focus() {},
    };
    const document = {
      activeElement: editor,
      querySelectorAll: () => [editor],
      execCommand(type, _, value) {
        writes.push([job.name, type, value]);
        editor.innerText = value;
      },
    };
    return {
      spaceId: job.name,
      page: () => ({
        goto: (url) => assert.equal(url, job.url),
        evaluate: (fn, arg) =>
          runInNewContext("(" + fn.toString() + ")(arg)", {
            arg,
            document,
            location,
            setTimeout,
            URL,
          }),
      }),
    };
  };
  const results = await openSpaces(taskSpace, jobs, prompt);
  assert.deepEqual(
    results.map((r) => r.status),
    ["login-required", "redirected", "unavailable", "existing-draft", "draft"],
  );
  assert.deepEqual(writes, [["chatgpt", "insertText", prompt]]);
  assert.ok(!JSON.stringify(results).includes("previous"));
});
