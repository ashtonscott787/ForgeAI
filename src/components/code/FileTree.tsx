import { useCallback, useEffect, useState } from "react";
import { code, gitLetter, type Entry, type GitFile } from "../../lib/code";

type Props = {
  rootName: string;
  activePath: string | null;
  git: Map<string, GitFile>;
  /** Bumped by the parent when files changed on disk. */
  refreshKey: number;
  onOpen: (path: string) => void;
  onRenamed: (from: string, to: string) => void;
  onTrashed: (path: string) => void;
  onError: (message: string) => void;
};

type Editing = { mode: "new-file" | "new-dir"; parent: string } | { mode: "rename"; path: string; name: string } | null;

const parentOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

export function FileTree({ rootName, activePath, git, refreshKey, onOpen, onRenamed, onTrashed, onError }: Props) {
  const [children, setChildren] = useState<Map<string, Entry[]>>(new Map());
  const [open, setOpen] = useState<Set<string>>(new Set([""]));
  const [selected, setSelected] = useState<string>("");
  const [editing, setEditing] = useState<Editing>(null);
  const [draft, setDraft] = useState("");

  const load = useCallback(async (dir: string) => {
    try {
      const list = await code.list(dir);
      setChildren((m) => new Map(m).set(dir, list));
    } catch (e) {
      // A folder that vanished is closed, not an error.
      setOpen((s) => { const n = new Set(s); n.delete(dir); return n; });
      if (dir === "") onError(e instanceof Error ? e.message : String(e));
    }
  }, [onError]);

  // Everything open is re-read when the disk changes; closed folders load when opened.
  useEffect(() => { for (const d of open) void load(d); }, [refreshKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const toggle = (e: Entry) => {
    setSelected(e.path);
    if (e.kind !== "dir") { onOpen(e.path); return; }
    setOpen((s) => {
      const n = new Set(s);
      if (n.has(e.path)) n.delete(e.path);
      else { n.add(e.path); void load(e.path); }
      return n;
    });
  };

  /** New things go in the selected folder, or beside the selected file. */
  const targetDir = () => {
    const sel = selected;
    if (!sel) return "";
    const isDir = [...children.values()].flat().find((x) => x.path === sel)?.kind === "dir";
    return isDir ? sel : parentOf(sel);
  };

  const begin = (mode: "new-file" | "new-dir") => {
    const parent = targetDir();
    setOpen((s) => new Set(s).add(parent));
    void load(parent);
    setEditing({ mode, parent });
    setDraft("");
  };

  const commit = async () => {
    const ed = editing;
    setEditing(null);
    const name = draft.trim();
    if (!ed || !name) return;
    try {
      if (ed.mode === "rename") {
        if (name === ed.name) return;
        const r = await code.rename(ed.path, name);
        onRenamed(ed.path, r.path);
        await load(parentOf(ed.path));
        setSelected(r.path);
      } else {
        const r = await code.create(ed.parent, name, ed.mode === "new-dir" ? "dir" : "file");
        await load(ed.parent);
        setSelected(r.path);
        if (ed.mode === "new-file") onOpen(r.path);
      }
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    }
  };

  const trash = async (e: Entry) => {
    if (!window.confirm(`Move "${e.name}" to the Trash? You can put it back from the Trash.`)) return;
    try {
      await code.trash(e.path);
      onTrashed(e.path);
      await load(parentOf(e.path));
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  /** A folder shows a dot when anything inside it has changed. */
  const dirChanged = (dir: string) => { for (const p of git.keys()) if (p.startsWith(dir + "/")) return true; return false; };

  const input = (indent: number) => (
    <div className="ft-row editing" style={{ paddingLeft: 8 + indent * 12 }}>
      <input
        autoFocus
        className="ft-input"
        value={draft}
        aria-label="Name"
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Enter") void commit(); if (e.key === "Escape") setEditing(null); }}
        onBlur={() => void commit()}
      />
    </div>
  );

  const render = (dir: string, depth: number): React.ReactNode => {
    const list = children.get(dir);
    if (!list) return <div className="ft-row muted" style={{ paddingLeft: 8 + depth * 12 }}>Loading…</div>;
    return (
      <>
        {editing && editing.mode !== "rename" && editing.parent === dir && input(depth)}
        {list.map((e) => {
          const g = git.get(e.path);
          const mark = g ? gitLetter(g) : null;
          const isOpen = open.has(e.path);
          if (editing?.mode === "rename" && editing.path === e.path) return <div key={e.path}>{input(depth)}</div>;
          return (
            <div key={e.path}>
              <div
                className={`ft-row${e.path === activePath ? " active" : ""}${e.path === selected ? " selected" : ""}${mark ? ` git-${mark.tone}` : ""}${e.heavy ? " heavy" : ""}`}
                style={{ paddingLeft: 8 + depth * 12 }}
                role="treeitem"
                aria-expanded={e.kind === "dir" ? isOpen : undefined}
                aria-selected={e.path === selected}
                tabIndex={0}
                onClick={() => toggle(e)}
                onKeyDown={(k) => { if (k.key === "Enter") toggle(e); if (k.key === "F2") { setEditing({ mode: "rename", path: e.path, name: e.name }); setDraft(e.name); } }}
                title={e.path}
              >
                <span className="ft-twist">{e.kind === "dir" ? (isOpen ? "▾" : "▸") : ""}</span>
                <span className="ft-name">{e.name}</span>
                {mark && <span className="ft-git" title="Git status">{mark.letter}</span>}
                {!mark && e.kind === "dir" && dirChanged(e.path) && <span className="ft-dot" aria-label="Changes inside" />}
                <span className="ft-acts">
                  <button aria-label={`Rename ${e.name}`} title="Rename (F2)" onClick={(ev) => { ev.stopPropagation(); setEditing({ mode: "rename", path: e.path, name: e.name }); setDraft(e.name); }}>✎</button>
                  <button aria-label={`Move ${e.name} to the Trash`} title="Move to Trash" onClick={(ev) => { ev.stopPropagation(); void trash(e); }}>🗑</button>
                </span>
              </div>
              {e.kind === "dir" && isOpen && render(e.path, depth + 1)}
            </div>
          );
        })}
      </>
    );
  };

  return (
    <div className="ft">
      <div className="side-head">
        <span className="side-title" title={rootName}>{rootName}</span>
        <span className="side-acts">
          <button onClick={() => begin("new-file")} aria-label="New file" title="New file">＋</button>
          <button onClick={() => begin("new-dir")} aria-label="New folder" title="New folder">⊞</button>
          <button onClick={() => { for (const d of open) void load(d); }} aria-label="Refresh" title="Refresh">↻</button>
          <button onClick={() => setOpen(new Set([""]))} aria-label="Collapse folders" title="Collapse folders">⊟</button>
        </span>
      </div>
      <div className="ft-body" role="tree" aria-label="Files" onClick={(e) => { if (e.target === e.currentTarget) setSelected(""); }}>
        {render("", 0)}
      </div>
    </div>
  );
}
