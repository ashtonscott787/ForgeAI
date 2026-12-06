/**
 * A project folder the person has opened, and the files in it.
 *
 * Rules, before the code:
 *
 * 1. Every path is relative to the open folder and must stay inside it. A path
 *    that climbs out ("../"), is absolute, or reaches outside through a
 *    symbolic link is refused. The renderer only ever names files relative to
 *    the root it was given; it never hands the main process an absolute path.
 * 2. Nothing is permanently deleted. "Delete" moves to the system Trash, so a
 *    mistake costs one trip to the Bin, not the file.
 * 3. Writes are atomic: written beside the file, then renamed over it, so a
 *    crash mid-save leaves the old file, never half of the new one.
 * 4. Large and binary files are described, not loaded into the editor.
 *
 * Opening a folder is always the person's choice, made in a system dialog.
 */
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");

/** Files the editor will open. Larger ones are reported, not read. */
const MAX_EDIT_BYTES = 5 * 1024 * 1024;
/** Folders listed but never descended into automatically, and hidden noise. */
const HEAVY = new Set(["node_modules", ".venv", "venv", "__pycache__", "dist", "build", ".next", "target", ".turbo", ".cache", "Pods", "DerivedData"]);
const HIDDEN = new Set([".git", ".DS_Store", "Thumbs.db", "desktop.ini"]);

class WorkspaceError extends Error {}

/** Resolves a relative path inside root, or throws. Does not touch the disk. */
function inside(root, rel = "") {
  if (typeof rel !== "string") throw new WorkspaceError("A file path must be text.");
  if (rel.includes("\0")) throw new WorkspaceError("That path is not valid.");
  if (path.isAbsolute(rel) || /^[a-zA-Z]:/.test(rel)) throw new WorkspaceError("Paths are relative to the open folder.");
  const abs = path.resolve(root, rel);
  const back = path.relative(root, abs);
  if (back === ".." || back.startsWith(".." + path.sep) || path.isAbsolute(back)) {
    throw new WorkspaceError("That path is outside the open folder.");
  }
  return abs;
}

/**
 * The same, and also refuses a path whose nearest existing ancestor resolves,
 * through symbolic links, to somewhere outside the folder.
 */
async function insideReal(root, rel = "") {
  const abs = inside(root, rel);
  const realRoot = await fsp.realpath(root);
  let probe = abs;
  for (;;) {
    try {
      const real = await fsp.realpath(probe);
      const back = path.relative(realRoot, real);
      if (back === ".." || back.startsWith(".." + path.sep) || path.isAbsolute(back)) {
        throw new WorkspaceError("That path leads outside the open folder through a link.");
      }
      return abs;
    } catch (e) {
      if (e instanceof WorkspaceError) throw e;
      if (e.code !== "ENOENT") throw e;
      const up = path.dirname(probe);
      if (up === probe) return abs;
      probe = up;
    }
  }
}

const toRel = (root, abs) => path.relative(root, abs).split(path.sep).join("/");

/** One folder's entries: folders first, then files, each alphabetically. */
async function list(root, rel = "") {
  const dir = await insideReal(root, rel);
  const ents = await fsp.readdir(dir, { withFileTypes: true });
  const out = [];
  for (const e of ents) {
    if (HIDDEN.has(e.name)) continue;
    const abs = path.join(dir, e.name);
    let kind = e.isDirectory() ? "dir" : e.isFile() ? "file" : e.isSymbolicLink() ? "link" : "other";
    if (kind === "link") {
      try { kind = (await fsp.stat(abs)).isDirectory() ? "dir" : "file"; } catch { kind = "broken"; }
    }
    if (kind === "other") continue;
    out.push({ name: e.name, path: toRel(root, abs), kind, heavy: kind === "dir" && HEAVY.has(e.name) });
  }
  out.sort((a, b) => (a.kind === "dir") === (b.kind === "dir")
    ? a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" })
    : a.kind === "dir" ? -1 : 1);
  return out;
}

/** Looks at the first 8 KB: a NUL byte means binary, as git decides it. */
function looksBinary(buf) {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

async function read(root, rel) {
  const abs = await insideReal(root, rel);
  const st = await fsp.stat(abs);
  if (!st.isFile()) throw new WorkspaceError("That is not a file.");
  if (st.size > MAX_EDIT_BYTES) {
    return { path: toRel(root, abs), size: st.size, mtimeMs: st.mtimeMs, tooLarge: true, binary: false, text: null };
  }
  const buf = await fsp.readFile(abs);
  if (looksBinary(buf)) return { path: toRel(root, abs), size: st.size, mtimeMs: st.mtimeMs, tooLarge: false, binary: true, text: null };
  // A byte-order mark is kept out of the editor and put back on save.
  const bom = buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  const text = buf.toString("utf8", bom ? 3 : 0);
  const eol = /\r\n/.test(text.slice(0, 20000)) ? "crlf" : "lf";
  return { path: toRel(root, abs), size: st.size, mtimeMs: st.mtimeMs, tooLarge: false, binary: false, text, bom, eol };
}

/**
 * Saves text. `expectMtimeMs`, when given, refuses to overwrite a file that
 * changed on disk since it was opened (another editor, git, or an AI session),
 * so nobody's work is silently lost.
 */
async function write(root, rel, text, { expectMtimeMs, bom = false } = {}) {
  if (typeof text !== "string") throw new WorkspaceError("Only text can be saved here.");
  if (Buffer.byteLength(text) > MAX_EDIT_BYTES) throw new WorkspaceError("That is too large to save from the editor.");
  const abs = await insideReal(root, rel);
  let mode;
  try {
    const st = await fsp.stat(abs);
    if (!st.isFile()) throw new WorkspaceError("That is not a file.");
    if (expectMtimeMs !== undefined && Math.abs(st.mtimeMs - expectMtimeMs) > 1) {
      throw new WorkspaceError("This file changed on disk after you opened it. Reload it, or save under another name.");
    }
    mode = st.mode;
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  const tmp = path.join(path.dirname(abs), `.${path.basename(abs)}.forge-${process.pid}-${Date.now()}.tmp`);
  const data = bom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, "utf8")]) : Buffer.from(text, "utf8");
  await fsp.writeFile(tmp, data, mode ? { mode } : undefined);
  try {
    await fsp.rename(tmp, abs);
  } catch (e) {
    await fsp.rm(tmp, { force: true });
    throw e;
  }
  const st = await fsp.stat(abs);
  return { path: toRel(root, abs), size: st.size, mtimeMs: st.mtimeMs };
}

/** A name for a new file or folder: one segment, nothing that means "elsewhere". */
function checkName(name) {
  const n = String(name ?? "").trim();
  if (!n || n === "." || n === ".." || /[\\/\0]/.test(n)) throw new WorkspaceError("Give a name without slashes.");
  if (process.platform === "win32" && /[<>:"|?*]/.test(n)) throw new WorkspaceError("Windows does not allow < > : \" | ? * in names.");
  return n;
}

async function create(root, parentRel, name, kind) {
  const parent = await insideReal(root, parentRel || "");
  const abs = await insideReal(root, toRel(root, path.join(parent, checkName(name))));
  if (fs.existsSync(abs)) throw new WorkspaceError("Something with that name is already there.");
  if (kind === "dir") await fsp.mkdir(abs);
  else await fsp.writeFile(abs, "", { flag: "wx" });
  return { path: toRel(root, abs), kind: kind === "dir" ? "dir" : "file" };
}

async function rename(root, rel, newName) {
  const abs = await insideReal(root, rel);
  if (abs === path.resolve(root)) throw new WorkspaceError("The open folder itself cannot be renamed here.");
  const dest = await insideReal(root, toRel(root, path.join(path.dirname(abs), checkName(newName))));
  if (fs.existsSync(dest) && dest.toLowerCase() !== abs.toLowerCase()) throw new WorkspaceError("Something with that name is already there.");
  await fsp.rename(abs, dest);
  return { path: toRel(root, dest) };
}

/** Moves to the Trash through the function given (Electron's shell.trashItem). */
async function trash(root, rel, trashItem) {
  const abs = await insideReal(root, rel);
  if (abs === path.resolve(root)) throw new WorkspaceError("The open folder itself cannot be deleted here.");
  if (!fs.existsSync(abs)) throw new WorkspaceError("That is already gone.");
  await trashItem(abs);
  return { path: toRel(root, abs) };
}

/**
 * Finds files by name, for quick open. Walks breadth-first, skips the heavy
 * folders and anything hidden, and stops at a limit so a huge folder cannot
 * hang the app.
 */
async function find(root, query, { limit = 200, maxVisited = 50000 } = {}) {
  const q = String(query || "").toLowerCase();
  const out = [];
  const queue = [""];
  let visited = 0;
  while (queue.length && out.length < limit && visited < maxVisited) {
    const rel = queue.shift();
    let ents;
    try { ents = await list(root, rel); } catch { continue; }
    for (const e of ents) {
      visited++;
      if (e.kind === "dir") { if (!e.heavy && !e.name.startsWith(".")) queue.push(e.path); continue; }
      if (!q || e.path.toLowerCase().includes(q)) out.push(e.path);
      if (out.length >= limit) break;
    }
  }
  return out;
}

/** Recently opened folders, newest first, without duplicates or ones that are gone. */
function remember(recent, folder, max = 12) {
  const list_ = [folder, ...(Array.isArray(recent) ? recent : []).filter((f) => f !== folder)];
  return list_.filter((f) => typeof f === "string" && fs.existsSync(f)).slice(0, max);
}

module.exports = { inside, insideReal, list, read, write, create, rename, trash, find, remember, looksBinary, WorkspaceError, MAX_EDIT_BYTES, HEAVY };
