/**
 * Real terminals for the workspace, one per tab, like the terminal in VS Code.
 *
 * This is the person's own shell, so it behaves like Terminal or PowerShell:
 * vim, top, ssh, password prompts and `claude` all work, because it is a
 * pseudo-terminal rather than a pipe.
 *
 * What it is NOT: a way for a model to run commands. Input arrives only from
 * keystrokes in the window (the `pty_write` IPC, which the trusted-sender
 * check limits to the app page). No MCP tool, agent or chat action writes
 * here. The assistant's own command runner stays electron/terminal.cjs, with
 * its proposal-and-Run rule and its refusal list.
 */
const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");
const shellEnv = require("./shell-env.cjs");

let ptyLib = null;
function lib() {
  if (ptyLib) return ptyLib;
  // pnpm leaves node-pty's macOS helper without its executable bit; a packaged
  // app has it set at install (scripts/fix-pty.cjs). Repair it here too when
  // the file is writable, so a development checkout never fails mysteriously.
  try { require(path.join(__dirname, "..", "scripts", "fix-pty.cjs")).fix(path.join(__dirname, "..")); } catch { /* packaged: scripts/ is not shipped */ }
  ptyLib = require("node-pty");
  return ptyLib;
}

/** The person's shell, started as a login shell so their profile runs. */
function defaultShell() {
  if (process.platform === "win32") {
    const pwsh = ["C:\\Program Files\\PowerShell\\7\\pwsh.exe"].find((p) => fs.existsSync(p));
    return { file: pwsh || "powershell.exe", args: ["-NoLogo"] };
  }
  const file = process.env.SHELL && fs.existsSync(process.env.SHELL) ? process.env.SHELL : (fs.existsSync("/bin/zsh") ? "/bin/zsh" : "/bin/bash");
  return { file, args: ["-l"] };
}

const MAX_TERMINALS = 12;
/** Output kept per terminal so a tab reopened after a view switch shows what it had. */
const SCROLLBACK_BYTES = 256 * 1024;

class Terminals {
  /** send(event, payload) delivers to the window. */
  constructor(send) {
    this.send = send;
    this.map = new Map();
    this.next = 1;
  }

  async open({ cwd, cols = 100, rows = 30, name } = {}) {
    if (this.map.size >= MAX_TERMINALS) throw new Error(`${MAX_TERMINALS} terminals are open already. Close one first.`);
    const where = cwd && fs.existsSync(cwd) ? cwd : os.homedir();
    const { file, args } = defaultShell();
    const env = await shellEnv.env({ TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "ForgeAI" });
    delete env.ELECTRON_RUN_AS_NODE;
    const p = lib().spawn(file, args, { name: "xterm-256color", cols: clamp(cols, 20, 500), rows: clamp(rows, 5, 200), cwd: where, env });
    const id = `t${this.next++}`;
    const t = { id, p, cwd: where, title: name || path.basename(file), buf: "", exited: null };
    p.onData((d) => {
      t.buf = (t.buf + d).slice(-SCROLLBACK_BYTES);
      this.send("pty://data", { id, data: d });
    });
    p.onExit(({ exitCode, signal }) => {
      t.exited = { exitCode, signal };
      this.send("pty://exit", { id, exitCode, signal });
    });
    this.map.set(id, t);
    return this.describe(t);
  }

  describe(t) { return { id: t.id, cwd: t.cwd, title: t.title, pid: t.p.pid, exited: t.exited }; }
  list() { return [...this.map.values()].map((t) => this.describe(t)); }
  get(id) { const t = this.map.get(id); if (!t) throw new Error("That terminal is closed."); return t; }

  write(id, data) {
    const t = this.get(id);
    if (t.exited) return false;
    t.p.write(String(data));
    return true;
  }

  resize(id, cols, rows) {
    const t = this.get(id);
    if (!t.exited) t.p.resize(clamp(cols, 20, 500), clamp(rows, 5, 200));
    return true;
  }

  /** What the terminal has printed recently, to repaint a tab. */
  scrollback(id) { return this.get(id).buf; }

  close(id) {
    const t = this.map.get(id);
    if (!t) return false;
    try { t.p.kill(); } catch { /* already gone */ }
    this.map.delete(id);
    return true;
  }

  closeAll() { for (const id of [...this.map.keys()]) this.close(id); }
}

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, Math.floor(Number(n) || lo)));

module.exports = { Terminals, defaultShell, MAX_TERMINALS };
