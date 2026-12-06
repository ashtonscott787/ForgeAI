/**
 * The Code view's calls into the main process. Every type mirrors
 * electron/workspace.cjs, electron/git.cjs and electron/pty.cjs.
 */
import { invokeRaw as invoke, listenRaw as listen } from "./ipc";

export type WsState = { root: string | null; name: string | null; recent: string[]; canceled?: boolean };
export type Entry = { name: string; path: string; kind: "dir" | "file" | "broken"; heavy: boolean };
export type FileText = {
  path: string; size: number; mtimeMs: number; tooLarge: boolean; binary: boolean;
  text: string | null; bom?: boolean; eol?: "lf" | "crlf";
};
export type GitFile = { path: string; orig: string | null; index: string; worktree: string; conflict: boolean; untracked: boolean };
export type GitStatus =
  | { repo: false }
  | { repo: true; top: string; branch: string | null; oid: string | null; upstream: string | null; ahead: number; behind: number; files: GitFile[] };
export type Branches = { local: { name: string; current: boolean; upstream: string | null; when: string }[]; remote: { name: string; when: string }[] };
export type Commit = { hash: string; author: string; when: string; subject: string };
export type GhStatus = { installed: boolean; signedIn: boolean; user: string | null };
export type GhRepo = { nameWithOwner: string; description: string; updatedAt: string; isPrivate: boolean };
export type Pr = { number: number; url: string; state: string; title: string; isDraft: boolean } | null;
export type Term = { id: string; cwd: string; title: string; pid: number; exited: { exitCode: number; signal?: number } | null };

export const code = {
  state: () => invoke<WsState>("ws_state"),
  openDialog: () => invoke<WsState>("ws_open_dialog"),
  openRecent: (folder: string) => invoke<WsState>("ws_open_recent", { folder }),
  forgetRecent: (folder: string) => invoke<WsState>("ws_forget_recent", { folder }),
  close: () => invoke<WsState>("ws_close"),
  reveal: (path = "") => invoke<boolean>("ws_reveal", { path }),
  list: (path = "") => invoke<Entry[]>("ws_list", { path }),
  read: (path: string) => invoke<FileText>("ws_read", { path }),
  write: (path: string, text: string, o: { expectMtimeMs?: number; bom?: boolean } = {}) =>
    invoke<{ path: string; size: number; mtimeMs: number }>("ws_write", { path, text, ...o }),
  create: (parent: string, name: string, kind: "file" | "dir") => invoke<{ path: string; kind: string }>("ws_create", { parent, name, kind }),
  rename: (path: string, name: string) => invoke<{ path: string }>("ws_rename", { path, name }),
  trash: (path: string) => invoke<{ path: string }>("ws_trash", { path }),
  find: (query: string) => invoke<string[]>("ws_find", { query }),
  onChanged: (cb: (e: { paths: string[]; git: boolean }) => void) =>
    listen<{ paths: string[]; git: boolean }>("ws://changed", (e) => cb(e.payload)),

  gitStatus: () => invoke<GitStatus>("git_status"),
  gitOriginal: (path: string, which: "HEAD" | "INDEX" = "HEAD") => invoke<string>("git_original", { path, which }),
  gitStage: (paths: string[]) => invoke<GitStatus>("git_stage", { paths }),
  gitUnstage: (paths: string[]) => invoke<GitStatus>("git_unstage", { paths }),
  gitCommit: (message: string, all = false) => invoke<GitStatus>("git_commit", { message, all }),
  gitBranches: () => invoke<Branches>("git_branches"),
  gitSwitch: (name: string, create = false) => invoke<GitStatus>("git_switch", { name, create }),
  gitFetch: () => invoke<GitStatus>("git_fetch"),
  gitPull: () => invoke<GitStatus>("git_pull"),
  gitPush: () => invoke<GitStatus>("git_push"),
  gitLog: (n = 40) => invoke<Commit[]>("git_log", { n }),
  gitInit: () => invoke<GitStatus>("git_init"),
  gitClone: (url: string, name?: string) => invoke<WsState>("git_clone", { url, name }),
  ghStatus: () => invoke<GhStatus>("gh_status"),
  ghRepos: () => invoke<GhRepo[]>("gh_repos"),
  ghPr: () => invoke<Pr>("gh_pr"),
  ghPrCreate: (a: { title?: string; body?: string; draft?: boolean } = {}) => invoke<{ url: string }>("gh_pr_create", a),
  ghOpen: (what: "repo" | "pr") => invoke<{ url: string }>("gh_open", { what }),

  ptyOpen: (cols: number, rows: number) => invoke<Term>("pty_open", { cols, rows }),
  ptyList: () => invoke<Term[]>("pty_list"),
  ptyWrite: (id: string, data: string) => invoke<boolean>("pty_write", { id, data }),
  ptyResize: (id: string, cols: number, rows: number) => invoke<boolean>("pty_resize", { id, cols, rows }),
  ptyScrollback: (id: string) => invoke<string>("pty_scrollback", { id }),
  ptyClose: (id: string) => invoke<boolean>("pty_close", { id }),
  onPtyData: (cb: (e: { id: string; data: string }) => void) => listen<{ id: string; data: string }>("pty://data", (e) => cb(e.payload)),
  onPtyExit: (cb: (e: { id: string; exitCode: number }) => void) => listen<{ id: string; exitCode: number }>("pty://exit", (e) => cb(e.payload)),
};

/** One letter for a file's Git state, as VS Code shows it. */
export function gitLetter(f: GitFile): { letter: string; tone: "add" | "mod" | "del" | "conflict" | "untracked" } {
  if (f.conflict) return { letter: "!", tone: "conflict" };
  if (f.untracked) return { letter: "U", tone: "untracked" };
  const c = f.worktree !== "." ? f.worktree : f.index;
  if (c === "A") return { letter: "A", tone: "add" };
  if (c === "D") return { letter: "D", tone: "del" };
  if (c === "R") return { letter: "R", tone: "mod" };
  return { letter: "M", tone: "mod" };
}

/** Monaco's language for a file name. */
export function languageFor(path: string): string {
  const name = path.split("/").pop()?.toLowerCase() ?? "";
  if (name === "dockerfile") return "dockerfile";
  if (name === "makefile") return "makefile";
  const ext = name.includes(".") ? name.split(".").pop()! : "";
  const map: Record<string, string> = {
    ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
    js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
    json: "json", jsonc: "json", md: "markdown", mdx: "markdown", css: "css", scss: "scss", less: "less",
    html: "html", htm: "html", xml: "xml", svg: "xml", yml: "yaml", yaml: "yaml", toml: "ini", ini: "ini", env: "ini",
    py: "python", rs: "rust", go: "go", java: "java", kt: "kotlin", swift: "swift", c: "c", h: "c", cpp: "cpp", hpp: "cpp",
    cs: "csharp", rb: "ruby", php: "php", sh: "shell", bash: "shell", zsh: "shell", ps1: "powershell", bat: "bat", cmd: "bat",
    sql: "sql", graphql: "graphql", gql: "graphql", lua: "lua", r: "r", dart: "dart", vue: "html", svelte: "html",
  };
  return map[ext] ?? "plaintext";
}
