// Git for the Code view, against a real repository made in a temporary folder.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const git = require("../electron/git.cjs");

const hasGit = (() => { try { execFileSync("git", ["--version"]); return true; } catch { return false; } })();

function repo() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "forge-git-")));
  const g = (...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" });
  g("init", "-q", "-b", "main");
  g("config", "user.name", "Forge Test");
  g("config", "user.email", "test@example.invalid");
  g("config", "commit.gpgsign", "false");
  return { dir, g };
}

test("parses porcelain v2: branch, ahead/behind, changed, renamed, conflicted and untracked", () => {
  const out = [
    "# branch.oid abc123", "# branch.head feature/x", "# branch.upstream origin/feature/x", "# branch.ab +2 -1",
    "1 .M N... 100644 100644 100644 aaa bbb src/a file.ts",
    "2 R. N... 100644 100644 100644 aaa bbb R100 new.ts", "old.ts",
    "u UU N... 100644 100644 100644 100644 a b c both.ts",
    "? notes.md", "",
  ].join("\0");
  const s = git.parseStatus(out);
  assert.equal(s.branch, "feature/x");
  assert.equal(s.upstream, "origin/feature/x");
  assert.deepEqual([s.ahead, s.behind], [2, 1]);
  assert.deepEqual(s.files.map((f) => [f.path, f.index, f.worktree]), [
    ["src/a file.ts", ".", "M"], ["new.ts", "R", "."], ["both.ts", "U", "U"], ["notes.md", ".", "?"],
  ]);
  assert.equal(s.files[1].orig, "old.ts");
  assert.equal(s.files[2].conflict, true);
  assert.equal(s.files[3].untracked, true);
});

test("clone addresses: GitHub shorthand, https, ssh; anything else refused", () => {
  assert.equal(git.cloneUrl("ashtonscott787/ForgeAI"), "https://github.com/ashtonscott787/ForgeAI.git");
  assert.equal(git.cloneUrl("git@github.com:a/b.git"), "git@github.com:a/b.git");
  assert.equal(git.cloneUrl("https://github.com/a/b"), "https://github.com/a/b");
  for (const bad of ["--upload-pack=touch /tmp/x", "file:///etc", "ext::sh -c x", "http://insecure/x"]) {
    assert.throws(() => git.cloneUrl(bad), git.GitError, bad);
  }
});

test("common failures are explained as what to do", () => {
  assert.match(git.explain("fatal: could not read Username for 'https://github.com': terminal prompts disabled"), /Sign in to GitHub/);
  assert.match(git.explain("! [rejected] main -> main (fetch first)"), /Pull first/);
  assert.match(git.explain("Please tell me who you are."), /git config --global user.name/);
});

test("a folder that is not a repository says so", { skip: !hasGit }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "forge-nogit-"));
  assert.deepEqual(await git.status(dir), { repo: false });
});

test("stage, unstage before the first commit, commit, then log", { skip: !hasGit }, async () => {
  const { dir } = repo();
  fs.writeFileSync(path.join(dir, "a.txt"), "one\n");
  let s = await git.status(dir);
  assert.equal(s.repo, true);
  assert.equal(s.branch, "main");
  assert.deepEqual(s.files.map((f) => [f.path, f.untracked]), [["a.txt", true]]);
  s = await git.stage(dir, ["a.txt"]);
  assert.equal(s.files[0].index, "A");
  s = await git.unstage(dir, ["a.txt"]);
  assert.equal(s.files[0].untracked, true, "unstaging works with no HEAD yet");
  await git.stage(dir, ["a.txt"]);
  await assert.rejects(git.commit(dir, "   "), /commit message/);
  s = await git.commit(dir, 'First "commit"; $(echo not run)');
  assert.deepEqual(s.files, []);
  const l = await git.log(dir);
  assert.equal(l[0].subject, 'First "commit"; $(echo not run)', "the message is taken literally");
});

test("status inside a subfolder is relative to that folder and leaves out the rest", { skip: !hasGit }, async () => {
  const { dir, g } = repo();
  fs.mkdirSync(path.join(dir, "app"));
  fs.writeFileSync(path.join(dir, "app", "x.ts"), "1");
  fs.writeFileSync(path.join(dir, "top.txt"), "1");
  g("add", "-A");
  g("commit", "-qm", "init");
  fs.writeFileSync(path.join(dir, "app", "x.ts"), "2");
  fs.writeFileSync(path.join(dir, "top.txt"), "2");
  const s = await git.status(path.join(dir, "app"));
  assert.deepEqual(s.files.map((f) => f.path), ["x.ts"]);
  assert.equal(await git.original(path.join(dir, "app"), "x.ts", "HEAD"), "1", "the committed text, for the diff");
});

test("branches: create, list, switch; bad names refused", { skip: !hasGit }, async () => {
  const { dir, g } = repo();
  fs.writeFileSync(path.join(dir, "a"), "1");
  g("add", "-A");
  g("commit", "-qm", "init");
  await git.switchTo(dir, "feature/workspace", { create: true });
  let b = await git.branches(dir);
  assert.deepEqual(b.local.map((x) => [x.name, x.current]).sort(), [["feature/workspace", true], ["main", false]]);
  await git.switchTo(dir, "main");
  b = await git.branches(dir);
  assert.equal(b.local.find((x) => x.current).name, "main");
  for (const bad of ["-D", "a..b", "has space", ""]) await assert.rejects(git.switchTo(dir, bad), git.GitError, bad);
});

test("pushing with no remote explains, and nothing destructive is exported", { skip: !hasGit }, async () => {
  const { dir, g } = repo();
  fs.writeFileSync(path.join(dir, "a"), "1");
  g("add", "-A");
  g("commit", "-qm", "init");
  await assert.rejects(git.push(dir));
  for (const name of ["reset", "clean", "discard", "forcePush", "checkoutFile"]) assert.equal(git[name], undefined, name);
});

test("the GitHub slug is read from origin", { skip: !hasGit }, async () => {
  const { dir, g } = repo();
  assert.equal(await git.githubSlug(dir), null);
  g("remote", "add", "origin", "https://github.com/owner/repo.git");
  assert.equal(await git.githubSlug(dir), "owner/repo");
  g("remote", "set-url", "origin", "git@github.com:owner/other.git");
  assert.equal(await git.githubSlug(dir), "owner/other");
});
