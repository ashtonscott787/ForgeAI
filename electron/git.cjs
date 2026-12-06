/**
 * Git and GitHub for the open folder, through the person's own `git` and `gh`.
 *
 * - Every call is execFile with an argument list: no shell, so nothing in a
 *   file name, branch name or commit message can become a command.
 * - Git never waits on a terminal prompt (GIT_TERMINAL_PROMPT=0). When a push
 *   needs a login, the error says how to sign in instead of hanging.
 * - Signing in to GitHub is the GitHub CLI's job (`gh auth login`), so Forge AI
 *   never stores a GitHub password or token of its own.
 * - Nothing here throws away work: there is no reset, no force push, no clean
 *   and no discard. Those stay in the terminal, where a person types them.
 */
const { execFile } = require("node:child_process");
const shellEnv = require("./shell-env.cjs");

class GitError extends Error {
  constructor(message, { code, stderr } = {}) { super(message); this.code = code; this.stderr = stderr; }
}

const MAX_OUT = 32 * 1024 * 1024;

function run(bin, cwd, args, { input, timeoutMs = 60000, env: extra = {} } = {}) {
  return shellEnv.env({ GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GH_PROMPT_DISABLED: "1", ...extra }).then((env) => new Promise((resolve, reject) => {
    const child = execFile(bin, args, { cwd, env, timeout: timeoutMs, maxBuffer: MAX_OUT, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        if (err.code === "ENOENT") {
          reject(new GitError(bin === "gh"
            ? "The GitHub CLI (gh) is not installed. Install it from https://cli.github.com, then press Sign in to GitHub."
            : "Git is not installed. On a Mac, run `xcode-select --install` in the terminal; on Windows, install it from https://git-scm.com.", { code: "missing" }));
          return;
        }
        const text = String(stderr || stdout || err.message).trim();
        reject(new GitError(explain(text) || text, { code: err.code, stderr: text }));
        return;
      }
      resolve(String(stdout));
    });
    if (input !== undefined) { child.stdin.end(input); }
  }));
}

/** Turns git's most common failures into what to do about them. */
function explain(text) {
  if (/could not read Username|Authentication failed|terminal prompts disabled|Permission denied \(publickey\)/i.test(text)) {
    return "GitHub asked for a login. Press Sign in to GitHub (or run `gh auth login` in the terminal), then try again.";
  }
  if (/not a git repository/i.test(text)) return "This folder is not a Git repository yet. Press Start a repository to make it one.";
  if (/Please tell me who you are|user\.email/i.test(text)) {
    return "Git does not know your name and email yet. In the terminal run: git config --global user.name \"Your Name\" and git config --global user.email you@example.com";
  }
  if (/non-fast-forward|fetch first|rejected/i.test(text)) return "GitHub has commits you do not have yet. Pull first, then push.";
  if (/Not possible to fast-forward|diverging branches/i.test(text)) return "Your branch and GitHub's have both changed. Resolve it in the terminal (git pull --rebase or git merge), so nothing is lost by accident.";
  if (/nothing to commit/i.test(text)) return "There is nothing staged to commit.";
  return null;
}

const git = (cwd, args, opts) => run("git", cwd, args, opts);
const gh = (cwd, args, opts) => run("gh", cwd, args, opts);

/**
 * Parses `git status --porcelain=v2 --branch -z`.
 * Returns { branch, oid, upstream, ahead, behind, files: [{ path, orig, index, worktree, conflict, untracked }] }.
 */
function parseStatus(out) {
  const res = { branch: null, oid: null, upstream: null, ahead: 0, behind: 0, files: [] };
  const parts = String(out).split("\0");
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (!p) continue;
    if (p.startsWith("# ")) {
      const [, key, ...rest] = p.split(" ");
      const val = rest.join(" ");
      if (key === "branch.head") res.branch = val === "(detached)" ? null : val;
      else if (key === "branch.oid") res.oid = val === "(initial)" ? null : val;
      else if (key === "branch.upstream") res.upstream = val;
      else if (key === "branch.ab") {
        const m = val.match(/\+(\d+) -(\d+)/);
        if (m) { res.ahead = Number(m[1]); res.behind = Number(m[2]); }
      }
      continue;
    }
    const kind = p[0];
    if (kind === "1") {
      const f = p.split(" ");
      res.files.push({ path: f.slice(8).join(" "), orig: null, index: f[1][0], worktree: f[1][1], conflict: false, untracked: false });
    } else if (kind === "2") {
      const f = p.split(" ");
      res.files.push({ path: f.slice(9).join(" "), orig: parts[++i] || null, index: f[1][0], worktree: f[1][1], conflict: false, untracked: false });
    } else if (kind === "u") {
      const f = p.split(" ");
      res.files.push({ path: f.slice(10).join(" "), orig: null, index: f[1][0], worktree: f[1][1], conflict: true, untracked: false });
    } else if (kind === "?") {
      res.files.push({ path: p.slice(2), orig: null, index: ".", worktree: "?", conflict: false, untracked: true });
    }
  }
  return res;
}

/** Is root inside a repository? Returns its top folder, or null. */
async function top(root) {
  try { return (await git(root, ["rev-parse", "--show-toplevel"], { timeoutMs: 10000 })).trim(); } catch { return null; }
}

/**
 * Status, with paths relative to root (the open folder), which may be a
 * subfolder of the repository. Files outside root are left out.
 */
async function status(root) {
  const t = await top(root);
  if (!t) return { repo: false };
  // --porcelain paths are relative to the repository top; ask from there, then re-base.
  const out = await git(root, ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"], { timeoutMs: 30000 });
  const s = parseStatus(out);
  const prefix = (await git(root, ["rev-parse", "--show-prefix"], { timeoutMs: 10000 })).trim();
  const files = s.files
    .filter((f) => f.path.startsWith(prefix))
    .map((f) => ({ ...f, path: f.path.slice(prefix.length), orig: f.orig && f.orig.startsWith(prefix) ? f.orig.slice(prefix.length) : f.orig }));
  return { repo: true, top: t, ...s, files };
}

/** The committed (HEAD) or staged (INDEX) text of a file, for a side-by-side diff. */
async function original(root, rel, which = "HEAD") {
  const spec = which === "INDEX" ? `:./${rel}` : `HEAD:./${rel}`;
  try { return await git(root, ["show", spec], { timeoutMs: 15000 }); } catch { return ""; }
}

const paths = (list) => {
  const l = (Array.isArray(list) ? list : [list]).map(String).filter(Boolean);
  if (!l.length) throw new GitError("Choose at least one file.");
  if (l.some((p) => p.startsWith("-") && !p.startsWith("./"))) throw new GitError("That file name is not allowed here.");
  return l;
};

async function stage(root, list) { await git(root, ["add", "--", ...paths(list)]); return status(root); }

async function unstage(root, list) {
  const s = await status(root);
  // Before the first commit there is no HEAD to restore from.
  if (s.oid) await git(root, ["restore", "--staged", "--", ...paths(list)]);
  else await git(root, ["rm", "--cached", "-r", "--quiet", "--", ...paths(list)]);
  return status(root);
}

async function commit(root, message, { all = false } = {}) {
  const m = String(message || "").trim();
  if (!m) throw new GitError("Write a commit message first.");
  // -F - reads the message from stdin, so its text is never an argument.
  await git(root, ["commit", ...(all ? ["-a"] : []), "-F", "-"], { input: m + "\n" });
  return status(root);
}

async function checkBranchName(root, name) {
  const n = String(name || "").trim();
  if (!n || n.startsWith("-")) throw new GitError("That is not a valid branch name.");
  try { await git(root, ["check-ref-format", "--branch", n], { timeoutMs: 5000 }); } catch { throw new GitError(`"${n}" is not a valid branch name.`); }
  return n;
}

async function branches(root) {
  const out = await git(root, ["for-each-ref", "--format=%(refname)%00%(HEAD)%00%(upstream:short)%00%(committerdate:relative)", "refs/heads", "refs/remotes"], { timeoutMs: 15000 });
  const local = [];
  const remote = [];
  for (const line of out.split("\n").filter(Boolean)) {
    const [ref, head, upstream, when] = line.split("\0");
    if (ref.startsWith("refs/heads/")) local.push({ name: ref.slice(11), current: head === "*", upstream: upstream || null, when });
    else if (!ref.endsWith("/HEAD")) remote.push({ name: ref.slice(13), when });
  }
  return { local, remote };
}

async function switchTo(root, name, { create = false } = {}) {
  const n = await checkBranchName(root, name);
  await git(root, ["switch", ...(create ? ["-c"] : []), n]);
  return status(root);
}

async function fetch(root) { await git(root, ["fetch", "--prune"], { timeoutMs: 120000 }); return status(root); }
async function pull(root) { await git(root, ["pull", "--ff-only"], { timeoutMs: 120000 }); return status(root); }

async function push(root) {
  const s = await status(root);
  if (!s.branch) throw new GitError("You are not on a branch. Switch to one before pushing.");
  await git(root, s.upstream ? ["push"] : ["push", "-u", "origin", "HEAD"], { timeoutMs: 120000 });
  return status(root);
}

async function log(root, n = 40) {
  try {
    const out = await git(root, ["log", `-n${Math.min(Math.max(1, Number(n) || 40), 200)}`, "--pretty=format:%H%x00%an%x00%ar%x00%s"], { timeoutMs: 15000 });
    return out.split("\n").filter(Boolean).map((l) => { const [hash, author, when, subject] = l.split("\0"); return { hash, author, when, subject }; });
  } catch { return []; }
}

async function init(root) { await git(root, ["init"]); return status(root); }

/** Accepts https://, ssh://, git@host:owner/repo and a GitHub owner/name shorthand. */
function cloneUrl(input) {
  const s = String(input || "").trim();
  if (/^[\w.-]+\/[\w.-]+$/.test(s)) return `https://github.com/${s}.git`;
  if (/^https:\/\/[^\s]+$/.test(s) || /^ssh:\/\/[^\s]+$/.test(s) || /^git@[\w.-]+:[\w./-]+$/.test(s)) return s;
  throw new GitError("Give a repository address (https://github.com/owner/name) or owner/name.");
}

/** Clones into parent/<name>. The parent was picked by the person in a dialog. */
async function clone(parent, input, name) {
  const url = cloneUrl(input);
  const dir = String(name || url.replace(/\.git$/, "").split(/[/:]/).pop() || "").trim();
  if (!dir || /[\\/\0]/.test(dir) || dir === "." || dir === "..") throw new GitError("That folder name is not valid.");
  await git(parent, ["clone", "--", url, dir], { timeoutMs: 15 * 60000 });
  return require("node:path").join(parent, dir);
}

/** owner/name of the origin remote when it is on GitHub, else null. */
async function githubSlug(root) {
  let url;
  try { url = (await git(root, ["remote", "get-url", "origin"], { timeoutMs: 10000 })).trim(); } catch { return null; }
  const m = url.match(/github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/);
  return m ? m[1] : null;
}

// ── GitHub, through the GitHub CLI ──────────────────────────
async function ghStatus(root) {
  try {
    const out = await gh(root, ["auth", "status", "--hostname", "github.com"], { timeoutMs: 15000 });
    const m = out.match(/account\s+(\S+)/) || out.match(/as\s+(\S+)/);
    return { installed: true, signedIn: true, user: m ? m[1] : null };
  } catch (e) {
    if (e.code === "missing") return { installed: false, signedIn: false, user: null };
    // gh writes its status to stderr and exits 1 when signed out.
    const m = String(e.stderr || "").match(/account\s+(\S+)/);
    if (m && !/not logged|no accounts/i.test(e.stderr)) return { installed: true, signedIn: true, user: m[1] };
    return { installed: true, signedIn: false, user: null };
  }
}

async function ghRepos(root) {
  const out = await gh(root, ["repo", "list", "--limit", "100", "--json", "nameWithOwner,description,updatedAt,isPrivate"], { timeoutMs: 30000 });
  return JSON.parse(out);
}

async function ghPr(root) {
  try { return JSON.parse(await gh(root, ["pr", "view", "--json", "number,url,state,title,isDraft"], { timeoutMs: 20000 })); } catch { return null; }
}

async function ghPrCreate(root, { title, body, draft = false } = {}) {
  const args = ["pr", "create"];
  if (title) args.push("--title", String(title), "--body", String(body || ""));
  else args.push("--fill");
  if (draft) args.push("--draft");
  const out = await gh(root, args, { timeoutMs: 60000 });
  return { url: out.trim().split("\n").pop() };
}

module.exports = {
  parseStatus, explain, cloneUrl, top, status, original, stage, unstage, commit, branches, switchTo,
  fetch, pull, push, log, init, clone, checkBranchName, githubSlug, ghStatus, ghRepos, ghPr, ghPrCreate, GitError,
};
