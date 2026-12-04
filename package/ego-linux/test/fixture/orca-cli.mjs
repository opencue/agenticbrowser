import assert from "node:assert/strict";

const page = "orca-page-2";
const worktree = "path:/demo project";
const url = "https://example.test/fixture?mode=test#form";
const args = process.argv.slice(2);
const target = [`--worktree=${worktree}`, `--page=${page}`, "--json"];
const reply = (result) => console.log(JSON.stringify({ ok: true, result }));

if (args[0] === "tab") {
  assert.deepEqual(args, ["tab", "list", `--worktree=${worktree}`, "--json"]);
  reply({
    tabs: [
      { browserPageId: "orca-page-1", active: true },
      { browserPageId: page, url, active: false },
    ],
  });
} else if (args[0] === "snapshot") {
  assert.equal(args.length, 5);
  assert.deepEqual(args.slice(0, 3), ["snapshot", "--full", target[0]]);
  assert.equal(args[4], "--json");
  reply({
    browserPageId: page,
    url,
    snapshot: { kind: "full", revision: 1, tree: '- textbox "Name" [ref=e1]' },
  });
} else if (args[0] === "click" || args[0] === "fill") {
  const fill = args[0] === "fill";
  const expectedUrl = args[fill ? 3 : 2];
  assert.deepEqual(args, [
    args[0],
    ...(fill ? ["--value-stdin"] : []),
    "--element=@e1",
    expectedUrl,
    ...target,
  ]);
  if (expectedUrl !== `--expect-url=${url}`) {
    console.error(
      JSON.stringify({
        ok: false,
        error: { message: "URL changed; action not performed" },
      }),
    );
    process.exitCode = 1;
  } else if (fill) {
    let stdin = "";
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) stdin += chunk;
    assert.equal(stdin.replace(/\r?\n$/, ""), "literal --page=x & $HOME;\n");
    reply({ filled: "@e1" });
  } else {
    reply({ clicked: "@e1" });
  }
} else {
  assert.fail("unexpected Orca invocation");
}
