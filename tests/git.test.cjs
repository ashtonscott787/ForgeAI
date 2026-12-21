// The Code view's git: run against a throwaway repository, never a real one.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const git = require("../electron/git.cjs");

function repo() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "forge-git-")));
  const g = (...a) => execFileSync("git", a, { cwd: dir, stdio: "pipe" });
  g("init", "-q", "-b", "main");
  g("config", "user.email", "test@example.invalid");
  g("config", "user.name", "Test");
  fs.writeFileSync(path.join(dir, "a.txt"), "one\n");
  g("add", "a.txt");
  g("commit", "-q", "-m", "First");
  return { dir, g, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test("status lists modified, untracked and staged files, with the branch", async () => {
  const r = repo();
  try {
    fs.writeFileSync(path.join(r.dir, "a.txt"), "one\ntwo\n");
    fs.writeFileSync(path.join(r.dir, "new file.txt"), "hello\n");
    const s = await git.status(r.dir);
    assert.equal(s.branch, "main");
    assert.match(s.head, /First/);
    const a = s.files.find((f) => f.path === "a.txt");
    assert.equal(a.kind, "modified");
    assert.equal(a.staged, false);
    assert.equal(s.files.find((f) => f.path === "new file.txt").kind, "untracked", "spaces in names survive");
    const after = await git.stage(r.dir, ["a.txt"]);
    assert.equal(after.files.find((f) => f.path === "a.txt").staged, true);
  } finally { r.done(); }
});

test("diff shows a change, and an untracked file whole", async () => {
  const r = repo();
  try {
    fs.writeFileSync(path.join(r.dir, "a.txt"), "one\ntwo\n");
    fs.writeFileSync(path.join(r.dir, "b.txt"), "brand new\n");
    assert.match(await git.diff(r.dir, "a.txt"), /\+two/);
    assert.match(await git.diff(r.dir, "b.txt"), /\+brand new/);
  } finally { r.done(); }
});

test("commit takes its message on stdin, so a message starting with a dash is just a message", async () => {
  const r = repo();
  try {
    fs.writeFileSync(path.join(r.dir, "a.txt"), "changed\n");
    await git.stage(r.dir, "a.txt");
    await git.commit(r.dir, "--amend looks like an option but is the message");
    const l = await git.log(r.dir);
    assert.equal(l.length, 2, "a new commit, not an amend");
    assert.equal(l[0].subject, "--amend looks like an option but is the message");
    const one = await git.show(r.dir, l[0].hash);
    assert.deepEqual(one.files.map((f) => f.path), ["a.txt"]);
    assert.match(one.patch, /\+changed/);
    await assert.rejects(git.commit(r.dir, "   "), /needs a message/);
  } finally { r.done(); }
});

test("a path outside the repository is refused, for reading and for writing", async () => {
  const r = repo();
  try {
    await assert.rejects(git.diff(r.dir, "../../etc/passwd"), /outside the repository/);
    await assert.rejects(git.read(r.dir, "/etc/hosts"), /outside the repository/);
    await assert.rejects(git.write(r.dir, "../x.txt", "no"), /outside the repository/);
    await assert.rejects(git.write(r.dir, ".git/config", "no"), /inside \.git/);
    await git.write(r.dir, "sub/c.txt", "made");
    assert.equal(await git.read(r.dir, "sub/c.txt"), "made");
  } finally { r.done(); }
});

test("a commit id and a branch name are checked before git sees them", async () => {
  const r = repo();
  try {
    await assert.rejects(git.show(r.dir, "--output=/tmp/x"), /not a commit/);
    await assert.rejects(git.log(r.dir, { ref: "--all" }), /not a branch name/);
  } finally { r.done(); }
});

test("a folder that is not a repository says so", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "forge-nogit-"));
  try {
    await assert.rejects(git.status(dir), /not a git repository/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("discard and unstage put a file back", async () => {
  const r = repo();
  try {
    fs.writeFileSync(path.join(r.dir, "a.txt"), "oops\n");
    await git.stage(r.dir, "a.txt");
    await git.unstage(r.dir, "a.txt");
    const s = await git.discard(r.dir, "a.txt");
    assert.equal(s.files.length, 0);
    assert.equal(fs.readFileSync(path.join(r.dir, "a.txt"), "utf8"), "one\n");
  } finally { r.done(); }
});

test("the editor saves what it opened, and refuses to overwrite a change made on disk since", async () => {
  const r = repo();
  try {
    const f = await git.openForEdit(r.dir, "a.txt");
    assert.equal(f.text, "one\n");
    assert.equal(f.readOnly, false);
    const saved = await git.saveFromEdit(r.dir, "a.txt", "one\nedited\n", f.mtime);
    assert.equal(fs.readFileSync(path.join(r.dir, "a.txt"), "utf8"), "one\nedited\n");
    // Someone else writes the file; the editor's old copy is refused.
    await new Promise((res) => setTimeout(res, 20));
    fs.writeFileSync(path.join(r.dir, "a.txt"), "theirs\n");
    await assert.rejects(git.saveFromEdit(r.dir, "a.txt", "mine\n", saved.mtime), /changed on disk/);
    assert.equal(fs.readFileSync(path.join(r.dir, "a.txt"), "utf8"), "theirs\n");
    // Keeping mine on purpose.
    await git.saveFromEdit(r.dir, "a.txt", "mine\n", 0);
    assert.equal(fs.readFileSync(path.join(r.dir, "a.txt"), "utf8"), "mine\n");
    await assert.rejects(git.saveFromEdit(r.dir, "../outside.txt", "x", 0));
    await assert.rejects(git.saveFromEdit(r.dir, ".git/config", "x", 0), /\.git/);
  } finally { r.done(); }
});

test("a file too large to edit whole opens read only, and the tree lists new files too", async () => {
  const r = repo();
  try {
    fs.writeFileSync(path.join(r.dir, "big.txt"), "x".repeat(git.EDIT_MAX + 10));
    const f = await git.openForEdit(r.dir, "big.txt");
    assert.equal(f.readOnly, true);
    assert.equal(f.truncated, true);
    assert.ok((await git.files(r.dir)).includes("big.txt"));
  } finally { r.done(); }
});
