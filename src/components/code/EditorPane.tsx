import { useEffect, useRef } from "react";
import { monaco, themeFor } from "../../lib/monaco";
import { languageFor } from "../../lib/code";

/**
 * Open files keep one Monaco model each, outside React, so undo history and
 * cursor survive switching tabs. Models are keyed by the file's path inside
 * the open folder.
 */
const models = new Map<string, monaco.editor.ITextModel>();
const views = new Map<string, monaco.editor.ICodeEditorViewState | null>();
/** The alternative version id at the last save; anything else is unsaved. */
const savedAt = new Map<string, number>();

const uri = (path: string) => monaco.Uri.from({ scheme: "forge-ws", path: "/" + path });

export function openModel(path: string, text: string) {
  let m = models.get(path);
  if (!m) {
    m = monaco.editor.createModel(text, languageFor(path), uri(path));
    models.set(path, m);
  } else if (m.getValue() !== text) {
    m.setValue(text);
  }
  savedAt.set(path, m.getAlternativeVersionId());
  return m;
}
export const modelText = (path: string) => models.get(path)?.getValue() ?? null;
export const markSaved = (path: string) => { const m = models.get(path); if (m) savedAt.set(path, m.getAlternativeVersionId()); };
export const isDirty = (path: string) => { const m = models.get(path); return !!m && savedAt.get(path) !== m.getAlternativeVersionId(); };
export function disposeModel(path: string) {
  models.get(path)?.dispose();
  models.delete(path);
  views.delete(path);
  savedAt.delete(path);
}
/** After a rename on disk, the open model follows the file. */
export function renameModel(from: string, to: string) {
  const m = models.get(from);
  if (!m) return;
  const text = m.getValue();
  const dirty = isDirty(from);
  disposeModel(from);
  const n = openModel(to, text);
  if (dirty) savedAt.set(to, n.getAlternativeVersionId() - 1);
}

export type DiffSpec = { path: string; original: string; modified: string };

type Props = {
  path: string | null;
  diff: DiffSpec | null;
  dark: boolean;
  onDirtyChange: (path: string, dirty: boolean) => void;
  onSave: () => void;
  onCursor: (line: number, col: number) => void;
};

export function EditorPane({ path, diff, dark, onDirtyChange, onSave, onCursor }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const diffHost = useRef<HTMLDivElement>(null);
  const ed = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const de = useRef<monaco.editor.IStandaloneDiffEditor | null>(null);
  const cb = useRef({ onDirtyChange, onSave, onCursor });
  cb.current = { onDirtyChange, onSave, onCursor };
  const current = useRef<string | null>(null);

  useEffect(() => {
    if (!host.current) return;
    const e = monaco.editor.create(host.current, {
      model: null, automaticLayout: true, minimap: { enabled: true }, fontSize: 13, tabSize: 2,
      scrollBeyondLastLine: false, renderWhitespace: "selection", bracketPairColorization: { enabled: true },
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace", smoothScrolling: true,
    });
    e.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => cb.current.onSave());
    const a = e.onDidChangeModelContent(() => { const p = current.current; if (p) cb.current.onDirtyChange(p, isDirty(p)); });
    const b = e.onDidChangeCursorPosition((ev) => cb.current.onCursor(ev.position.lineNumber, ev.position.column));
    ed.current = e;
    return () => { a.dispose(); b.dispose(); e.dispose(); ed.current = null; };
  }, []);

  useEffect(() => { monaco.editor.setTheme(themeFor(dark)); }, [dark]);

  // Switching files: keep the old one's scroll and cursor, restore the new one's.
  useEffect(() => {
    const e = ed.current;
    if (!e) return;
    if (current.current) views.set(current.current, e.saveViewState());
    current.current = path;
    const m = path ? models.get(path) ?? null : null;
    e.setModel(m);
    if (path && m) {
      const v = views.get(path);
      if (v) e.restoreViewState(v);
      e.focus();
    }
  }, [path]);

  useEffect(() => {
    if (!diff) { de.current?.dispose(); de.current = null; return; }
    if (!diffHost.current) return;
    if (!de.current) {
      de.current = monaco.editor.createDiffEditor(diffHost.current, {
        automaticLayout: true, readOnly: true, originalEditable: false, renderSideBySide: true, fontSize: 13,
        fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
      });
    }
    const lang = languageFor(diff.path);
    const o = monaco.editor.createModel(diff.original, lang);
    const m = monaco.editor.createModel(diff.modified, lang);
    const old = de.current.getModel();
    de.current.setModel({ original: o, modified: m });
    old?.original.dispose();
    old?.modified.dispose();
  }, [diff]);

  useEffect(() => () => {
    const m = de.current?.getModel();
    de.current?.dispose();
    m?.original.dispose();
    m?.modified.dispose();
  }, []);

  return (
    <div className="ed-wrap">
      <div ref={host} className="ed-host" style={{ display: diff ? "none" : "block" }} aria-label="Editor" />
      <div ref={diffHost} className="ed-host" style={{ display: diff ? "block" : "none" }} aria-label="Changes" />
    </div>
  );
}
