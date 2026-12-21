// The coding assistant's edits: placed exactly, or reported, never guessed.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const load = () => import(path.join(__dirname, "..", "src", "lib", "coder.ts"));

test("a plan keeps only files that are in the repository, in order, without duplicates", async () => {
  const { parsePlan } = await load();
  const known = ["src/a.ts", "src/b.ts", "README.md"];
  assert.deepEqual(parsePlan("1. `src/b.ts`\n- src/a.ts\nsrc/invented.ts\nsrc/b.ts\n", known), ["src/b.ts", "src/a.ts"]);
});

test("blocks are read, with and without a code fence around them", async () => {
  const { parseEdits, explanation } = await load();
  const reply = "I rename the greeting.\n\nFILE: src/a.ts\n```ts\n<<<<<<< SEARCH\nconst hi = 1;\n=======\nconst hello = 1;\n>>>>>>> REPLACE\n```\n\nFILE: src/new.ts\n<<<<<<< SEARCH\n=======\nexport const x = 2;\n>>>>>>> REPLACE";
  const e = parseEdits(reply);
  assert.deepEqual(e, [
    { path: "src/a.ts", search: "const hi = 1;", replace: "const hello = 1;" },
    { path: "src/new.ts", search: "", replace: "export const x = 2;" },
  ]);
  assert.match(explanation(reply), /^I rename the greeting\./);
});

test("an edit applies only where its text is found once", async () => {
  const { applyEdits } = await load();
  const files = { "a.ts": "x = 1;\ny = 2;\ny = 2;\n", "b.ts": null };
  const ch = applyEdits(files, [
    { path: "a.ts", search: "x = 1;", replace: "x = 10;" },
    { path: "a.ts", search: "y = 2;", replace: "y = 3;" },
    { path: "a.ts", search: "z = 9;", replace: "z = 0;" },
    { path: "b.ts", search: "", replace: "new" },
  ]);
  const a = ch.find((c) => c.path === "a.ts");
  assert.equal(a.after, "x = 10;\ny = 2;\ny = 2;\n", "the unique one applied; the ambiguous and missing ones did not");
  assert.equal(a.problems.length, 2);
  assert.match(a.problems[0], /appears 2 times/);
  assert.match(a.problems[1], /not found/);
  const b = ch.find((c) => c.path === "b.ts");
  assert.equal(b.created, true);
  assert.equal(b.after, "new\n");
});

test("an empty SEARCH never wipes an existing file", async () => {
  const { applyEdits } = await load();
  const [c] = applyEdits({ "a.ts": "keep me\n" }, [{ path: "a.ts", search: "", replace: "gone" }]);
  assert.equal(c.after, "keep me\n");
  assert.match(c.problems[0], /left out/);
});

test("trailing spaces the model dropped do not stop an edit", async () => {
  const { applyEdits } = await load();
  const [c] = applyEdits({ "a.ts": "a = 1;   \nb = 2;\n" }, [{ path: "a.ts", search: "a = 1;\nb = 2;", replace: "a = 5;\nb = 2;" }]);
  assert.equal(c.problems.length, 0);
  assert.match(c.after, /a = 5;/);
});

test("replacement text with $ signs is put in literally", async () => {
  const { applyEdits } = await load();
  const [c] = applyEdits({ "a.ts": "price\n" }, [{ path: "a.ts", search: "price", replace: "cost $& $1 $$" }]);
  assert.equal(c.after, "cost $& $1 $$\n");
});

test("the diff marks what changed and folds what did not", async () => {
  const { lineDiff } = await load();
  const before = Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n");
  const after = before.replace("line 10", "line ten");
  const d = lineDiff(before, after);
  assert.deepEqual(d.filter((r) => r.kind === "del").map((r) => r.text), ["line 10"]);
  assert.deepEqual(d.filter((r) => r.kind === "add").map((r) => r.text), ["line ten"]);
  assert.equal(d[0].kind, "gap");
  assert.equal(d.filter((r) => r.kind === "same").length, 6, "three lines of context each side");
});
