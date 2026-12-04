import { execFile } from "node:child_process";
import { promisify } from "node:util";

const DEFAULT_IMAGE = "ghcr.io/belluxx/sharp-search-mcp:latest";
const PROTOCOL_VERSION = "2025-11-25";
const execFileAsync = promisify(execFile);
let searching = false;

function message(method, id, params) {
  return JSON.stringify({ jsonrpc: "2.0", method, id, params }) + "\n";
}

/** Call only upstream's search tool; browser navigation stays in Ego. */
export async function searchSharp(args, signal) {
  signal?.throwIfAborted();
  if (searching)
    throw new Error(
      "A Sharp Search request is already running. Retry shortly.",
    );

  const image = process.env.EGO_SHARP_SEARCH_IMAGE || DEFAULT_IMAGE;
  searching = true;
  try {
    const execution = execFileAsync(
      "docker",
      [
        "run",
        "--rm",
        "-i",
        "--pull=never",
        "--read-only",
        "--tmpfs",
        "/tmp:rw,noexec,nosuid,nodev",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--memory=512m",
        "--pids-limit=64",
        "--",
        image,
      ],
      { signal, timeout: 45_000, maxBuffer: 64 * 1024, windowsHide: true },
    );
    const { stdin, stdout } = execution.child;
    stdin.on("error", () => {});

    // The pinned Sharp Search protocol is newline-delimited. Wait for
    // initialize before calling search; upstream finishes active calls at EOF.
    let handshake = "";
    let initialized = false;
    stdout.on("data", function onHandshake(chunk) {
      handshake += chunk;
      const newline = handshake.indexOf("\n");
      if (newline < 0) return;
      stdout.off("data", onHandshake);
      try {
        const reply = JSON.parse(handshake.slice(0, newline));
        initialized =
          reply.id === 1 && reply.result?.protocolVersion === PROTOCOL_VERSION;
      } catch {
        // A non-MCP stdout line is a handshake failure.
      }
      stdin.end(
        initialized
          ? message("notifications/initialized") +
              message("tools/call", 2, { name: "search", arguments: args })
          : undefined,
      );
    });
    stdin.write(
      message("initialize", 1, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "ego-browser", version: "1.0.0" },
      }),
    );

    let output;
    try {
      ({ stdout: output } = await execution);
    } catch (error) {
      signal?.throwIfAborted();
      if (initialized)
        throw new Error("Sharp Search did not complete successfully.", {
          cause: error,
        });
      throw new Error(
        `Could not start Sharp Search. Make sure Docker is running and the image ${image} is available locally.`,
        { cause: error },
      );
    }
    if (!initialized) throw new Error("Invalid Sharp Search MCP handshake.");
    const reply = output
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .find((message) => message.id === 2);
    const result = reply?.result;
    const content = result?.content?.[0];
    if (content?.type !== "text" || typeof content.text !== "string") {
      throw new Error("Invalid Sharp Search MCP response.");
    }
    return {
      content: [{ type: "text", text: content.text }],
      ...(result.isError === true ? { isError: true } : {}),
    };
  } finally {
    searching = false;
  }
}
