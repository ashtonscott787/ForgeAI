/**
 * More than one Claude account for Claude Code, each signed in once and kept.
 *
 * Claude Code keeps its sign-in per config folder (CLAUDE_CONFIG_DIR): its own
 * Keychain entry on a Mac, its own credentials file elsewhere. So each account
 * here is a folder of its own under Forge AI's data, signed in through Claude
 * Code's own `claude auth login`, and switching is only choosing which folder
 * the next run uses. Forge AI never sees a password or a token.
 *
 * "This computer's sign-in" is the account Claude Code already uses in the
 * terminal and VS Code (no folder of ours). It is always listed first.
 *
 * With auto-switch on, an account that reaches its plan's limit is set aside
 * until its limit resets and the next signed-in account carries on.
 */
const fs = require("node:fs");
const path = require("node:path");
const { spawn, execFile } = require("node:child_process");

const MAC_ID = "this-computer";
let root = null;
let state = { accounts: [], active: MAC_ID, autoSwitch: true, exhausted: {} };
const listeners = new Set();

const file = () => path.join(root, "claude-accounts.json");
const dirOf = (id) => path.join(root, "claude-accounts", id);

function load(dataRoot) {
  root = dataRoot;
  try {
    const s = JSON.parse(fs.readFileSync(file(), "utf8"));
    state = {
      accounts: Array.isArray(s.accounts) ? s.accounts.filter((a) => a && typeof a.id === "string" && /^[a-z0-9-]{1,40}$/.test(a.id)) : [],
      active: typeof s.active === "string" ? s.active : MAC_ID,
      autoSwitch: s.autoSwitch !== false,
      exhausted: s.exhausted && typeof s.exhausted === "object" ? s.exhausted : {},
    };
  } catch { /* first run */ }
  if (!state.accounts.some((a) => a.id === MAC_ID)) state.accounts.unshift({ id: MAC_ID, label: "This computer's sign-in" });
  if (!state.accounts.some((a) => a.id === state.active)) state.active = MAC_ID;
}

function save() {
  if (!root) return;
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(file(), JSON.stringify(state, null, 2));
  for (const fn of listeners) { try { fn(); } catch { /* a closed window */ } }
}
const onChange = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };

/** The environment a run under this account needs: its config folder, or nothing for this computer's own. */
function envFor(id) {
  if (!id || id === MAC_ID) return {};
  return { CLAUDE_CONFIG_DIR: dirOf(id) };
}

const exhaustedUntil = (id, now = Date.now()) => {
  const t = Number(state.exhausted[id] || 0);
  return t > now ? t : 0;
};

/**
 * When a limit message says the limit resets. Claude Code has written it as an
 * epoch after a bar ("…limit reached|1767225600"), and as a time ("resets 3pm",
 * "resets at 3:30 PM"). Unknown: an hour, then it is tried again.
 */
function resetFrom(message, now = new Date()) {
  const s = String(message || "");
  const epoch = s.match(/\|(\d{10})\b/);
  if (epoch) return Number(epoch[1]) * 1000;
  const t = s.match(/resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i);
  if (t) {
    let h = Number(t[1]) % 24;
    const m = Number(t[2] || 0);
    const ap = (t[3] || "").toLowerCase();
    if (ap === "pm" && h < 12) h += 12;
    if (ap === "am" && h === 12) h = 0;
    const d = new Date(now);
    d.setHours(h, m, 0, 0);
    if (d.getTime() <= now.getTime()) d.setDate(d.getDate() + 1);
    return d.getTime();
  }
  return now.getTime() + 60 * 60_000;
}

/** Marks an account as out of its limit, and returns the next one to use, or null. */
function exhaust(id, message, now = Date.now()) {
  state.exhausted[id] = resetFrom(message, new Date(now));
  const next = nextAfter(id, now);
  if (next && state.autoSwitch) state.active = next;
  save();
  return state.autoSwitch ? next : null;
}

/** The next account, in list order after this one, that is signed in and not out of its limit. */
function nextAfter(id, now = Date.now()) {
  const list = state.accounts;
  const i = Math.max(0, list.findIndex((a) => a.id === id));
  for (let k = 1; k < list.length; k++) {
    const a = list[(i + k) % list.length];
    if (a.signedIn === false) continue;
    if (exhaustedUntil(a.id, now)) continue;
    return a.id;
  }
  return null;
}

/** The order to try accounts in for one run: the active one, then (with auto-switch) the rest. */
function order(now = Date.now()) {
  const first = state.accounts.find((a) => a.id === state.active) || state.accounts[0];
  const rest = state.autoSwitch ? state.accounts.filter((a) => a.id !== first.id && a.signedIn !== false && !exhaustedUntil(a.id, now)) : [];
  return [first, ...rest].map((a) => a.id);
}

function use(id) {
  if (!state.accounts.some((a) => a.id === id)) throw new Error("No such account.");
  state.active = id;
  // Choosing an account by hand is the person saying to try it again.
  delete state.exhausted[id];
  save();
  return list();
}

function setAuto(on) { state.autoSwitch = Boolean(on); save(); return list(); }

function add(label) {
  const name = String(label || "").trim().slice(0, 60) || "Claude account";
  const id = `acct-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  fs.mkdirSync(dirOf(id), { recursive: true });
  state.accounts.push({ id, label: name, signedIn: false });
  save();
  return { id, label: name };
}

function rename(id, label) {
  const a = state.accounts.find((x) => x.id === id);
  if (!a) throw new Error("No such account.");
  a.label = String(label || "").trim().slice(0, 60) || a.label;
  save();
  return list();
}

function list() {
  const now = Date.now();
  return {
    active: state.active,
    autoSwitch: state.autoSwitch,
    accounts: state.accounts.map((a) => ({
      id: a.id,
      label: a.label,
      email: a.email || null,
      org: a.org || null,
      plan: a.plan || null,
      signedIn: a.signedIn ?? null,
      thisComputer: a.id === MAC_ID,
      exhaustedUntil: exhaustedUntil(a.id, now) || null,
    })),
  };
}

/** Asks Claude Code who an account is signed in as, and remembers it. */
function refresh(id, { binary, execFileFn = execFile } = {}) {
  return new Promise((resolve) => {
    const a = state.accounts.find((x) => x.id === id);
    if (!a || !binary) return resolve(null);
    execFileFn(binary, ["auth", "status", "--json"], { timeout: 20_000, env: { ...process.env, ...envFor(id) }, windowsHide: true }, (err, out) => {
      let s = null;
      try { s = JSON.parse(String(out || "")); } catch { /* not signed in, or an old Claude Code */ }
      if (s) {
        a.signedIn = Boolean(s.loggedIn);
        a.email = s.email || null;
        a.org = s.orgName || null;
        a.plan = s.subscriptionType || null;
        save();
      }
      resolve(s);
    });
  });
}

/**
 * Signs an account in through Claude Code's own sign-in: it opens the browser,
 * and finishes when the browser comes back (or when the code it shows is
 * pasted in through `sendCode`). onLine gets what it prints, a URL included.
 */
const logins = new Map();
function login(id, { binary, email, onLine, spawnFn = spawn } = {}) {
  if (!binary) return Promise.reject(new Error("Claude Code is not installed."));
  if (!state.accounts.some((a) => a.id === id)) return Promise.reject(new Error("No such account."));
  logins.get(id)?.kill();
  const args = ["auth", "login", "--claudeai"];
  if (email && /^[^\s@]+@[^\s@]+$/.test(email)) args.push("--email", email);
  if (id !== MAC_ID) fs.mkdirSync(dirOf(id), { recursive: true });
  return new Promise((resolve, reject) => {
    const child = spawnFn(binary, args, { env: { ...process.env, ...envFor(id) }, windowsHide: true });
    logins.set(id, child);
    let buf = "";
    const take = (d) => {
      buf += d;
      const parts = buf.split(/\r?\n/);
      buf = parts.pop() ?? "";
      for (const l of parts) if (l.trim()) onLine?.(l);
      // The paste prompt has no newline after it.
      if (/paste code/i.test(buf)) { onLine?.(buf); buf = ""; }
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("error", (e) => { logins.delete(id); reject(new Error(`Claude Code could not start: ${e.message}`)); });
    child.on("close", async (code) => {
      logins.delete(id);
      if (buf.trim()) onLine?.(buf);
      const s = await refresh(id, { binary });
      if (s?.loggedIn) return resolve(list());
      reject(new Error(code === null ? "Sign-in was stopped." : "Sign-in did not finish."));
    });
  });
}
function sendCode(id, code) {
  const c = logins.get(id);
  if (!c) throw new Error("No sign-in is waiting for a code.");
  c.stdin.write(String(code).trim() + "\n");
  return true;
}
function cancelLogin(id) { logins.get(id)?.kill(); return true; }

/** Signs an account out and forgets it. This computer's own sign-in is only signed out by Claude Code itself. */
function remove(id, { binary, execFileFn = execFile } = {}) {
  if (id === MAC_ID) throw new Error("This computer's sign-in is Claude Code's own; sign out of it in Claude Code.");
  const a = state.accounts.find((x) => x.id === id);
  if (!a) return Promise.resolve(list());
  return new Promise((resolve) => {
    const done = () => {
      try { fs.rmSync(dirOf(id), { recursive: true, force: true }); } catch { /* already gone */ }
      state.accounts = state.accounts.filter((x) => x.id !== id);
      delete state.exhausted[id];
      if (state.active === id) state.active = MAC_ID;
      save();
      resolve(list());
    };
    if (!binary) return done();
    // Signing out clears the Keychain entry that belongs to this folder.
    execFileFn(binary, ["auth", "logout"], { timeout: 20_000, env: { ...process.env, ...envFor(id) }, windowsHide: true }, () => done());
  });
}

module.exports = {
  MAC_ID, load, save, list, add, rename, remove, use, setAuto, refresh, login, sendCode, cancelLogin,
  envFor, order, exhaust, nextAfter, resetFrom, onChange,
  _state: () => state,
};
