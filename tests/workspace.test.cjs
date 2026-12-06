// The Code view's file access: everything stays inside the open folder.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const ws = require("../electron/workspace.cjs");

function tmpRoot() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "forge-ws-")));
  fs.mkdirSync(path.join(dir, "src"));
  fs.mkdirSync(path.join(dir, "node_modules"));
  fs.mkdirSync(path.join(dir, ".git"));
  fs.writeFileSync(path.join(dir, "src", "app.ts"), "export const a = 1;\n");
  fs.writeFileSync(path.join(dir, "README.md"), "# hi\n");
  fs.writeFileSync(path.join(dir, "b10.txt"), "");
  fs.writeFileSync(path.join(dir, "b9.txt"), "");
  return dir;
}

test("paths that leave the folder are refused", async () => {
  const root = tmpRoot();
  for (const bad of ["../x", "src/../../x", "/etc/passwd", "C:\\Windows", "a\0b"]) {
    await assert.rejects(ws.read(root, bad), ws.WorkspaceError, bad);
  }
  assert.equal(ws.inside(root, "src/app.ts"), path.join(root, "src", "app.ts"));
});

test("a symbolic link that points outside the folder is refused", async (t) => {
  if (process.platform === "win32") return t.skip("symlinks need privileges on Windows");
  const root = tmpRoot();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "forge-out-"));
  fs.writeFileSync(path.join(outside, "secret.txt"), "no");
  fs.symlinkSync(outside, path.join(root, "escape"));
  await assert.rejects(ws.read(root, "escape/secret.txt"), /outside the open folder through a link/);
  await assert.rejects(ws.write(root, "escape/new.txt", "x"), /through a link/);
  assert.equal(fs.existsSync(path.join(outside, "new.txt")), false, "nothing was written outside");
});

test("listing puts folders first, sorts numbers naturally, hides .git and marks heavy folders", async () => {
  const root = tmpRoot();
  const l = await ws.list(root, "");
  assert.deepEqual(l.map((e) => e.name), ["node_modules", "src", "b9.txt", "b10.txt", "README.md"]);
  assert.equal(l.find((e) => e.name === "node_modules").heavy, true);
  assert.equal(l.find((e) => e.name === "src").heavy, false);
});

test("reading text keeps the line endings and byte-order mark it found", async () => {
  const root = tmpRoot();
  fs.writeFileSync(path.join(root, "w.txt"), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("a\r\nb\r\n")]));
  const r = await ws.read(root, "w.txt");
  assert.equal(r.text, "a\r\nb\r\n");
  assert.equal(r.bom, true);
  assert.equal(r.eol, "crlf");
  await ws.write(root, "w.txt", r.text, { bom: r.bom, expectMtimeMs: r.mtimeMs });
  assert.deepEqual([...fs.readFileSync(path.join(root, "w.txt")).subarray(0, 3)], [0xef, 0xbb, 0xbf], "the mark is put back");
});

test("binary and oversized files are described, not loaded", async () => {
  const root = tmpRoot();
  fs.writeFileSync(path.join(root, "img.png"), Buffer.from([0x89, 0x50, 0x00, 0x01]));
  const b = await ws.read(root, "img.png");
  assert.equal(b.binary, true);
  assert.equal(b.text, null);
  const big = path.join(root, "big.log");
  fs.writeFileSync(big, "");
  fs.truncateSync(big, ws.MAX_EDIT_BYTES + 1);
  const g = await ws.read(root, "big.log");
  assert.equal(g.tooLarge, true);
  assert.equal(g.text, null);
});

test("saving refuses to overwrite a file that changed on disk since it was opened", async () => {
  const root = tmpRoot();
  const r = await ws.read(root, "README.md");
  fs.writeFileSync(path.join(root, "README.md"), "changed by someone else\n");
  fs.utimesSync(path.join(root, "README.md"), new Date(), new Date(Date.now() + 5000));
  await assert.rejects(ws.write(root, "README.md", "mine", { expectMtimeMs: r.mtimeMs }), /changed on disk/);
  assert.equal(fs.readFileSync(path.join(root, "README.md"), "utf8"), "changed by someone else\n", "their change survives");
});

test("saving is atomic and leaves no temporary file behind", async () => {
  const root = tmpRoot();
  await ws.write(root, "src/app.ts", "export const a = 2;\n");
  assert.equal(fs.readFileSync(path.join(root, "src", "app.ts"), "utf8"), "export const a = 2;\n");
  assert.deepEqual(fs.readdirSync(path.join(root, "src")), ["app.ts"]);
});

test("new files and folders need a plain name and never replace something", async () => {
  const root = tmpRoot();
  await ws.create(root, "src", "util.ts", "file");
  await ws.create(root, "", "docs", "dir");
  assert.ok(fs.statSync(path.join(root, "docs")).isDirectory());
  await assert.rejects(ws.create(root, "src", "util.ts", "file"), /already there/);
  for (const bad of ["../x", "a/b", "", ".."]) await assert.rejects(ws.create(root, "", bad, "file"), ws.WorkspaceError, bad);
});

test("rename stays in the same folder and refuses to clobber", async () => {
  const root = tmpRoot();
  const r = await ws.rename(root, "README.md", "READ.md");
  assert.equal(r.path, "READ.md");
  await assert.rejects(ws.rename(root, "READ.md", "b9.txt"), /already there/);
  await assert.rejects(ws.rename(root, "READ.md", "../up.md"), ws.WorkspaceError);
});

test("delete goes to the Trash function, never removes the root, and nothing is unlinked here", async () => {
  const root = tmpRoot();
  const trashed = [];
  await ws.trash(root, "b9.txt", async (abs) => trashed.push(abs));
  assert.deepEqual(trashed, [path.join(root, "b9.txt")]);
  assert.ok(fs.existsSync(path.join(root, "b9.txt")), "the module itself deleted nothing");
  await assert.rejects(ws.trash(root, "", async () => {}), /cannot be deleted/);
});

test("find skips heavy and hidden folders", async () => {
  const root = tmpRoot();
  fs.writeFileSync(path.join(root, "node_modules", "app.ts"), "");
  const hits = await ws.find(root, "app");
  assert.deepEqual(hits, ["src/app.ts"]);
});

test("the recent list is newest first, unique, and drops folders that are gone", () => {
  const a = tmpRoot();
  const b = tmpRoot();
  assert.deepEqual(ws.remember([a, "/no/such/folder", b], b), [b, a]);
});
