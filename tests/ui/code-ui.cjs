// UI tests for the Code view: the working tree, a diff, history, GitHub, and
// the coding assistant from task to an applied change.
// Usage: pnpm build && node tests/ui/code-ui.cjs
const assert = require("node:assert/strict");
const http = require("node:http");
const { chromium } = require("playwright");
const { serve, BRIDGE } = require("./harness.cjs");

const results = [];

// The git side of the bridge: one repository with a modified file and an untracked one.
const GIT = String.raw`(() => {
  const repo = "/work/shop";
  const files = { "src/price.ts": "export const price = 10;\nexport const tax = 0.15;\n", "README.md": "# Shop\n" };
  const st = () => ({
    repo, name: "shop", branch: "main", upstream: "origin/main", ahead: 1, behind: 0, head: "abc1234 First",
    files: window.__staged
      ? [{ path: "src/price.ts", from: "", staged: true, unstaged: false, kind: "modified" }]
      : [{ path: "src/price.ts", from: "", staged: false, unstaged: true, kind: "modified" }, { path: "notes.txt", from: "", staged: false, unstaged: true, kind: "untracked" }],
  });
  window.__written = {};
  const code = {
    code_repos: () => [repo],
    code_status: () => st(),
    code_diff: ({ file }) => "diff --git a/" + file + " b/" + file + "\n@@ -1 +1 @@\n-export const price = 9;\n+export const price = 10;",
    code_log: () => [
      { hash: "abc1234567", short: "abc1234", author: "Sam", email: "", date: new Date().toISOString(), refs: ["HEAD -> main"], subject: "First" },
    ],
    code_show: () => ({ hash: "abc1234567", author: "Sam", date: new Date().toISOString(), message: "First\n\nThe start.", files: [{ path: "README.md", added: 1, deleted: 0 }], patch: "+# Shop" }),
    code_stage: () => { window.__staged = true; return st(); },
    code_unstage: () => { window.__staged = false; return st(); },
    code_commit: ({ message }) => { window.__committed = message; window.__staged = false; return { ...st(), files: [] }; },
    code_files: () => Object.keys(files),
    code_read: ({ file }) => files[file] ?? null,
    code_write: ({ file, text }) => { window.__written[file] = text; return { path: file }; },
    code_open_file: ({ file }) => ({ path: file, text: files[file] ?? "", mtime: 1, readOnly: false }),
    code_save_file: ({ file, text, mtime }) => {
      if (window.__diskChanged && mtime !== 0) throw new Error(file + " changed on disk since you opened it.");
      window.__written[file] = text; return { path: file, mtime: 2 };
    },
    code_projects: () => [
      { path: repo, name: "shop", parent: "code", mtime: 2, added: true },
      { path: "/Users/me/code/other", name: "other", parent: "code", mtime: 1, added: false },
    ],
    code_add: ({ repo: r }) => ({ repo: r, repos: [r, repo] }),
    code_github: () => ({ available: true, repo: "me/shop", url: "https://github.com/me/shop", visibility: "PRIVATE",
      pulls: [{ number: 7, title: "Add tax", author: { login: "sam" }, headRefName: "tax", isDraft: false, updatedAt: new Date().toISOString(), url: "https://github.com/me/shop/pull/7", reviewDecision: "" }],
      runs: [{ databaseId: 1, displayTitle: "Add tax", workflowName: "CI", headBranch: "tax", status: "completed", conclusion: "success", createdAt: new Date().toISOString(), url: "https://github.com/me/shop/actions/runs/1" }] }),
    knowledge_context: () => ({ text: "", packs: [] }),
  };
  const inner = window.forge.invoke;
  window.forge.invoke = async (cmd, args) => (code[cmd] ? JSON.parse(JSON.stringify(code[cmd](args || {}) ?? null)) : inner(cmd, args));
})();`;

async function scenario(name, server, fn, cfg = {}) {
  const browser = await chromium.launch({ executablePath: process.env.FORGE_CHROMIUM || undefined, args: ["--no-sandbox"] });
  const page = await (await browser.newContext({ viewport: { width: 1360, height: 860 } })).newPage();
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));
  await page.addInitScript((c) => { window.__cfg = c; }, cfg);
  await page.addInitScript(BRIDGE);
  await page.addInitScript(GIT);
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForSelector(".app");
  await page.locator(".boot").waitFor({ state: "detached", timeout: 15000 }).catch(() => {});
  await page.getByRole("button", { name: "Code", exact: true }).click();
  try {
    await fn(page);
    assert.deepEqual(pageErrors, [], "no uncaught page errors");
    results.push({ name, ok: true });
    console.log("PASS", name);
  } catch (e) {
    results.push({ name, ok: false, error: e.message });
    console.log("FAIL", name, "\n   ", e.message.split("\n").slice(0, 6).join("\n    "));
  } finally {
    await browser.close();
  }
}

(async () => {
  const server = await serve();

  await scenario("the working tree is listed, a file opens as a diff, and staging and committing work", server, async (page) => {
    await page.getByRole("button", { name: /^Source control/ }).click();
    await page.getByText("⎇ main").waitFor();
    assert.ok(await page.getByText("↑1 ↓0").isVisible(), "ahead and behind are shown");
    await page.locator(".code-file", { hasText: "price.ts" }).click();
    await page.locator(".code-diff .add", { hasText: "price = 10" }).waitFor();
    await page.getByRole("button", { name: "Stage src/price.ts" }).click();
    await page.getByText("Staged").first().waitFor();
    await page.getByLabel("Commit message").fill("Raise the price");
    await page.getByRole("button", { name: /^Commit 1 file/ }).click();
    await page.getByText("Committed.").waitFor();
    assert.equal(await page.evaluate(() => window.__committed), "Raise the price");
  });

  await scenario("history shows commits, and one opens with its message", server, async (page) => {
    await page.getByRole("button", { name: /^Source control/ }).click();
    await page.getByRole("tab", { name: "History" }).click();
    await page.getByText("First").first().click();
    await page.locator(".code-cmsg", { hasText: "The start." }).waitFor();
  });

  await scenario("GitHub shows pull requests and checks", server, async (page) => {
    await page.getByRole("button", { name: /^Source control/ }).click();
    await page.getByRole("tab", { name: "GitHub" }).click();
    await page.getByText("#7 Add tax").waitFor();
    assert.ok(await page.locator(".code-run.success").count(), "a passing check is green");
  });

  // A stand-in engine: the first request is the plan, the second the edit.
  const llama = http.createServer((req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "*");
    if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
    let body = ""; req.on("data", (c) => (body += c)); req.on("end", () => {
      const planning = body.includes("Reply with only the paths");
      const text = planning
        ? "src/price.ts\nsrc/invented.ts\n"
        : "I lower the tax.\n\nFILE: src/price.ts\n<<<<<<< SEARCH\nexport const tax = 0.15;\n=======\nexport const tax = 0.125;\n>>>>>>> REPLACE\n\nFILE: src/price.ts\n<<<<<<< SEARCH\nnot in the file\n=======\nx\n>>>>>>> REPLACE";
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: " + JSON.stringify({ choices: [{ delta: { content: text } }] }) + "\n\n");
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise((r) => llama.listen(0, "127.0.0.1", r));
  const engineBase = `http://127.0.0.1:${llama.address().port}`;

  await scenario("the assistant picks real files, shows its change as a diff, and writes only on Apply", server, async (page) => {
    await page.getByLabel("What should change").fill("Lower the tax to 12.5%");
    await page.getByRole("button", { name: "Find the files" }).click();
    await page.locator(".coder-files code", { hasText: "src/price.ts" }).waitFor();
    assert.equal(await page.locator(".coder-files code", { hasText: "invented" }).count(), 0, "an invented file is dropped");
    await page.getByRole("button", { name: "Write the changes" }).click();
    await page.locator(".coder-change .code-diff .add", { hasText: "0.125" }).waitFor();
    assert.ok(await page.locator(".coder-problem", { hasText: "was not found" }).isVisible(), "the block that does not fit is reported");
    assert.deepEqual(await page.evaluate(() => window.__written), {}, "nothing is written yet");
    if (process.env.FORGE_SHOT) await page.screenshot({ path: process.env.FORGE_SHOT });
    await page.getByRole("button", { name: "Apply", exact: true }).click();
    await page.getByText("Applied", { exact: true }).waitFor();
    const written = await page.evaluate(() => window.__written);
    assert.equal(written["src/price.ts"], "export const price = 10;\nexport const tax = 0.125;\n");
  }, { local: true, engineBase });

  await scenario("the explorer opens a file to edit; ⌘S saves it, and a change on disk is never overwritten silently", server, async (page) => {
    await page.getByRole("button", { name: "Explorer" }).click();
    await page.locator(".wb-row.dir", { hasText: "src" }).click();
    await page.locator(".wb-row", { hasText: "price.ts" }).click();
    const ed = page.getByLabel("File contents");
    await ed.waitFor();
    await ed.fill("export const price = 11;\n");
    await ed.press("Meta+s");
    await page.waitForFunction(() => window.__written["src/price.ts"] === "export const price = 11;\n");
    await page.evaluate(() => { window.__diskChanged = true; });
    await ed.fill("export const price = 12;\n");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByText("This file changed on disk since you opened it.").waitFor();
    assert.equal(await page.evaluate(() => window.__written["src/price.ts"]), "export const price = 11;\n", "nothing overwritten");
    await page.getByRole("button", { name: "Keep mine" }).click();
    await page.waitForFunction(() => window.__written["src/price.ts"] === "export const price = 12;\n");
  });

  await scenario("projects on this computer are listed and open with one click", server, async (page) => {
    await page.getByRole("button", { name: "Projects" }).click();
    await page.locator(".wb-proj", { hasText: "other" }).click();
    await page.getByRole("button", { name: "Explorer", pressed: true }).waitFor();
  });

  llama.close();
  server.close();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})();
