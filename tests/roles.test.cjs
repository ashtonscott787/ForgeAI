// Roles: what a machine set up for someone may do, and the setup files that set it.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function fresh() {
  delete require.cache[require.resolve("../electron/roles.cjs")];
  const roles = require("../electron/roles.cjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "forge-roles-"));
  roles.load(dir);
  return { roles, dir, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test("a new Forge AI has full access", () => {
  const { roles, done } = fresh();
  try {
    assert.equal(roles.status().role, "full");
    for (const c of ["shell_run", "code_push", "connect_apply", "provider_key_save"]) assert.ok(roles.allows(c), c);
  } finally { done(); }
});

test("asking questions keeps chat, Claude and knowledge, and refuses code, the shell and changing connections", () => {
  const { roles, done } = fresh();
  try {
    roles.applyRole(roles.readSetup(roles.makeSetup({ name: "Sam", role: "ask", pin: "4321" })));
    for (const ok of ["provider_stream", "claude_account_login", "claude_account_use", "knowledge_search", "knowledge_context", "agent_act", "agent_list", "get_settings", "start_engine", "role_change", "setup_apply"]) assert.ok(roles.allows(ok), ok);
    for (const no of ["code_status", "code_write", "code_claude_run", "shell_run", "connect_apply", "provider_key_save", "knowledge_delete", "agent_save", "share_set", "setup_make"]) assert.equal(roles.allows(no), false, no);
    assert.match(roles.refusal("shell_run"), /Ask questions.*Sam/);
  } finally { done(); }
});

test("limited development edits and commits, but never pushes or opens a shell", () => {
  const { roles, done } = fresh();
  try {
    roles.applyRole(roles.readSetup(roles.makeSetup({ name: "Jo", role: "developer", pin: "1234", projects: ["shop", "../etc"] })));
    for (const ok of ["code_status", "code_save_file", "code_commit", "code_claude_run", "code_add"]) assert.ok(roles.allows(ok), ok);
    for (const no of ["code_push", "code_open", "shell_open", "connect_remove", "setup_make"]) assert.equal(roles.allows(no), false, no);
    assert.deepEqual(roles.status().projects, ["shop"], "a path is not a project name");
  } finally { done(); }
});

test("the role changes only with its PIN, and is kept between runs", () => {
  const { roles, dir, done } = fresh();
  try {
    roles.applyRole(roles.readSetup(roles.makeSetup({ name: "Sam", role: "ask", pin: "4321" })));
    assert.throws(() => roles.change({ role: "full", pin: "0000" }), /PIN/);
    delete require.cache[require.resolve("../electron/roles.cjs")];
    const again = require("../electron/roles.cjs");
    again.load(dir);
    assert.equal(again.status().role, "ask");
    assert.throws(() => again.applyRole(again.readSetup(again.makeSetup({ name: "X", role: "full" }))), /PIN/);
    assert.equal(again.change({ role: "full", pin: "4321" }).role, "full");
    assert.equal(again.status().locked, false);
  } finally { done(); }
});

test("a setup file names no PIN in plain text, and a limited role must have one", () => {
  const { roles, done } = fresh();
  try {
    const text = roles.makeSetup({ name: "Sam", role: "ask", pin: "4321" });
    assert.ok(!text.includes("4321"));
    assert.throws(() => roles.makeSetup({ name: "Sam", role: "ask", pin: "" }), /PIN/);
    assert.throws(() => roles.readSetup('{"format":"forge-setup","version":1,"role":"root"}'), /role/);
    assert.throws(() => roles.readSetup("not json"), /setup/);
  } finally { done(); }
});
