/**
 * The window's commands for the Code view: the open folder, its files, Git
 * and GitHub, and terminals.
 *
 * The open folder is state held here, in the main process. It is set only by
 * a folder the person picks in a system dialog, a repository they clone into
 * a folder they picked, or a folder from their own recent list, which only
 * this file writes. The renderer names files relative to it and never passes
 * an absolute path for reading or writing.
 */
const fs = require("node:fs");
const path = require("node:path");
const ws = require("./workspace.cjs");
const git = require("./git.cjs");
const { Terminals } = require("./pty.cjs");

/** Changes inside these never matter to the file tree. .git is handled apart. */
const NOISY = /(^|[\\/])(node_modules|\.next|dist|build|target|__pycache__|\.venv|\.turbo|\.cache)([\\/]|$)/;

function registerWorkspace({ h, win, app, dialog, shell }) {
  const recentFile = path.join(app.getPath("userData"), "workspaces.json");
  const loadRecent = () => { try { return JSON.parse(fs.readFileSync(recentFile, "utf8")).recent || []; } catch { return []; } };
  const saveRecent = (recent) => {
    const tmp = recentFile + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify({ recent }, null, 2));
    fs.renameSync(tmp, recentFile);
  };

  const send = (event, payload) => { if (!win.isDestroyed()) win.webContents.send(event, payload); };
  const terminals = new Terminals(send);
  let root = null;
  let watcher = null;
  let pending = new Set();
  let gitTouched = false;
  let timer = null;

  const flush = () => {
    timer = null;
    send("ws://changed", { paths: [...pending].slice(0, 500), git: gitTouched });
    pending = new Set();
    gitTouched = false;
  };

  function watch(dir) {
    try { watcher?.close(); } catch { /* closed */ }
    watcher = null;
    try {
      watcher = fs.watch(dir, { recursive: true }, (_type, file) => {
        if (!file) return;
        const f = String(file);
        if (f === ".git" || f.startsWith(".git" + path.sep) || f.startsWith(".git/")) {
          // Only the parts that change what Source Control shows.
          if (/[\\/](HEAD|index|refs[\\/].*|FETCH_HEAD|ORIG_HEAD)$/.test(f)) gitTouched = true; else return;
        } else {
          if (NOISY.test(f)) return;
          pending.add(f.split(path.sep).join("/"));
          gitTouched = true;
        }
        if (!timer) timer = setTimeout(flush, 200);
      });
      watcher.on("error", () => { /* a removed folder; the next open replaces it */ });
    } catch {
      // Recursive watching is unavailable on some Linux kernels; the tree still refreshes on demand.
    }
  }

  function setRoot(dir) {
    const real = fs.realpathSync(dir);
    if (!fs.statSync(real).isDirectory()) throw new Error("That is not a folder.");
    root = real;
    saveRecent(ws.remember(loadRecent(), real));
    watch(real);
    return describe();
  }

  const describe = () => ({ root, name: root ? path.basename(root) : null, recent: loadRecent().filter((f) => fs.existsSync(f)) });
  const need = () => { if (!root) throw new Error("Open a folder first."); return root; };

  // ── the folder ──────────────────────────────────────────
  h("ws_state", () => describe());
  h("ws_open_dialog", async () => {
    const r = await dialog.showOpenDialog(win, { properties: ["openDirectory", "createDirectory"], title: "Open a project folder" });
    if (r.canceled || !r.filePaths[0]) return { ...describe(), canceled: true };
    return setRoot(r.filePaths[0]);
  });
  h("ws_open_recent", ({ folder }) => {
    // Only a folder the person opened before, from the list this file keeps.
    if (!loadRecent().includes(folder)) throw new Error("Open that folder with Open folder first.");
    if (!fs.existsSync(folder)) throw new Error("That folder is no longer there.");
    return setRoot(folder);
  });
  h("ws_forget_recent", ({ folder }) => { saveRecent(loadRecent().filter((f) => f !== folder)); return describe(); });
  h("ws_close", () => { try { watcher?.close(); } catch { /* closed */ } watcher = null; root = null; return describe(); });
  h("ws_reveal", ({ path: rel }) => { shell.showItemInFolder(ws.inside(need(), rel || "")); return true; });

  // ── files ───────────────────────────────────────────────
  h("ws_list", ({ path: rel }) => ws.list(need(), rel || ""));
  h("ws_read", ({ path: rel }) => ws.read(need(), rel));
  h("ws_write", ({ path: rel, text, expectMtimeMs, bom }) => ws.write(need(), rel, text, { expectMtimeMs, bom }));
  h("ws_create", ({ parent, name, kind }) => ws.create(need(), parent || "", name, kind));
  h("ws_rename", ({ path: rel, name }) => ws.rename(need(), rel, name));
  h("ws_trash", ({ path: rel }) => ws.trash(need(), rel, (abs) => shell.trashItem(abs)));
  h("ws_find", ({ query }) => ws.find(need(), query));

  // ── Git ─────────────────────────────────────────────────
  h("git_status", () => git.status(need()));
  h("git_original", ({ path: rel, which }) => git.original(need(), rel, which));
  h("git_stage", ({ paths }) => git.stage(need(), paths));
  h("git_unstage", ({ paths }) => git.unstage(need(), paths));
  h("git_commit", ({ message, all }) => git.commit(need(), message, { all }));
  h("git_branches", () => git.branches(need()));
  h("git_switch", ({ name, create }) => git.switchTo(need(), name, { create }));
  h("git_fetch", () => git.fetch(need()));
  h("git_pull", () => git.pull(need()));
  h("git_push", () => git.push(need()));
  h("git_log", ({ n }) => git.log(need(), n));
  h("git_init", () => git.init(need()));
  h("git_clone", async ({ url, name }) => {
    const r = await dialog.showOpenDialog(win, { properties: ["openDirectory", "createDirectory"], title: "Choose where to put the repository", buttonLabel: "Clone here" });
    if (r.canceled || !r.filePaths[0]) return { ...describe(), canceled: true };
    const dir = await git.clone(r.filePaths[0], url, name);
    return setRoot(dir);
  });
  h("gh_status", () => git.ghStatus(root || app.getPath("home")));
  h("gh_repos", () => git.ghRepos(root || app.getPath("home")));
  h("gh_pr", () => git.ghPr(need()));
  h("gh_pr_create", (a) => git.ghPrCreate(need(), a));
  h("gh_open", async ({ what }) => {
    // Opens the repository or its pull request on github.com in the browser.
    const s = await git.status(need());
    if (!s.repo) throw new Error("This folder is not a Git repository.");
    const pr = what === "pr" ? await git.ghPr(root) : null;
    let url = pr?.url;
    if (!url) {
      const slug = await git.githubSlug(root);
      if (!slug) throw new Error("This repository's origin is not on GitHub.");
      url = `https://github.com/${slug}`;
    }
    await shell.openExternal(url);
    return { url };
  });

  // ── terminals ───────────────────────────────────────────
  h("pty_open", ({ cols, rows }) => terminals.open({ cwd: root, cols, rows }));
  h("pty_list", () => terminals.list());
  h("pty_write", ({ id, data }) => terminals.write(id, data));
  h("pty_resize", ({ id, cols, rows }) => terminals.resize(id, cols, rows));
  h("pty_scrollback", ({ id }) => terminals.scrollback(id));
  h("pty_close", ({ id }) => terminals.close(id));

  return {
    stop() {
      terminals.closeAll();
      try { watcher?.close(); } catch { /* closed */ }
      if (timer) clearTimeout(timer);
    },
  };
}

module.exports = { registerWorkspace };
