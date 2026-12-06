import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { code, languageFor, type GitFile, type GitStatus, type WsState } from "../lib/code";
import { EditorPane, disposeModel, isDirty, markSaved, modelText, openModel, renameModel, type DiffSpec } from "../components/code/EditorPane";
import { FileTree } from "../components/code/FileTree";
import { GitPanel } from "../components/code/GitPanel";
import { TerminalPanel, type TerminalApi } from "../components/code/TerminalPanel";

/**
 * A project folder, worked on the way VS Code does it: files on the left,
 * the editor in the middle, terminals underneath, Git beside the files.
 */

type Tab = {
  path: string;
  /** "file" edits the file; "diff" shows its changes against Git, read-only. */
  kind: "file" | "diff";
  staged?: boolean;
  mtimeMs?: number;
  bom?: boolean;
  eol?: "lf" | "crlf";
  /** Set for files the editor will not load (binary or too large). */
  note?: string;
  dirty: boolean;
  /** The file changed on disk while it had unsaved edits here. */
  stale?: boolean;
};
const tabKey = (t: Pick<Tab, "path" | "kind" | "staged">) => `${t.kind}:${t.staged ? "s" : ""}:${t.path}`;

function useDark() {
  const get = () => document.documentElement.dataset.theme !== "light";
  const [dark, setDark] = useState(get);
  useEffect(() => {
    const mo = new MutationObserver(() => setDark(get()));
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => mo.disconnect();
  }, []);
  return dark;
}

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export default function Code({ active }: { active: boolean }) {
  const dark = useDark();
  const [ws, setWs] = useState<WsState | null>(null);
  const [side, setSide] = useState<"files" | "git">("files");
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [current, setCurrent] = useState<string | null>(null);
  const [diff, setDiff] = useState<DiffSpec | null>(null);
  const [git, setGit] = useState<GitStatus | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [termOpen, setTermOpen] = useState(false);
  const [termHeight, setTermHeight] = useState(260);
  const [cursor, setCursor] = useState<[number, number]>([1, 1]);
  const [error, setError] = useState<string | null>(null);
  const [quick, setQuick] = useState<{ q: string; hits: string[]; i: number } | null>(null);
  const [cloneUrl, setCloneUrl] = useState("");
  const termApi = useRef<TerminalApi | null>(null);
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;

  const tab = tabs.find((t) => tabKey(t) === current) ?? null;
  const gitMap = useMemo(() => new Map((git && git.repo ? git.files : []).map((f) => [f.path, f])), [git]);

  const report = useCallback((m: string) => setError(m), []);
  const refreshGit = useCallback(async () => { try { setGit(await code.gitStatus()); } catch (e) { setGit({ repo: false }); report(msg(e)); } }, [report]);

  useEffect(() => { void code.state().then(setWs).catch((e) => report(msg(e))); }, [report]);
  useEffect(() => { if (ws?.root) void refreshGit(); }, [ws?.root, refreshGit]);

  const adopt = (s: WsState) => {
    if (s.canceled) return;
    // A different folder: close what belonged to the old one.
    for (const t of tabsRef.current) if (t.kind === "file") disposeModel(t.path);
    setTabs([]); setCurrent(null); setDiff(null); setGit(null);
    setWs(s); setRefreshKey((k) => k + 1); setSide("files");
  };

  // Files changed on disk (an editor, git, a build, Claude): refresh the tree,
  // Git, and any open file that has no unsaved edits here.
  useEffect(() => {
    const off = code.onChanged(async ({ paths, git: g }) => {
      setRefreshKey((k) => k + 1);
      if (g) void refreshGit();
      const changed = new Set(paths);
      for (const t of tabsRef.current) {
        if (t.kind !== "file" || t.note || !changed.has(t.path)) continue;
        try {
          const f = await code.read(t.path);
          if (f.mtimeMs === t.mtimeMs) continue;
          if (isDirty(t.path)) { setTabs((l) => l.map((x) => (x === t ? { ...x, stale: true } : x))); continue; }
          if (f.text !== null) openModel(t.path, f.text);
          setTabs((l) => l.map((x) => (tabKey(x) === tabKey(t) ? { ...x, mtimeMs: f.mtimeMs, stale: false } : x)));
        } catch {
          // Deleted on disk; the tab stays so unsaved work is not lost.
        }
      }
    });
    return () => { void off.then((f) => f()); };
  }, [refreshGit]);

  const openFile = useCallback(async (path: string) => {
    const key = tabKey({ path, kind: "file" });
    setDiff(null);
    if (tabsRef.current.some((t) => tabKey(t) === key)) { setCurrent(key); return; }
    try {
      const f = await code.read(path);
      const note = f.binary ? "This file is binary, so it is not shown in the editor." : f.tooLarge ? `This file is ${(f.size / 1024 / 1024).toFixed(1)} MB, too large for the editor. Open it from the terminal.` : undefined;
      if (f.text !== null) openModel(path, f.text);
      setTabs((l) => [...l, { path, kind: "file", mtimeMs: f.mtimeMs, bom: f.bom, eol: f.eol, note, dirty: false }]);
      setCurrent(key);
    } catch (e) { report(msg(e)); }
  }, [report]);

  const openDiff = useCallback(async (f: GitFile, staged: boolean) => {
    try {
      const original = f.untracked ? "" : await code.gitOriginal(f.orig ?? f.path, staged ? "HEAD" : (f.index !== "." ? "INDEX" : "HEAD"));
      let modified = "";
      if (staged) modified = await code.gitOriginal(f.path, "INDEX");
      else if (f.worktree !== "D") { const r = await code.read(f.path); modified = r.text ?? "(binary or too large to show)"; }
      const t: Tab = { path: f.path, kind: "diff", staged, dirty: false };
      setTabs((l) => (l.some((x) => tabKey(x) === tabKey(t)) ? l : [...l, t]));
      setCurrent(tabKey(t));
      setDiff({ path: f.path, original, modified });
    } catch (e) { report(msg(e)); }
  }, [report]);

  const select = (t: Tab) => {
    setCurrent(tabKey(t));
    if (t.kind === "diff") {
      const f = gitMap.get(t.path);
      if (f) void openDiff(f, !!t.staged); else setDiff({ path: t.path, original: "", modified: "" });
    } else setDiff(null);
  };

  const closeTab = (t: Tab) => {
    if (t.kind === "file" && isDirty(t.path) && !window.confirm(`${t.path} has unsaved changes. Close it and lose them?`)) return;
    if (t.kind === "file") disposeModel(t.path);
    const l = tabsRef.current;
    const i = l.findIndex((x) => tabKey(x) === tabKey(t));
    const rest = l.filter((_, j) => j !== i);
    setTabs(rest);
    if (tabKey(t) === current) {
      const next = rest[Math.min(i, rest.length - 1)];
      if (next) select(next); else { setCurrent(null); setDiff(null); }
    }
  };

  const save = useCallback(async () => {
    const t = tabsRef.current.find((x) => tabKey(x) === current);
    if (!t || t.kind !== "file" || t.note) return;
    const text = modelText(t.path);
    if (text === null) return;
    try {
      const r = await code.write(t.path, text, { expectMtimeMs: t.stale ? undefined : t.mtimeMs, bom: t.bom });
      markSaved(t.path);
      setTabs((l) => l.map((x) => (tabKey(x) === tabKey(t) ? { ...x, mtimeMs: r.mtimeMs, dirty: false, stale: false } : x)));
      void refreshGit();
    } catch (e) { report(msg(e)); }
  }, [current, refreshGit, report]);

  const onDirtyChange = useCallback((path: string, dirty: boolean) => {
    setTabs((l) => l.map((x) => (x.kind === "file" && x.path === path && x.dirty !== dirty ? { ...x, dirty } : x)));
  }, []);

  // Keyboard shortcuts, only while this view is showing.
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === "s") { e.preventDefault(); void save(); }
      else if (mod && e.key.toLowerCase() === "p" && ws?.root) { e.preventDefault(); setQuick({ q: "", hits: [], i: 0 }); }
      else if (e.ctrlKey && e.key === "`") { e.preventDefault(); setTermOpen((o) => !o); }
      else if (mod && e.shiftKey && e.key.toLowerCase() === "g") { e.preventDefault(); setSide("git"); }
      else if (mod && e.shiftKey && e.key.toLowerCase() === "e") { e.preventDefault(); setSide("files"); }
      else if (mod && e.key.toLowerCase() === "w" && tab) { e.preventDefault(); closeTab(tab); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  useEffect(() => {
    if (!quick) return;
    const t = setTimeout(() => { void code.find(quick.q).then((hits) => setQuick((x) => (x ? { ...x, hits: hits.slice(0, 50), i: 0 } : x))).catch(() => undefined); }, 120);
    return () => clearTimeout(t);
  }, [quick?.q]); // eslint-disable-line react-hooks/exhaustive-deps

  const runInTerminal = (command: string) => { setTermOpen(true); setTimeout(() => void termApi.current?.run(command), 50); };

  const dragTerm = (e: React.MouseEvent) => {
    const startY = e.clientY;
    const startH = termHeight;
    const move = (m: MouseEvent) => setTermHeight(Math.min(window.innerHeight - 200, Math.max(120, startH + startY - m.clientY)));
    const up = () => { window.removeEventListener("mousemove", move); window.removeEventListener("mouseup", up); };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  if (!ws) return <div className="code-view"><p className="muted pad">Loading…</p></div>;

  if (!ws.root) {
    return (
      <div className="code-view code-welcome">
        <div className="cw-card">
          <h1>Code</h1>
          <p className="muted">Open a project folder to edit its files, run terminals and use Git, the way you would in VS Code.</p>
          <div className="cw-acts">
            <button className="btn primary" onClick={() => void code.openDialog().then(adopt).catch((e) => report(msg(e)))}>Open folder…</button>
          </div>
          <div className="cw-clone">
            <label htmlFor="cw-clone-url">Clone from GitHub</label>
            <div className="cw-row">
              <input id="cw-clone-url" placeholder="owner/repository or https://github.com/…" value={cloneUrl} onChange={(e) => setCloneUrl(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter" && cloneUrl.trim()) void code.gitClone(cloneUrl.trim()).then(adopt).catch((er) => report(msg(er))); }} />
              <button className="btn" disabled={!cloneUrl.trim()} onClick={() => void code.gitClone(cloneUrl.trim()).then(adopt).catch((e) => report(msg(e)))}>Clone…</button>
            </div>
          </div>
          {ws.recent.length > 0 && (
            <div className="cw-recent">
              <h2>Recent</h2>
              {ws.recent.map((f) => (
                <div key={f} className="cw-recent-row">
                  <button className="link" onClick={() => void code.openRecent(f).then(adopt).catch((e) => report(msg(e)))} title={f}>
                    <strong>{f.split(/[\\/]/).pop()}</strong> <span className="muted">{f}</span>
                  </button>
                  <button className="x" aria-label={`Forget ${f}`} onClick={() => void code.forgetRecent(f).then(setWs)}>×</button>
                </div>
              ))}
            </div>
          )}
          {error && <p className="code-error" role="alert">{error} <button className="link" onClick={() => setError(null)}>Dismiss</button></p>}
        </div>
      </div>
    );
  }

  const branch = git && git.repo ? git.branch : null;
  const changeCount = git && git.repo ? git.files.length : 0;

  return (
    <div className="code-view">
      <div className="code-main">
        <nav className="code-activity" aria-label="Code panels">
          <button className={side === "files" ? "active" : ""} onClick={() => setSide("files")} aria-label="Files" title="Files (⇧⌘E)">▤</button>
          <button className={side === "git" ? "active" : ""} onClick={() => setSide("git")} aria-label="Source Control" title="Source Control (⇧⌘G)">
            ⑂{changeCount > 0 && <span className="badge">{changeCount > 99 ? "99+" : changeCount}</span>}
          </button>
          <button className={termOpen ? "active" : ""} onClick={() => setTermOpen((o) => !o)} aria-label="Terminal" title="Terminal (⌃`)">⌨</button>
          <span className="spacer" />
          <button onClick={() => void code.close().then(adopt)} aria-label="Close folder" title="Close folder">⏏</button>
        </nav>
        <aside className="code-side">
          <div style={{ display: side === "files" ? "contents" : "none" }}>
            <FileTree rootName={ws.name ?? ""} activePath={tab?.kind === "file" ? tab.path : null} git={gitMap} refreshKey={refreshKey}
              onOpen={(p) => void openFile(p)} onError={report}
              onRenamed={(from, to) => { renameModel(from, to); setTabs((l) => l.map((t) => (t.path === from ? { ...t, path: to } : t))); setCurrent((c) => (c === tabKey({ path: from, kind: "file" }) ? tabKey({ path: to, kind: "file" }) : c)); }}
              onTrashed={(p) => { for (const t of tabsRef.current) if (t.path === p || t.path.startsWith(p + "/")) { disposeModel(t.path); } setTabs((l) => l.filter((t) => t.path !== p && !t.path.startsWith(p + "/"))); }} />
          </div>
          {side === "git" && <GitPanel status={git} setStatus={setGit} refreshKey={refreshKey} onOpenDiff={(f, s) => void openDiff(f, s)} onRunInTerminal={runInTerminal} onError={report} />}
        </aside>
        <section className="code-center">
          <div className="ed-tabs" role="tablist" aria-label="Open files">
            {tabs.map((t) => (
              <div key={tabKey(t)} className={`ed-tab${tabKey(t) === current ? " active" : ""}`} title={t.path}>
                <button role="tab" aria-selected={tabKey(t) === current} onClick={() => select(t)}>
                  {t.path.split("/").pop()}{t.kind === "diff" ? (t.staged ? " (staged)" : " (changes)") : ""}
                </button>
                <button className="x" aria-label={`Close ${t.path}`} onClick={() => closeTab(t)}>{t.dirty ? "●" : "×"}</button>
              </div>
            ))}
          </div>
          {tab?.stale && <div className="code-banner warn">This file changed on disk while you had unsaved edits. Saving will replace the version on disk.</div>}
          {tab?.note && <div className="code-banner">{tab.note}</div>}
          {!tab && <div className="ed-empty"><p className="muted">Open a file from the left, or press ⌘P to find one.</p></div>}
          <div className="ed-area" style={{ display: tab && !tab.note ? "flex" : "none" }}>
            <EditorPane path={tab?.kind === "file" && !tab.note ? tab.path : null} diff={tab?.kind === "diff" ? diff : null} dark={dark}
              onDirtyChange={onDirtyChange} onSave={() => void save()} onCursor={(l, c) => setCursor([l, c])} />
          </div>
          <div className="code-term" style={{ display: termOpen ? "flex" : "none", height: termHeight }}>
            <div className="code-term-grip" onMouseDown={dragTerm} role="separator" aria-orientation="horizontal" aria-label="Resize terminal" />
            <TerminalPanel dark={dark} visible={termOpen && active} root={ws.root} apiRef={termApi} />
          </div>
        </section>
      </div>
      <footer className="code-status">
        <button onClick={() => setSide("git")} title="Source Control">{branch ? `⑂ ${branch}` : git?.repo === false ? "No Git repository" : "⑂ …"}</button>
        {git && git.repo && git.upstream && <span>↑{git.ahead} ↓{git.behind}</span>}
        <span className="spacer" />
        {error && <button className="code-status-error" onClick={() => setError(null)} title="Dismiss" role="alert">⚠ {error}</button>}
        {tab?.kind === "file" && !tab.note && <><span>Ln {cursor[0]}, Col {cursor[1]}</span><span>{tab.eol === "crlf" ? "CRLF" : "LF"}</span><span>{languageFor(tab.path)}</span></>}
        <button onClick={() => void code.reveal("")} title={ws.root}>{ws.name}</button>
      </footer>

      {quick && (
        <div className="quick-open" role="dialog" aria-label="Go to file" onMouseDown={(e) => { if (e.target === e.currentTarget) setQuick(null); }}>
          <div className="qo-box">
            <input autoFocus placeholder="Go to file…" aria-label="File name" value={quick.q}
              onChange={(e) => setQuick({ ...quick, q: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === "Escape") setQuick(null);
                if (e.key === "ArrowDown") { e.preventDefault(); setQuick({ ...quick, i: Math.min(quick.hits.length - 1, quick.i + 1) }); }
                if (e.key === "ArrowUp") { e.preventDefault(); setQuick({ ...quick, i: Math.max(0, quick.i - 1) }); }
                if (e.key === "Enter") { const h = quick.hits[quick.i]; if (h) { setQuick(null); void openFile(h); } }
              }} />
            <div className="qo-list" role="listbox">
              {quick.hits.map((h, i) => (
                <button key={h} role="option" aria-selected={i === quick.i} className={i === quick.i ? "active" : ""} onMouseDown={() => { setQuick(null); void openFile(h); }}>
                  <strong>{h.split("/").pop()}</strong> <span className="muted">{h}</span>
                </button>
              ))}
              {quick.q && quick.hits.length === 0 && <p className="muted pad small">No file names match.</p>}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
