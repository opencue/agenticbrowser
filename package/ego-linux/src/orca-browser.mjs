import { isAbsolute } from "node:path";

import * as z from "zod/v4";

const cliArg = z
  .string()
  .min(1)
  .max(4096)
  .regex(/^[^\u0000-\u001f\u007f]+$/u)
  .refine((value) => value === value.trim());
const worktree = cliArg
  .regex(/^(?:id:.+|path:(?:\/|[A-Za-z]:[\\/]|\\\\).*)$/)
  .describe("Explicit Orca worktree selector: id:<id> or path:<absolute path>");
const target = z.object({
  worktree,
  pageId: cliArg.describe("Exact browserPageId from ego_browser_orca_tabs"),
});
const action = target.extend({
  expectedUrl: cliArg
    .pipe(z.url({ protocol: /^https?$/ }))
    .describe("Exact URL from the last snapshot on this page"),
  ref: z
    .string()
    .regex(/^@e\d{1,12}$/)
    .describe("Element ref from that snapshot"),
});

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function registerOrcaBrowserTools(server, command, run) {
  function register(
    name,
    title,
    description,
    inputSchema,
    readOnlyHint,
    argsFor,
  ) {
    server.registerTool(
      `ego_browser_orca_${name}`,
      {
        title,
        description,
        inputSchema,
        annotations: { readOnlyHint, openWorldHint: true },
      },
      async (input, ctx) => {
        try {
          if (!isAbsolute(command) || /\.(bat|cmd)$/i.test(command)) {
            throw new Error(
              "Set EGO_ORCA_CLI to the absolute path of the Orca CLI executable (not a .bat or .cmd file).",
            );
          }
          const args = [
            ...argsFor(input),
            `--worktree=${input.worktree}`,
            ...(input.pageId ? [`--page=${input.pageId}`] : []),
            "--json",
          ];
          const response = await run(
            {
              // Orca removes one final CRLF/LF; append CRLF to preserve the value exactly.
              script: name === "fill" ? `${input.value}\r\n` : "",
              timeoutMs: 30_000,
              signal: ctx.mcpReq.signal,
            },
            { command, args, processName: "Orca CLI" },
          );
          const reply = parseJson(response.stdout);
          if (
            response.terminationReason !== "completed" ||
            response.exitCode !== 0 ||
            reply?.ok !== true
          ) {
            const detail =
              (response.terminationReason === "completed" &&
                (reply?.error?.message ||
                  parseJson(response.stderr)?.error?.message)) ||
              response.stderr.trim() ||
              `unexpected response (${response.terminationReason})`;
            throw new Error(String(detail).slice(0, 2048));
          }
          let result = reply.result;
          if (!result || typeof result !== "object" || Array.isArray(result)) {
            throw new Error("Orca CLI returned no result object");
          }
          if (name === "snapshot") {
            if (result.browserPageId !== input.pageId) {
              throw new Error(
                "Orca CLI returned a snapshot for a different page; list tabs again",
              );
            }
            const snapshot = result.snapshot;
            const tree = snapshot?.kind === "full" ? snapshot.tree : snapshot;
            if (typeof tree !== "string" || typeof result.url !== "string") {
              throw new Error("Orca CLI returned no full snapshot or page URL");
            }
            result = { ...result, snapshot: tree };
          }
          return {
            content: [{ type: "text", text: JSON.stringify(result) }],
            structuredContent: result,
          };
        } catch (error) {
          return {
            content: [
              {
                type: "text",
                text: `Orca ${name}: ${error?.message || error}`,
              },
            ],
            isError: true,
          };
        }
      },
    );
  }

  register(
    "tabs",
    "List Orca Browser Tabs",
    "List tabs in an explicit Orca worktree. Use a returned browserPageId to select a tab, not its index.",
    z.object({ worktree }),
    true,
    () => ["tab", "list"],
  );
  register(
    "snapshot",
    "Snapshot Orca Browser Tab",
    "Get the URL and accessibility snapshot for one exact Orca tab. Use its refs to click or fill, and take a fresh snapshot after each action.",
    target,
    true,
    () => ["snapshot", "--full"],
  );

  const actionArgs = ({ ref, expectedUrl }) => [
    `--element=${ref}`,
    `--expect-url=${expectedUrl}`,
  ];
  register(
    "click",
    "Click in Orca Browser Tab",
    "Click a ref from the last snapshot on this exact tab. Refuses the action if the URL changed. Snapshot again to verify; do not retry an uncertain click.",
    action,
    false,
    (input) => ["click", ...actionArgs(input)],
  );
  register(
    "fill",
    "Fill in Orca Browser Tab",
    "Fill a ref from the last snapshot on this exact tab. Refuses the action if the URL changed. Snapshot again to verify.",
    action.extend({ value: z.string().min(1).max(16_384) }),
    false,
    (input) => ["fill", "--value-stdin", ...actionArgs(input)],
  );
}
