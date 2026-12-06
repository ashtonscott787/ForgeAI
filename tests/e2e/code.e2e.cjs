// The Code view in the real Electron app: open a folder, edit and save, commit
// through Source Control, and run a command in a real terminal.
// Usage: pnpm build && pnpm test:e2e:code    (needs a display; macOS or Windows)
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { _electron: electron } = require("playwright");

const ROOT = path.join(__dirname, "..", "..");
const SHOTS = process.env.FORGE_SHOTS || os.tmpdir();
const mod = process.platform === "darwin" ? "Meta" : "Control";

function makeRepo() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "forge-code-e2e-")));
  const g = (...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" });
  g("init", "-q", "-b", "main");
  g("config", "user.name", "Forge E2E");
  g("config", "user.email", "e2e@example.invalid");
  g("config", "commit.gpgsign", "false");
  fs.mkdirSync(path.join(dir, "src"));
  fs.writeFileSync(path.join(dir, "src", "app.ts"), "export const answer: number = 41;\n");
  fs.writeFileSync(path.join(dir, "README.md"), "# Test project\n");
  g("add", "-A");
  g("commit", "-qm", "Initial commit");
  return { dir, g };
}

(async () => {
  const { dir, g } = makeRepo();
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "forge-e2e-"));
  const app = await electron.launch({
    args: ["--no-sandbox", `--user-data-dir=${userData}`, path.join(ROOT, "electron", "main.cjs")],
    env: { ...process.env, ELECTRON_ENABLE_LOGGING: "0" },
  });
  // The system folder picker cannot be clicked by a script; answer it from the main process.
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
  }, dir);
  const page = await app.firstWindow();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error" && !/Autofill|DevTools/.test(m.text())) errors.push(m.text()); });
  const results = [];
  const step = async (name, fn) => {
    try { await fn(); results.push({ name, ok: true }); console.log("PASS", name); }
    catch (e) {
      results.push({ name, ok: false }); console.log("FAIL", name, "\n   ", String(e.message).split("\n").slice(0, 5).join("\n    "));
      await page.screenshot({ path: path.join(SHOTS, `code-fail-${name.replace(/\W+/g, "_")}.png`) }).catch(() => {});
    }
  };

  try {
    await page.waitForSelector(".app", { timeout: 30000 });
    await page.locator(".boot").waitFor({ state: "detached", timeout: 15000 }).catch(() => {});

    await step("open a folder from the Code view", async () => {
      await page.getByRole("navigation", { name: "Sections" }).getByRole("button", { name: "Code", exact: true }).click();
      await page.getByRole("button", { name: "Open folder…" }).click();
      await page.getByRole("treeitem", { name: /README\.md/ }).waitFor({ timeout: 15000 });
      assert.ok(await page.getByRole("treeitem", { name: /^▸?\s*src/ }).count() > 0, "folders are listed");
    });

    await step("a file opens in the editor with its text", async () => {
      await page.getByRole("treeitem", { name: /README\.md/ }).click();
      await page.locator(".monaco-editor .view-lines").filter({ hasText: "Test project" }).waitFor({ timeout: 15000 });
    });

    await step("editing marks the tab unsaved, and saving writes the file", async () => {
      await page.locator(".monaco-editor .view-lines").click();
      await page.keyboard.press(`${mod}+End`);
      await page.keyboard.type("Edited in Forge AI.");
      await page.getByRole("button", { name: "Close README.md" }).filter({ hasText: "●" }).waitFor({ timeout: 5000 });
      await page.keyboard.press(`${mod}+s`);
      await page.waitForFunction(() => document.querySelector(".ed-tab.active .x")?.textContent === "×", null, { timeout: 5000 });
      assert.match(fs.readFileSync(path.join(dir, "README.md"), "utf8"), /Edited in Forge AI\./);
    });

    await step("Source Control shows the change, stages it and commits it", async () => {
      await page.getByRole("button", { name: "Source Control" }).first().click();
      await page.getByText("Changes (1)").waitFor({ timeout: 10000 });
      await page.getByRole("button", { name: "Stage README.md" }).click();
      await page.getByText("Staged changes (1)").waitFor({ timeout: 10000 });
      await page.getByLabel("Commit message").fill("Edit the README from Forge AI");
      await page.getByRole("button", { name: /^Commit 1 file/ }).click();
      await page.getByText("No changes. Everything is committed.").waitFor({ timeout: 10000 });
      assert.equal(g("log", "-1", "--pretty=%s").trim(), "Edit the README from Forge AI");
    });

    await step("a change made outside the app appears without refreshing", async () => {
      fs.writeFileSync(path.join(dir, "outside.txt"), "made by another program\n");
      await page.getByText("Changes (1)").waitFor({ timeout: 10000 });
    });

    await step("the diff view opens for a changed file", async () => {
      await page.getByTitle("Show changes in outside.txt").click();
      await page.locator(".monaco-diff-editor").waitFor({ timeout: 10000 });
    });

    await step("a real terminal runs commands in the open folder", async () => {
      await page.getByRole("button", { name: "Terminal", exact: true }).click();
      await page.locator(".xterm").first().waitFor({ timeout: 10000 });
      await page.waitForTimeout(1500); // the login shell's profile runs first
      await page.locator(".xterm").first().click();
      await page.keyboard.type("echo forge-$((40+2)) && pwd\n");
      await page.waitForFunction(() => /forge-42/.test(document.querySelector(".xterm-rows")?.textContent || ""), null, { timeout: 15000 });
      const text = await page.locator(".xterm-rows").first().textContent();
      assert.ok(text.includes(path.basename(dir)), "started in the open folder");
    });

    await step("quick open finds a file by name", async () => {
      await page.locator(".ed-tabs").click();
      await page.keyboard.press(`${mod}+p`);
      await page.getByLabel("File name").fill("app");
      await page.getByRole("option", { name: /app\.ts/ }).waitFor({ timeout: 5000 });
      await page.keyboard.press("Enter");
      await page.locator(".monaco-editor .view-lines").filter({ hasText: "answer" }).waitFor({ timeout: 10000 });
    });

    await page.screenshot({ path: path.join(SHOTS, "code-view.png") });
    await step("no errors in the page", async () => assert.deepEqual(errors, []));
  } finally {
    await app.close().catch(() => {});
  }
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed. Screenshot: ${path.join(SHOTS, "code-view.png")}`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
