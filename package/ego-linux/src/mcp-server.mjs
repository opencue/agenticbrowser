import { spawn } from "node:child_process";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";

import { leadingNotes } from "./boss.mjs";
import { registerOrcaBrowserTools } from "./orca-browser.mjs";
import { searchSharp } from "./sharp-search.mjs";

const EGO_BROWSER_CLI = fileURLToPath(
  new URL("../bin/ego-browser.mjs", import.meta.url),
);
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_OUTPUT_BYTES = 1_048_576;
const FORCE_KILL_DELAY_MS = 1_000;

const resultSchema = z.object({
  stdout: z.string(),
  stderr: z.string(),
  exitCode: z.number().int().nullable(),
  durationMs: z.number().int().nonnegative(),
  timedOut: z.boolean(),
  terminationReason: z.enum([
    "completed",
    "timeout",
    "cancelled",
    "output-limit",
    "spawn-error",
    "terminated",
  ]),
});

function appendDiagnostic(value, diagnostic) {
  if (!value) return `${diagnostic}\n`;
  return `${value}${value.endsWith("\n") ? "" : "\n"}${diagnostic}\n`;
}

function cancelledResult(startedAt, processName) {
  return {
    stdout: "",
    stderr: `${processName} execution cancelled by the MCP client\n`,
    exitCode: null,
    durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
    timedOut: false,
    terminationReason: "cancelled",
  };
}

/** Run one existing ego-browser heredoc invocation in an owned child process. */
export function runEgoBrowserScript(
  { script, timeoutMs = DEFAULT_TIMEOUT_MS, signal },
  {
    command = process.execPath,
    args = [EGO_BROWSER_CLI],
    cwd = process.cwd(),
    env = process.env,
    maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
    processName = "ego-browser",
  } = {},
) {
  const startedAt = performance.now();
  if (signal?.aborted)
    return Promise.resolve(cancelledResult(startedAt, processName));

  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        // Its time limit runs from here: a script that waits for a browser place
        // keeps most of it for its own work.
        env: {
          ...env,
          EGO_LINUX_RUN_WAIT_MS: String(
            Math.min(30_000, Math.ceil(timeoutMs / 4)),
          ),
        },
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      resolve({
        stdout: "",
        stderr: `failed to start ${processName}: ${error?.message || error}\n`,
        exitCode: null,
        durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
        timedOut: false,
        terminationReason: "spawn-error",
      });
      return;
    }

    const stdoutChunks = [];
    const stderrChunks = [];
    let capturedBytes = 0;
    let terminationReason = null;
    let spawnError = null;
    let forceKillTimer = null;

    const terminate = (reason) => {
      if (terminationReason) return;
      terminationReason = reason;
      child.kill("SIGTERM");
      forceKillTimer = setTimeout(
        () => child.kill("SIGKILL"),
        FORCE_KILL_DELAY_MS,
      );
      forceKillTimer.unref?.();
    };

    const capture = (bucket, chunk) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const remaining = Math.max(0, maxOutputBytes - capturedBytes);
      if (remaining > 0) {
        const kept = bytes.subarray(0, remaining);
        bucket.push(kept);
        capturedBytes += kept.length;
      }
      if (bytes.length > remaining) terminate("output-limit");
    };

    child.stdout.on("data", (chunk) => capture(stdoutChunks, chunk));
    child.stderr.on("data", (chunk) => capture(stderrChunks, chunk));
    child.stdin.on("error", () => {});

    const onAbort = () => terminate("cancelled");
    signal?.addEventListener("abort", onAbort, { once: true });
    const timeout = setTimeout(() => terminate("timeout"), timeoutMs);
    timeout.unref?.();

    child.once("error", (error) => {
      spawnError = error;
    });
    child.once("close", (code) => {
      clearTimeout(timeout);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      signal?.removeEventListener("abort", onAbort);

      const reason =
        terminationReason ||
        (spawnError
          ? "spawn-error"
          : code === null
            ? "terminated"
            : "completed");
      let stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (reason === "timeout") {
        stderr = appendDiagnostic(
          stderr,
          `${processName} execution timed out after ${timeoutMs} ms`,
        );
      } else if (reason === "cancelled") {
        stderr = appendDiagnostic(
          stderr,
          `${processName} execution cancelled by the MCP client`,
        );
      } else if (reason === "output-limit") {
        stderr = appendDiagnostic(
          stderr,
          `${processName} output limit exceeded (${maxOutputBytes} bytes)`,
        );
      } else if (reason === "spawn-error") {
        stderr = appendDiagnostic(
          stderr,
          `failed to start ${processName}: ${spawnError?.message || "unknown error"}`,
        );
      } else if (reason === "terminated") {
        stderr = appendDiagnostic(
          stderr,
          `${processName} process terminated before reporting an exit code`,
        );
      }

      resolve({
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr,
        exitCode: reason === "completed" ? code : null,
        durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
        timedOut: reason === "timeout",
        terminationReason: reason,
      });
    });

    child.stdin.end(script);
  });
}

function toolText(result) {
  if (result.exitCode === 0 && result.terminationReason === "completed") {
    return (
      [leadingNotes(result.stderr), result.stdout].filter(Boolean).join("\n") ||
      "ego-browser completed without output"
    );
  }
  return (
    [result.stderr.trim(), result.stdout.trim()].filter(Boolean).join("\n") ||
    `ego-browser failed (${result.terminationReason})`
  );
}

/** Build one MCP server instance for stdio, HTTP, or an in-process test host. */
export function createEgoBrowserMcpServer({
  runner = runEgoBrowserScript,
  search = searchSharp,
  orcaCommand = process.env.EGO_ORCA_CLI,
  orcaRunner = runEgoBrowserScript,
} = {}) {
  const server = new McpServer({
    name: "ego-browser",
    version: "2.3.0-linux.3",
  });
  let queue = Promise.resolve();

  const enqueue = (input) => {
    const pending = queue.then(() => runner(input));
    queue = pending.catch(() => {});
    return pending;
  };

  server.registerTool(
    "ego_browser_run",
    {
      title: "Run Ego Browser",
      description:
        "Run one complete ego-browser JavaScript program. The default is the v2 TaskSpace/Page API (`const task = await taskSpace(name); const page = task.page('p1')`); a script that uses the v1 page, taskSpaces, browser, or site globals runs on v1.",
      inputSchema: z.object({
        script: z
          .string()
          .max(1_000_000)
          .refine(
            (value) => value.trim().length > 0,
            "script must not be empty",
          )
          .describe(
            "JavaScript source to execute with ego-browser helpers preloaded",
          ),
        timeoutMs: z
          .number()
          .int()
          .min(1_000)
          .max(600_000)
          .optional()
          .describe("Execution timeout in milliseconds; defaults to 120000"),
      }),
      outputSchema: resultSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ script, timeoutMs }, ctx) => {
      let result;
      try {
        result = await enqueue({
          script,
          timeoutMs: timeoutMs ?? DEFAULT_TIMEOUT_MS,
          signal: ctx.mcpReq.signal,
        });
      } catch (error) {
        result = {
          stdout: "",
          stderr: `ego-browser runner failed: ${error?.message || error}\n`,
          exitCode: null,
          durationMs: 0,
          timedOut: false,
          terminationReason: "spawn-error",
        };
      }

      const isError =
        result.exitCode !== 0 || result.terminationReason !== "completed";
      return {
        content: [{ type: "text", text: toolText(result) }],
        structuredContent: result,
        ...(isError ? { isError: true } : {}),
      };
    },
  );

  server.registerTool(
    "ego_browser_search",
    {
      title: "Search the Web",
      description:
        "Search the public web with Sharp Search and return titles, URLs, and snippets. Open and inspect result URLs with ego_browser_run. Requires a local Sharp Search Docker image.",
      inputSchema: z.object({
        query: z.string().trim().min(1).max(2048),
        limit: z.number().int().min(1).max(20).optional(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args, ctx) => {
      try {
        return await search(args, ctx.mcpReq.signal);
      } catch (error) {
        return {
          content: [{ type: "text", text: error?.message || String(error) }],
          isError: true,
        };
      }
    },
  );

  if (orcaCommand) registerOrcaBrowserTools(server, orcaCommand, orcaRunner);

  return server;
}
