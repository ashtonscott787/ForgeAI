// Forge AI as the model server only, from the menu bar.
const test = require("node:test");
const assert = require("node:assert/strict");
const sm = require("../electron/server-mode.cjs");

const flat = (items) => items.flatMap((i) => [i, ...(i.submenu ? flat(i.submenu) : [])]);

test("it starts as the server with --server, or when the setting is on, and otherwise not", () => {
  assert.equal(sm.wanted(["app", "--server"], {}), true);
  assert.equal(sm.wanted(["app"], { server_mode: true }), true);
  assert.equal(sm.wanted(["app"], { server_mode: false }), false);
});

test("while serving, the menu shows the address and offers to copy it and the key", () => {
  const m = flat(sm.menuFor({ serving: true, urls: ["http://127.0.0.1:11435"], models: [] }));
  assert.ok(m.some((i) => i.label === "Address: http://127.0.0.1:11435"));
  assert.ok(m.some((i) => i.id === "copy-address") && m.some((i) => i.id === "copy-token"));
});

test("not serving says why, and offers nothing to copy", () => {
  const m = flat(sm.menuFor({ serving: false, error: "port in use" }));
  assert.ok(m.some((i) => i.label === "port in use"));
  assert.ok(!m.some((i) => i.id === "copy-address"));
});

test("models are offered to load, the running one ticked, and it can be unloaded", () => {
  const m = flat(sm.menuFor({ model: "qwen", modelFile: "qwen.gguf", models: [{ file: "qwen.gguf", label: "qwen" }, { file: "llama.gguf", label: "llama" }] }));
  assert.equal(m.find((i) => i.id === "model:qwen.gguf").checked, true);
  assert.equal(m.find((i) => i.id === "model:llama.gguf").checked, false);
  assert.ok(m.some((i) => i.id === "unload"));
});

test("connecting Claude, VS Code, Cursor and ChatGPT is in the menu, with what is connected ticked", () => {
  const m = flat(sm.menuFor({ connected: { vscode: true } }));
  assert.equal(m.find((i) => i.id === "connect:vscode").checked, true);
  assert.equal(m.find((i) => i.id === "connect:claude").checked, false);
  assert.ok(m.some((i) => i.id === "connect:cursor") && m.some((i) => i.id === "connect:chatgpt"));
  assert.ok(m.some((i) => i.id === "open"), "and the full app opens from it");
  assert.ok(m.some((i) => i.id === "quit"));
});

test("bind gives every item with an id a click that names it, submenus included", () => {
  const seen = [];
  const b = flat(sm.bind(sm.menuFor({ models: [{ file: "a.gguf" }] }), (id) => seen.push(id)));
  b.find((i) => i.id === "model:a.gguf").click();
  b.find((i) => i.id === "open").click();
  assert.deepEqual(seen, ["model:a.gguf", "open"]);
});
