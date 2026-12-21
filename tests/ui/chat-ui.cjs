// UI tests for finding a chat again, and asking the last question again.
// Usage: pnpm build && node tests/ui/chat-ui.cjs
const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const { serve, BRIDGE } = require("./harness.cjs");

const results = [];
const now = Date.now();
const conv = (id, title, msgs, age) => ({ id, title, updated: now - age, messages: msgs });
const SEED = [
  conv("a", "Sourdough starter", [
    { role: "user", content: "How do I feed a sourdough starter?" },
    { role: "assistant", content: "Equal weights of flour and water.", model: "Test" },
  ], 1),
  conv("b", "Tax return", [
    { role: "user", content: "When is the tax return due?" },
    { role: "assistant", content: "It depends on your country.", model: "Test" },
  ], 2),
  conv("c", "Bike repair", [
    { role: "user", content: "My derailleur is rubbing." },
    { role: "assistant", content: "Check the limit screws.", model: "Test" },
  ], 3),
  conv("d", "Holiday plan", [
    { role: "user", content: "Where should I go in March?" },
    { role: "assistant", content: "Somewhere with sourdough bakeries.", model: "Test" },
  ], 4),
];

async function scenario(name, server, fn) {
  const browser = await chromium.launch({ executablePath: process.env.FORGE_CHROMIUM || undefined, args: ["--no-sandbox"] });
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 860 } })).newPage();
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));
  await page.addInitScript((c) => { window.__cfg = c; }, { local: true });
  await page.addInitScript(BRIDGE);
  await page.addInitScript((l) => localStorage.setItem("forge.conversations.v1", JSON.stringify(l)), SEED);
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForSelector(".app");
  // The starting screen is held for about a second and covers the window, so
  // waiting for the app element alone is not waiting for the app to be usable.
  await page.locator(".boot").waitFor({ state: "detached", timeout: 15000 }).catch(() => {});
  try {
    await fn(page);
    assert.deepEqual(pageErrors, [], "no uncaught page errors");
    results.push({ name, ok: true });
    console.log("PASS", name);
  } catch (e) {
    results.push({ name, ok: false, error: e.message });
    console.log("FAIL", name, "\n   ", e.message.split("\n").slice(0, 5).join("\n    "));
  } finally {
    await browser.close();
  }
}

(async () => {
  const server = await serve();

  await scenario("Chats can be found by their title", server, async (page) => {
    assert.equal(await page.locator(".conv").count(), 4, "all four chats are listed");
    await page.getByLabel("Search chats").fill("bike");
    await page.waitForFunction(() => document.querySelectorAll(".conv").length === 1);
    assert.ok((await page.locator(".conv").first().innerText()).includes("Bike"), "the bike chat is the one left");
  });

  await scenario("Chats can be found by something said inside them", server, async (page) => {
    // "sourdough" is in one title and in another chat's reply, so both should match.
    await page.getByLabel("Search chats").fill("sourdough");
    await page.waitForFunction(() => document.querySelectorAll(".conv").length === 2);
    const titles = (await page.locator(".conv").allInnerTexts()).join(" ");
    assert.ok(titles.includes("Sourdough starter"), "the title match is listed");
    assert.ok(titles.includes("Holiday plan"), "the chat whose reply mentions it is listed too");
  });

  await scenario("A search that matches nothing empties the list rather than ignoring it", server, async (page) => {
    await page.getByLabel("Search chats").fill("zzzznothing");
    await page.waitForFunction(() => document.querySelectorAll(".conv").length === 0);
  });

  await scenario("The last answer can be asked for again, without repeating the question", server, async (page) => {
    await page.locator(".conv", { hasText: "Bike repair" }).first().click();
    await page.getByRole("button", { name: "Ask again" }).waitFor({ timeout: 4000 });
    await page.getByRole("button", { name: "Ask again" }).click();
    // The question is asked again from before it, so it must not appear twice.
    await page.waitForFunction(
      () => Array.from(document.querySelectorAll(".msg.user")).filter((m) => m.textContent.includes("derailleur")).length === 1,
      null,
      { timeout: 5000 },
    );
    const users = await page.locator(".msg.user").count();
    assert.equal(users, 1, "the question still appears exactly once");
  });

  await scenario("A temporary chat is marked, hidden from the list, and never stored", server, async (page) => {
    const before = await page.locator(".conv").count();
    await page.getByRole("button", { name: "Start a temporary chat" }).click();
    await page.waitForSelector(".tempnote", { timeout: 4000 });
    assert.match(await page.locator(".tempnote").innerText(), /not saved/i, "it says plainly that it is not saved");
    assert.equal(await page.locator(".conv").count(), before, "it is not added to the chat list");
    // Type something, so there is content that could be stored, then check it is not.
    const box = page.locator('textarea[placeholder^="Ask anything"]');
    await box.fill("something private");
    const stored = await page.evaluate(() => localStorage.getItem("forge.conversations.v1") || "");
    assert.ok(!stored.includes("Temporary chat"), "no temporary chat reaches storage");
    assert.ok(!stored.includes("something private"), "nothing typed in it reaches storage");
  });

  await scenario("Leaving a temporary chat ends it", server, async (page) => {
    await page.getByRole("button", { name: "Start a temporary chat" }).click();
    await page.waitForSelector(".tempnote");
    await page.locator(".conv", { hasText: "Bike repair" }).first().click();
    await page.waitForSelector(".tempnote", { state: "detached", timeout: 4000 });
    // Going back to the ghost gives a fresh one, not the old one.
    await page.getByRole("button", { name: "Start a temporary chat" }).click();
    await page.waitForSelector(".tempnote");
    const text = await page.locator('textarea[placeholder^="Ask anything"]').inputValue();
    assert.equal(text, "", "the previous temporary chat is gone, not restored");
  });

  await scenario("The last question can be taken back and changed", server, async (page) => {
    // Stopping a reply usually means the question was wrong. Editing puts it
    // back in the composer and removes the exchange it produced.
    await page.getByRole("button", { name: "Ask again" }).waitFor({ timeout: 4000 });
    const before = await page.locator(".msg").count();
    await page.getByRole("button", { name: "Edit question" }).click();
    const box = page.locator('textarea[placeholder^="Ask anything"]');
    assert.ok((await box.inputValue()).length > 0, "the question is back in the composer");
    assert.ok(await page.locator(".msg").count() < before, "and the exchange it produced is gone");
  });

  await scenario("typing @ offers the assistants, and picking one completes the handle", server, async (page) => {
    const box = page.locator('textarea[placeholder^="Ask anything"]');
    await box.fill("");
    await box.type("@");
    await page.locator(".mentions").waitFor({ timeout: 4000 });
    assert.ok(await page.locator(".mention").count() >= 5, "all of them are offered");
    await box.type("th");
    assert.equal(await page.locator(".mention").count(), 1, "typing narrows it");
    assert.match(await page.locator(".mention").first().innerText(), /Theo/);
    await page.locator(".mention").first().click();
    assert.equal((await box.inputValue()).trim(), "@theo", "the handle is completed");
    assert.equal(await page.locator(".mentions").count(), 0, "and the list closes");
  });

  await scenario("an email address in the text does not open the picker", server, async (page) => {
    const box = page.locator('textarea[placeholder^="Ask anything"]');
    await box.fill("");
    await box.type("write to sam@theo");
    assert.equal(await page.locator(".mentions").count(), 0);
  });

  await scenario("up to three chats sit side by side, each its own, and one can become the main chat", server, async (page) => {
    const split = page.getByLabel("Open another chat beside this one");
    await split.click();
    await split.click();
    assert.equal(await page.locator(".chat-multi .chat-cell").count(), 3, "three panes");
    assert.ok(await split.isDisabled(), "and no fourth");
    assert.equal(await page.locator('.chat-cell textarea[placeholder^="Ask anything"]').count(), 3, "each with its own composer");
    if (process.env.FORGE_SHOT) await page.screenshot({ path: process.env.FORGE_SHOT });
    await page.locator(".chat-cell").nth(2).getByRole("button", { name: "Main" }).click();
    assert.equal(await page.locator(".chat-multi .chat-cell").count(), 3, "swapping keeps all three");
    await page.locator(".chat-cell").nth(1).getByRole("button", { name: /^Close/ }).click();
    assert.equal(await page.locator(".chat-multi .chat-cell").count(), 2, "closing one leaves two");
  });

  server.close();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})();
