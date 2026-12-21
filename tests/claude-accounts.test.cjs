// Claude accounts: each in a folder of its own, switched by hand or when one runs out.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function fresh() {
  delete require.cache[require.resolve("../electron/claude-accounts.cjs")];
  const acc = require("../electron/claude-accounts.cjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "forge-acc-"));
  acc.load(dir);
  return { acc, dir, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test("this computer's own sign-in is always there, first, and uses no folder of ours", () => {
  const { acc, done } = fresh();
  try {
    const l = acc.list();
    assert.equal(l.accounts[0].id, acc.MAC_ID);
    assert.equal(l.active, acc.MAC_ID);
    assert.deepEqual(acc.envFor(acc.MAC_ID), {});
  } finally { done(); }
});

test("an added account gets a config folder of its own, kept between runs", () => {
  const { acc, dir, done } = fresh();
  try {
    const a = acc.add("Client");
    const env = acc.envFor(a.id);
    assert.ok(env.CLAUDE_CONFIG_DIR.startsWith(dir));
    assert.ok(fs.existsSync(env.CLAUDE_CONFIG_DIR));
    delete require.cache[require.resolve("../electron/claude-accounts.cjs")];
    const again = require("../electron/claude-accounts.cjs");
    again.load(dir);
    assert.ok(again.list().accounts.some((x) => x.id === a.id && x.label === "Client"));
  } finally { done(); }
});

test("an account that runs out hands over to the next signed-in one, and comes back when its limit resets", () => {
  const { acc, done } = fresh();
  try {
    const st = acc._state();
    st.accounts[0].signedIn = true;
    const b = acc.add("Client");
    const c = acc.add("Not signed in");
    st.accounts.find((x) => x.id === b.id).signedIn = true;
    const now = Date.UTC(2026, 11, 22, 1, 0, 0);
    const next = acc.exhaust(acc.MAC_ID, "Claude AI usage limit reached|" + Math.floor((now + 3 * 3600_000) / 1000), now);
    assert.equal(next, b.id);
    assert.equal(acc.list().active, b.id);
    // The one not signed in is never picked.
    assert.deepEqual(acc.order(now), [b.id]);
    assert.notEqual(acc.nextAfter(b.id, now), c.id);
    // After the reset it is offered again.
    assert.ok(acc.order(now + 4 * 3600_000).includes(acc.MAC_ID));
  } finally { done(); }
});

test("with auto-switch off, running out changes nothing", () => {
  const { acc, done } = fresh();
  try {
    const b = acc.add("Two");
    acc._state().accounts.find((x) => x.id === b.id).signedIn = true;
    acc.setAuto(false);
    assert.equal(acc.exhaust(acc.MAC_ID, "limit reached"), null);
    assert.equal(acc.list().active, acc.MAC_ID);
    assert.deepEqual(acc.order(), [acc.MAC_ID]);
  } finally { done(); }
});

test("reset times are read as Claude Code writes them, or an hour when it doesn't say", () => {
  const { acc, done } = fresh();
  try {
    const now = new Date(2026, 11, 22, 10, 0, 0);
    assert.equal(acc.resetFrom("limit reached|1767225600", now), 1767225600 * 1000);
    assert.equal(new Date(acc.resetFrom("You've hit your limit · resets 3pm", now)).getHours(), 15);
    const early = new Date(acc.resetFrom("resets at 9:30 am", now));
    assert.equal(early.getDate(), 23); // 9:30 has passed today, so tomorrow
    assert.equal(acc.resetFrom("out of usage", now), now.getTime() + 3600_000);
  } finally { done(); }
});

test("removing an account deletes its folder; this computer's sign-in can't be removed here", async () => {
  const { acc, done } = fresh();
  try {
    const a = acc.add("Temp");
    const folder = acc.envFor(a.id).CLAUDE_CONFIG_DIR;
    acc.use(a.id);
    await acc.remove(a.id, {});
    assert.ok(!fs.existsSync(folder));
    assert.equal(acc.list().active, acc.MAC_ID);
    assert.throws(() => acc.remove(acc.MAC_ID, {}), /Claude Code's own/);
  } finally { done(); }
});

test("a run that hits a limit before answering is tried again under the next account", async () => {
  const { acc, done } = fresh();
  const cc = require("../electron/claude-code.cjs");
  try {
    acc._state().accounts[0].signedIn = true;
    const b = acc.add("Client");
    acc._state().accounts.find((x) => x.id === b.id).signedIn = true;
    cc.useAccounts(acc);
    const seen = [];
    const switched = [];
    const off = cc.onSwitched((s) => switched.push(s));
    const out = await cc.withAccounts(async (env) => {
      seen.push(env.CLAUDE_CONFIG_DIR || "mac");
      if (seen.length === 1) throw Object.assign(new Error("limit reached"), { kind: "rate_limit", streamed: false });
      return "answered";
    });
    off();
    assert.equal(out, "answered");
    assert.equal(seen[0], "mac");
    assert.ok(seen[1].endsWith(b.id));
    assert.deepEqual(switched, [{ from: acc.MAC_ID, to: b.id }]);
    // Half an answer is not asked again.
    await assert.rejects(cc.withAccounts(async () => { throw Object.assign(new Error("limit reached"), { kind: "rate_limit", streamed: true }); }), /limit/);
  } finally { cc.useAccounts(null); done(); }
});
