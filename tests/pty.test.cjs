// Real terminals for the Code view: a pseudo-terminal, not a pipe.
const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");

let Terminals;
try { ({ Terminals } = require("../electron/pty.cjs")); require("node-pty"); } catch { Terminals = null; }

test("node-pty's macOS helper is executable, or every terminal fails to start", { skip: process.platform !== "darwin" }, () => {
  const { helpers, isExecutable } = require("../scripts/fix-pty.cjs");
  const hs = helpers();
  assert.ok(hs.length > 0, "node-pty ships a darwin helper");
  for (const h of hs) assert.ok(isExecutable(h), `${h} is not executable; run node scripts/fix-pty.cjs`);
});

test("a terminal runs a command in the open folder, reports a tty, and closes", { skip: !Terminals || process.platform === "win32" }, async () => {
  const events = [];
  const terms = new Terminals((event, payload) => events.push({ event, payload }));
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "forge-pty-")));
  const t = await terms.open({ cwd, cols: 80, rows: 24 });
  assert.match(t.id, /^t\d+$/);
  terms.write(t.id, "pwd; test -t 0 && echo IS_A_TTY; exit\r");
  const out = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("no exit within 15 s")), 15000);
    const tick = setInterval(() => {
      if (events.some((e) => e.event === "pty://exit" && e.payload.id === t.id)) {
        clearTimeout(timer); clearInterval(tick);
        resolve(events.filter((e) => e.event === "pty://data").map((e) => e.payload.data).join(""));
      }
    }, 50);
  });
  assert.ok(out.includes(cwd), "started in the folder");
  assert.ok(out.includes("IS_A_TTY"), "programs see a real terminal, so vim, ssh and password prompts work");
  assert.ok(terms.scrollback(t.id).includes("IS_A_TTY"), "kept for repainting a tab");
  assert.equal(terms.close(t.id), true);
  assert.deepEqual(terms.list(), []);
});
