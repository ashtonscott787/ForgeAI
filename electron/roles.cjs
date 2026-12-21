/**
 * Who this copy of Forge AI is set up for, and what they may do with it.
 *
 *   full       everything (the default, and the owner's own machine)
 *   developer  limited development: the Code view on the projects they were given, editing and
 *              committing, Claude Code edits; no push, no shell, no changing connections or keys
 *   ask        asks questions: chat, knowledge packs, agents, their own Claude sign-in; no code,
 *              no shell, no changing connections, keys, packs or agents
 *
 * A role is set from a setup file someone with full access made (`makeSetup`), and
 * changed only with the PIN it was locked with. It is guard rails for the people
 * using it, enforced in the main process for every command: not protection from
 * someone who administers the computer, who can edit the file it is kept in.
 */
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const ROLES = {
  full: { label: "Full access", blocks: null },
  developer: {
    label: "Developer (limited)",
    blocks: /^(shell_|server_mode_set|share_set|share_new_token|worker_set|cluster_set|connect_apply|connect_remove|mcp_save|provider_key_save|provider_remove|provider_disconnect|provider_manual_|code_push$|code_open$|setup_make$|set_tier$)/,
  },
  ask: {
    label: "Ask questions",
    blocks: /^(code_|shell_|server_mode_set|share_set|share_new_token|worker_set|cluster_set|connect_apply|connect_remove|mcp_save|provider_key_save|provider_remove|provider_disconnect|provider_manual_|workshop_|set_tier$|delete_model$|knowledge_(create|delete|add_text|add_files|remove_doc|import)$|agent_(save|delete|import|create_forge|duplicate)$|setup_make$)/,
  },
};
/** Views each role sees. Anything not listed is hidden (and its commands refused above). */
const VIEWS = {
  full: null,
  developer: ["chat", "code", "mail", "people", "agents", "models", "memory", "settings"],
  ask: ["chat", "mail", "people", "agents", "models", "memory", "settings"],
};

let root = null;
let state = { role: "full", name: "", pin: null, projects: [], set_at: 0 };
const file = () => path.join(root, "role.json");

function load(dataRoot) {
  root = dataRoot;
  try {
    const s = JSON.parse(fs.readFileSync(file(), "utf8"));
    if (ROLES[s.role]) state = { role: s.role, name: String(s.name || "").slice(0, 80), pin: s.pin || null, projects: Array.isArray(s.projects) ? s.projects.filter((x) => typeof x === "string").slice(0, 50) : [], set_at: Number(s.set_at) || 0 };
  } catch { /* full, the default */ }
}
function save() { fs.mkdirSync(root, { recursive: true }); fs.writeFileSync(file(), JSON.stringify(state, null, 2)); }

const hashPin = (pin, salt = crypto.randomBytes(16).toString("hex")) => ({ salt, hash: crypto.scryptSync(String(pin), salt, 32).toString("hex") });
function pinOk(pin) {
  if (!state.pin) return true;
  try {
    const h = crypto.scryptSync(String(pin ?? ""), state.pin.salt, 32);
    return crypto.timingSafeEqual(h, Buffer.from(state.pin.hash, "hex"));
  } catch { return false; }
}
const validPin = (p) => /^\d{4,8}$/.test(String(p || ""));

/** Whether a command may run under the current role. */
function allows(command) {
  const b = ROLES[state.role]?.blocks;
  return !b || !b.test(command);
}
const refusal = (command) => `Not on this Forge AI: it is set up as "${ROLES[state.role].label}"${state.name ? ` for ${state.name}` : ""}, which can't do that (${command}). Ask whoever set it up.`;

function status() {
  return { role: state.role, label: ROLES[state.role].label, name: state.name, locked: Boolean(state.pin), projects: state.projects, views: VIEWS[state.role], set_at: state.set_at };
}

/** Changes the role by hand: needs the PIN it was locked with, if any. */
function change({ role, pin, newPin, name }) {
  if (!ROLES[role]) throw new Error("No such role.");
  if (!pinOk(pin)) throw new Error("That PIN is not right.");
  if (newPin !== undefined && newPin !== null && newPin !== "" && !validPin(newPin)) throw new Error("A PIN is 4 to 8 digits.");
  state = {
    ...state,
    role,
    name: name !== undefined ? String(name).slice(0, 80) : state.name,
    pin: newPin ? hashPin(newPin) : role === "full" ? null : state.pin,
    projects: role === "full" ? [] : state.projects,
    set_at: Date.now(),
  };
  save();
  return status();
}

// ── setup files ─────────────────────────────────────────────

const FORMAT = "forge-setup";
const VERSION = 1;

/** A setup file: who it is for, their role and PIN, and the packs, agents, projects and connections they get. */
function makeSetup({ name, role, pin, projects = [], packs = [], agents = [], connect = [], by = "" }) {
  if (!ROLES[role]) throw new Error("Pick a role.");
  if (role !== "full" && !validPin(pin)) throw new Error("Lock it with a PIN of 4 to 8 digits, so they can't change their own role.");
  return JSON.stringify({
    format: FORMAT,
    version: VERSION,
    made: new Date().toISOString(),
    by: String(by || "").slice(0, 80),
    name: String(name || "").slice(0, 80),
    role,
    pin: role === "full" || !pin ? null : hashPin(pin),
    projects: role === "developer" ? projects.filter((x) => typeof x === "string" && /^[\w .-]{1,100}$/.test(x)).slice(0, 50) : [],
    connect: connect.filter((x) => ["claude", "vscode", "cursor"].includes(x)),
    packs,
    agents,
  });
}

/** Reads a setup file someone sent. Everything is checked; the packs and agents go through their own importers. */
function readSetup(text) {
  if (typeof text !== "string" || text.length > 200 * 1024 * 1024) throw new Error("That file is too large to be a Forge AI setup.");
  let raw;
  try { raw = JSON.parse(text); } catch { throw new Error("That file is not a Forge AI setup."); }
  if (raw?.format !== FORMAT) throw new Error("That file is not a Forge AI setup.");
  if (Number(raw.version) > VERSION) throw new Error("That setup was made by a newer Forge AI. Update this one first.");
  if (!ROLES[raw.role]) throw new Error("That setup names a role this Forge AI doesn't know.");
  const pin = raw.pin && typeof raw.pin.salt === "string" && /^[a-f0-9]{64}$/.test(String(raw.pin.hash)) ? { salt: raw.pin.salt.slice(0, 64), hash: raw.pin.hash } : null;
  return {
    name: String(raw.name || "").slice(0, 80),
    by: String(raw.by || "").slice(0, 80),
    role: raw.role,
    pin,
    projects: Array.isArray(raw.projects) ? raw.projects.filter((x) => typeof x === "string" && /^[\w .-]{1,100}$/.test(x)).slice(0, 50) : [],
    connect: Array.isArray(raw.connect) ? raw.connect.filter((x) => ["claude", "vscode", "cursor"].includes(x)) : [],
    packs: Array.isArray(raw.packs) ? raw.packs.slice(0, 50) : [],
    agents: Array.isArray(raw.agents) ? raw.agents.slice(0, 50) : [],
  };
}

/**
 * Puts a setup in place. A machine already set up for someone needs its PIN to
 * take another; one at full access takes it without (that is how it is handed over).
 */
function applyRole(setup, { pin } = {}) {
  if (state.role !== "full" && !pinOk(pin)) throw new Error("This Forge AI is already set up for someone. Enter its PIN to replace that.");
  state = { role: setup.role, name: setup.name, pin: setup.pin, projects: setup.projects, set_at: Date.now() };
  save();
  return status();
}

module.exports = { ROLES, VIEWS, load, status, allows, refusal, change, makeSetup, readSetup, applyRole, pinOk, _state: () => state };
