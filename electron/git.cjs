/**
 * Git and GitHub for the Code view: the working tree, diffs, commits, branches,
 * and GitHub's pull requests and checks.
 *
 * Everything runs the computer's own `git` (and `gh` for GitHub, if it is
 * installed and signed in), with execFile and an argument list, never a shell,
 * so nothing typed can become a command. A repository is a folder the person
 * chose; every file path is checked to stay inside it.
 *
 * Reading is free. Writing (stage, unstage, commit, pull, push, discard) is a
 * separate function per act, each called only from a button the person pressed.
 * Nothing here force-pushes, rewrites history or deletes a branch.
 */
const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");

const LIMITS = {
  outputBytes: 8 * 1024 * 1024,
  diffChars: 400_000,
  logCount: 200,
  timeoutMs: 60_000,
  message: 10_000,
};
const REF = /^[A-Za-z0-9][A-Za-z0-9._\/-]{0,199}$/;
const HASH = /^[0-9a-f]{4,40}$/i;

function run(cmd, args, cwd, { timeoutMs = LIMITS.timeoutMs, input } = {}) {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, {
      cwd,
      maxBuffer: LIMITS.outputBytes,
      timeout: timeoutMs,
      // No pager, no prompt for a password in a terminal nobody can see, no colour codes.
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_PAGER: "cat", PAGER: "cat", NO_COLOR: "1", GH_PROMPT_DISABLED: "1" },
      windowsHide: true,
    }, (err, stdout, stderr) => {
      if (err && err.code === "ENOENT") return resolve({ ok: false, missing: true, out: "", err: `${cmd} is not installed on this computer.` });
      resolve({ ok: !err, code: err ? err.code : 0, out: String(stdout), err: String(stderr || (err ? err.message : "")).trim() });
    });
    if (input != null) { child.stdin.write(input); child.stdin.end(); }
  });
}

const git = (repo, args, opts) => run("git", ["-c", "core.quotepath=off", ...args], repo, opts);

/** The folder as a repository's top level, or an error saying why not. */
async function open(dir) {
  const d = path.resolve(String(dir || ""));
  if (!dir || !fs.existsSync(d) || !fs.statSync(d).isDirectory()) throw new Error("That folder does not exist.");
  const r = await git(d, ["rev-parse", "--show-toplevel"]);
  if (r.missing) throw new Error(r.err);
  if (!r.ok) throw new Error("That folder is not a git repository.");
  return path.resolve(r.out.trim());
}

/** A path from the renderer, kept inside the repository. */
function inside(repo, rel) {
  const p = String(rel || "");
  if (!p || p.includes("\0")) throw new Error("No file was named.");
  const full = path.resolve(repo, p);
  if (full !== repo && !full.startsWith(repo + path.sep)) throw new Error("That file is outside the repository.");
  return path.relative(repo, full).split(path.sep).join("/");
}

const XY = {
  M: "modified", A: "added", D: "deleted", R: "renamed", C: "copied", U: "conflict", T: "type changed", "?": "untracked",
};

/** Branch, upstream, ahead/behind and every changed file, staged and not. */
async function status(dir) {
  const repo = await open(dir);
  const r = await git(repo, ["status", "--porcelain=v1", "--branch", "-z", "--untracked-files=all"]);
  if (!r.ok) throw new Error(r.err || "git status failed.");
  const parts = r.out.split("\0").filter(Boolean);
  let branch = "", upstream = "", ahead = 0, behind = 0;
  const files = [];
  for (let i = 0; i < parts.length; i++) {
    const line = parts[i];
    if (line.startsWith("## ")) {
      const m = /^## (?:No commits yet on )?([^.\s]+)(?:\.\.\.(\S+))?(?: \[(?:ahead (\d+))?(?:, )?(?:behind (\d+))?\])?/.exec(line);
      if (m) { branch = m[1]; upstream = m[2] || ""; ahead = Number(m[3] || 0); behind = Number(m[4] || 0); }
      continue;
    }
    const x = line[0], y = line[1];
    const file = line.slice(3);
    let from = "";
    if (x === "R" || x === "C") from = parts[++i] || "";
    files.push({
      path: file,
      from,
      staged: x !== " " && x !== "?",
      unstaged: y !== " ",
      kind: XY[x === " " || x === "?" ? y : x] || "changed",
    });
  }
  const head = await git(repo, ["log", "-1", "--format=%h %s"]);
  return { repo, name: path.basename(repo), branch, upstream, ahead, behind, files, head: head.ok ? head.out.trim() : "" };
}

/** The diff of one file: staged, or the working tree against the index. Untracked files are shown whole. */
async function diff(dir, file, { staged = false } = {}) {
  const repo = await open(dir);
  const rel = inside(repo, file);
  let r = await git(repo, ["diff", "--no-color", "--no-ext-diff", ...(staged ? ["--cached"] : []), "--", rel]);
  if (r.ok && !r.out && !staged) {
    // Untracked: git shows nothing, so show it as a new file.
    r = await git(repo, ["diff", "--no-color", "--no-index", "--", "/dev/null", rel]);
    // --no-index exits 1 when there is a difference, which is the point.
    if (r.out) r.ok = true;
  }
  if (!r.ok && !r.out) throw new Error(r.err || "git diff failed.");
  return r.out.slice(0, LIMITS.diffChars);
}

const SEP = "\x1f";

/** Commits on the current branch (or a named ref), newest first. */
async function log(dir, { ref = "", count = 60 } = {}) {
  const repo = await open(dir);
  if (ref && !REF.test(ref)) throw new Error("That is not a branch name.");
  const n = Math.min(LIMITS.logCount, Math.max(1, Number(count) || 60));
  const r = await git(repo, ["log", `-${n}`, `--format=%H${SEP}%h${SEP}%an${SEP}%ae${SEP}%aI${SEP}%D${SEP}%s`, ...(ref ? [ref] : [])]);
  if (!r.ok) return [];
  return r.out.split("\n").filter(Boolean).map((l) => {
    const [hash, short, author, email, date, refs, subject] = l.split(SEP);
    return { hash, short, author, email, date, refs: refs ? refs.split(", ") : [], subject };
  });
}

/** One commit: its message, the files it touched, and its patch. */
async function show(dir, hash) {
  const repo = await open(dir);
  if (!HASH.test(String(hash))) throw new Error("That is not a commit.");
  const meta = await git(repo, ["show", "-s", `--format=%H${SEP}%an${SEP}%aI${SEP}%B`, hash]);
  if (!meta.ok) throw new Error(meta.err || "No such commit.");
  const [full, author, date, body] = meta.out.split(SEP);
  const stat = await git(repo, ["show", "--format=", "--numstat", hash]);
  const files = stat.out.split("\n").filter(Boolean).map((l) => {
    const [add, del, p] = l.split("\t");
    return { path: p, added: add === "-" ? null : Number(add), deleted: del === "-" ? null : Number(del) };
  });
  const patch = await git(repo, ["show", "--format=", "--no-color", "--no-ext-diff", hash]);
  return { hash: full, author, date, message: (body || "").trim(), files, patch: patch.out.slice(0, LIMITS.diffChars) };
}

async function branches(dir) {
  const repo = await open(dir);
  const r = await git(repo, ["branch", "--all", "--format=%(refname:short)\t%(HEAD)\t%(upstream:short)"]);
  return r.out.split("\n").filter(Boolean).map((l) => {
    const [name, head, upstream] = l.split("\t");
    return { name, current: head === "*", upstream: upstream || "" };
  });
}

/** The tracked files, for the coding assistant to choose from. */
async function files(dir) {
  const repo = await open(dir);
  // Tracked files and new ones not yet added, as an editor's file tree shows them (ignored ones left out).
  const r = await git(repo, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
  return [...new Set(r.out.split("\0").filter(Boolean))].slice(0, 20_000);
}

/** The most an editor opens whole. Anything bigger opens read only, so a save can never cut it short. */
const EDIT_MAX = 2_000_000;

/** One file for the editor: its text, when it last changed, and whether it can be saved back. */
async function openForEdit(dir, file) {
  const repo = await open(dir);
  const rel = inside(repo, file);
  const full = path.join(repo, rel);
  if (!fs.existsSync(full)) return { path: rel, missing: true, text: "", mtime: 0, readOnly: true };
  const st = fs.statSync(full);
  if (!st.isFile()) throw new Error(`${rel} is not a file.`);
  const fd = fs.openSync(full, "r");
  const buf = Buffer.alloc(Math.min(st.size, EDIT_MAX));
  try { fs.readSync(fd, buf, 0, buf.length, 0); } finally { fs.closeSync(fd); }
  if (buf.includes(0)) return { path: rel, binary: true, text: "", mtime: st.mtimeMs, readOnly: true, size: st.size };
  const truncated = st.size > EDIT_MAX;
  return { path: rel, text: buf.toString("utf8"), mtime: st.mtimeMs, readOnly: truncated, truncated, size: st.size };
}

/**
 * Saves the editor's text. `mtime` is when the file had last changed as the
 * editor opened it: if it has changed since (an assistant, another editor, a
 * pull), the save is refused rather than overwriting that change.
 */
async function saveFromEdit(dir, file, text, mtime) {
  const repo = await open(dir);
  const rel = inside(repo, file);
  if (rel === ".git" || rel.startsWith(".git/")) throw new Error("Forge AI does not write inside .git.");
  const full = path.join(repo, rel);
  if (fs.existsSync(full) && Number.isFinite(mtime) && mtime > 0 && Math.abs(fs.statSync(full).mtimeMs - mtime) > 1) {
    throw Object.assign(new Error(`${rel} changed on disk since you opened it.`), { code: "CHANGED" });
  }
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, String(text));
  return { path: rel, mtime: fs.statSync(full).mtimeMs };
}

/** One file's text, from the working tree, capped. */
async function read(dir, file, maxChars = 120_000) {
  const repo = await open(dir);
  const rel = inside(repo, file);
  const full = path.join(repo, rel);
  if (!fs.existsSync(full)) return null;
  const buf = fs.readFileSync(full);
  if (buf.includes(0)) return null; // binary
  return buf.toString("utf8").slice(0, maxChars);
}

/** Writes one file in the working tree (the coding assistant's change, once the person applied it). */
async function write(dir, file, text) {
  const repo = await open(dir);
  const rel = inside(repo, file);
  if (rel === ".git" || rel.startsWith(".git/")) throw new Error("Forge AI does not write inside .git.");
  const full = path.join(repo, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, String(text));
  return { path: rel };
}

// ── writes, each from a button ───────────────────────────────

async function stage(dir, paths) {
  const repo = await open(dir);
  const rels = (Array.isArray(paths) ? paths : [paths]).map((p) => inside(repo, p));
  const r = await git(repo, ["add", "--", ...rels]);
  if (!r.ok) throw new Error(r.err);
  return status(repo);
}

async function unstage(dir, paths) {
  const repo = await open(dir);
  const rels = (Array.isArray(paths) ? paths : [paths]).map((p) => inside(repo, p));
  const r = await git(repo, ["restore", "--staged", "--", ...rels]);
  if (!r.ok) throw new Error(r.err);
  return status(repo);
}

/** Throws away the working-tree change to one tracked file. The renderer asks first. */
async function discard(dir, file) {
  const repo = await open(dir);
  const rel = inside(repo, file);
  const r = await git(repo, ["restore", "--worktree", "--", rel]);
  if (!r.ok) throw new Error(r.err);
  return status(repo);
}

async function commit(dir, message) {
  const repo = await open(dir);
  const msg = String(message || "").trim().slice(0, LIMITS.message);
  if (!msg) throw new Error("A commit needs a message.");
  // The message goes in on stdin, so nothing in it is read as an option.
  const r = await git(repo, ["commit", "-F", "-"], { input: msg });
  if (!r.ok) throw new Error(r.err || r.out || "git commit failed.");
  return status(repo);
}

async function pull(dir) {
  const repo = await open(dir);
  const r = await git(repo, ["pull", "--rebase", "--autostash"], { timeoutMs: 180_000 });
  if (!r.ok) throw new Error(r.err || "git pull failed.");
  return status(repo);
}

async function push(dir) {
  const repo = await open(dir);
  const r = await git(repo, ["push"], { timeoutMs: 180_000 });
  if (!r.ok) throw new Error(r.err || "git push failed.");
  return status(repo);
}

async function fetchAll(dir) {
  const repo = await open(dir);
  const r = await git(repo, ["fetch", "--prune"], { timeoutMs: 180_000 });
  if (!r.ok) throw new Error(r.err || "git fetch failed.");
  return status(repo);
}

// ── GitHub, through gh ───────────────────────────────────────

/** Pull requests, recent workflow runs and who gh is signed in as. Absent gh is said, not hidden. */
async function github(dir) {
  const repo = await open(dir);
  const who = await run("gh", ["auth", "status", "--active"], repo, { timeoutMs: 20_000 });
  if (who.missing) return { available: false, why: "GitHub's command line (gh) is not installed. Install it from cli.github.com, then run gh auth login." };
  if (!who.ok) return { available: false, why: "gh is installed but not signed in. Run gh auth login in a terminal." };
  const view = await run("gh", ["repo", "view", "--json", "nameWithOwner,url,defaultBranchRef,visibility"], repo, { timeoutMs: 20_000 });
  if (!view.ok) return { available: false, why: "This repository has no GitHub remote gh can see." };
  const prs = await run("gh", ["pr", "list", "--limit", "30", "--json", "number,title,author,headRefName,isDraft,updatedAt,url,reviewDecision"], repo, { timeoutMs: 30_000 });
  const runs = await run("gh", ["run", "list", "--limit", "15", "--json", "databaseId,displayTitle,workflowName,headBranch,status,conclusion,createdAt,url"], repo, { timeoutMs: 30_000 });
  const parse = (r) => { try { return r.ok ? JSON.parse(r.out) : []; } catch { return []; } };
  let meta = {};
  try { meta = JSON.parse(view.out); } catch { /* shown without it */ }
  return {
    available: true,
    repo: meta.nameWithOwner || "",
    url: meta.url || "",
    defaultBranch: meta.defaultBranchRef?.name || "",
    visibility: meta.visibility || "",
    pulls: parse(prs),
    runs: parse(runs),
  };
}

/**
 * Git projects in the places people keep them (~/code, ~/Code, ~/Developer,
 * ~/Projects, ~/src, ~/GitHub, ~/Documents/GitHub), two folders deep, newest
 * first. Only folders holding a .git are listed; nothing is read inside them.
 */
function findProjects(home = require("node:os").homedir(), { max = 200 } = {}) {
  const roots = ["code", "Code", "Developer", "Projects", "projects", "src", "GitHub", "repos", path.join("Documents", "GitHub")]
    .map((r) => path.join(home, r));
  const seen = new Set();
  const out = [];
  const isRepo = (d) => { try { return fs.existsSync(path.join(d, ".git")); } catch { return false; } };
  const kids = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules").map((e) => path.join(d, e.name)); } catch { return []; } };
  const add = (d) => {
    let real;
    try { real = fs.realpathSync(d); } catch { return; }
    if (seen.has(real.toLowerCase())) return;
    seen.add(real.toLowerCase());
    let mtime = 0;
    try { mtime = fs.statSync(path.join(real, ".git")).mtimeMs; } catch { /* still listed */ }
    out.push({ path: real, name: path.basename(real), parent: path.basename(path.dirname(real)), mtime });
  };
  for (const r of roots) {
    if (isRepo(r)) { add(r); continue; }
    for (const a of kids(r)) {
      if (out.length >= max) break;
      if (isRepo(a)) { add(a); continue; }
      for (const b of kids(a)) { if (isRepo(b)) add(b); if (out.length >= max) break; }
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

module.exports = {
  findProjects,
  openForEdit, saveFromEdit, EDIT_MAX,
  open, inside, status, diff, log, show, branches, files, read, write,
  stage, unstage, discard, commit, pull, push, fetchAll, github, LIMITS,
};
