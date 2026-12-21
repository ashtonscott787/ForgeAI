// Several windows share one chat history: each keeps the other's newer changes and deletions.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const load = () => import(path.join(__dirname, "..", "src", "lib", "history.ts"));
const c = (id, updated, text = "hi") => ({ id, title: id, updated, messages: [{ role: "user", content: text }] });

test("the newer copy of a chat wins, whichever window has it", async () => {
  const { mergeConversations } = await load();
  const mine = [c("a", 5, "old"), c("b", 9)];
  const stored = [c("a", 7, "newer"), c("b", 3)];
  const out = mergeConversations(mine, stored, {});
  assert.equal(out.find((x) => x.id === "a").messages[0].content, "newer");
  assert.equal(out.find((x) => x.id === "b").updated, 9);
});

test("a chat started in another window appears; one deleted in another window goes", async () => {
  const { mergeConversations } = await load();
  const out = mergeConversations([c("a", 1), c("gone", 2)], [c("a", 1), c("new", 3)], { gone: 10 });
  assert.deepEqual(out.map((x) => x.id).sort(), ["a", "new"]);
});

test("nothing different, nothing changes: the same list comes back, so windows don't echo each other", async () => {
  const { mergeConversations } = await load();
  const mine = [c("a", 4), c("b", 2)];
  assert.equal(mergeConversations(mine, [c("a", 4), c("b", 2)], {}), mine);
});
