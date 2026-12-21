// Claude through the person's own Claude Code. A stand-in process plays
// Claude Code here; no test reaches Claude.
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const cc = require("../electron/claude-code.cjs");

/** A fake spawn that records its arguments and plays back stream-json lines. */
function fake(lines, { code = 0, stderr = "" } = {}) {
  const seen = {};
  const spawnFn = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    let input = "";
    child.stdin.on("data", (d) => (input += d));
    child.stdin.on("finish", () => {
      Object.assign(seen, { cmd, args, opts, input });
      for (const l of lines) child.stdout.write(JSON.stringify(l) + "\n");
      if (stderr) child.stderr.write(stderr);
      child.stdout.end();
      setImmediate(() => child.emit("close", code));
    });
    child.kill = () => child.emit("close", 143);
    return child;
  };
  return { spawnFn, seen };
}
const delta = (text) => ({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } });

test("it streams Claude's answer, as a model only: no tools, settings, hooks or MCP", async () => {
  const { spawnFn, seen } = fake([delta("Hel"), delta("lo"), { type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } } }, { type: "result", subtype: "success", is_error: false, result: "Hello" }]);
  const out = [];
  const r = await cc.stream({ binary: "/x/claude", spawnFn, model: "sonnet", system: "Be brief.", messages: [{ role: "user", content: "Hi" }], onToken: (t) => out.push(t) });
  assert.deepEqual(out, ["Hel", "lo"]);
  assert.equal(r.stopReason, "end_turn");
  assert.equal(seen.input, "Hi");
  const a = seen.args;
  assert.ok(a.includes("-p") && a.includes("--no-session-persistence"));
  assert.equal(a[a.indexOf("--tools") + 1], "", "no tools");
  assert.equal(a[a.indexOf("--setting-sources") + 1], "", "none of the person's settings or hooks");
  assert.ok(a.includes("--strict-mcp-config"));
  assert.equal(a[a.indexOf("--model") + 1], "sonnet");
  assert.equal(a[a.indexOf("--system-prompt") + 1], "Be brief.");
});

test("the conversation so far goes in as a transcript before the new message", () => {
  const p = cc.promptFrom([{ role: "user", content: "A" }, { role: "assistant", content: "B" }, { role: "user", content: "C" }]);
  assert.match(p, /User: A\n\nAssistant: B/);
  assert.match(p, /to answer now:\n\nC$/);
});

test("not signed in says how to sign in", async () => {
  const { spawnFn } = fake([{ type: "result", is_error: true, result: "Invalid API key · Please run /login" }], { code: 1 });
  await assert.rejects(cc.stream({ binary: "/x/claude", spawnFn, messages: [{ role: "user", content: "x" }] }), (e) => e.kind === "auth" && /sign in/i.test(e.message));
});

test("no network is a network failure, which is what makes the app fall back to a local model", async () => {
  const { spawnFn } = fake([{ type: "result", is_error: true, result: "API Error: Connection error. (getaddrinfo ENOTFOUND api.anthropic.com)" }], { code: 1 });
  await assert.rejects(cc.stream({ binary: "/x/claude", spawnFn, messages: [{ role: "user", content: "x" }] }), (e) => e.kind === "network");
});

test("an older Claude Code that streams nothing still gives its answer", async () => {
  const { spawnFn } = fake([{ type: "result", is_error: false, result: "whole answer" }]);
  const out = [];
  await cc.stream({ binary: "/x/claude", spawnFn, messages: [{ role: "user", content: "x" }], onToken: (t) => out.push(t) });
  assert.deepEqual(out, ["whole answer"]);
});

test("it looks in the VS Code extension as well as the usual places", () => {
  const list = cc.candidates();
  assert.ok(list.some((p) => /\.local[\\/]bin[\\/]claude/.test(p)));
});
