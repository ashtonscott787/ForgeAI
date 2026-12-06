import { useCallback, useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { code, type Term } from "../../lib/code";

/** Each tab keeps its xterm alive while hidden, so nothing is lost switching tabs. */
type Live = { term: Terminal; fit: FitAddon; host: HTMLDivElement; info: Term; exited: boolean };

const DARK = { background: "#1c1c1a", foreground: "#e8e6df", cursor: "#d57a58", selectionBackground: "#d57a5855" };
const LIGHT = { background: "#faf9f5", foreground: "#1f1e1c", cursor: "#c96a4a", selectionBackground: "#c96a4a44" };

export type TerminalApi = { run: (text: string) => Promise<void>; focus: () => void };

type Props = { dark: boolean; visible: boolean; root: string | null; apiRef: React.MutableRefObject<TerminalApi | null> };

export function TerminalPanel({ dark, visible, root, apiRef }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const live = useRef(new Map<string, Live>());
  const [tabs, setTabs] = useState<{ id: string; title: string; exited: boolean }[]>([]);
  const [active, setActive] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const sync = () => setTabs([...live.current.values()].map((l) => ({ id: l.info.id, title: l.info.title, exited: l.exited })));

  const fitActive = useCallback(() => {
    if (!active) return;
    const l = live.current.get(active);
    if (!l || !l.host.offsetParent) return;
    try {
      l.fit.fit();
      void code.ptyResize(l.info.id, l.term.cols, l.term.rows);
    } catch { /* not laid out yet */ }
  }, [active]);

  const open = useCallback(async () => {
    setError(null);
    if (!box.current) return null;
    const host = document.createElement("div");
    host.className = "term-host";
    box.current.appendChild(host);
    const term = new Terminal({
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace", fontSize: 12.5, cursorBlink: true,
      theme: dark ? DARK : LIGHT, allowProposedApi: false, scrollback: 5000, macOptionIsMeta: true,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    try { fit.fit(); } catch { /* hidden */ }
    let info: Term;
    try {
      info = await code.ptyOpen(term.cols || 100, term.rows || 24);
    } catch (e) {
      term.dispose();
      host.remove();
      setError(e instanceof Error ? e.message : String(e));
      return null;
    }
    term.onData((d) => { void code.ptyWrite(info.id, d); });
    live.current.set(info.id, { term, fit, host, info, exited: false });
    setActive(info.id);
    sync();
    return info.id;
  }, [dark]);

  const close = useCallback(async (id: string) => {
    const l = live.current.get(id);
    if (!l) return;
    await code.ptyClose(id).catch(() => undefined);
    l.term.dispose();
    l.host.remove();
    live.current.delete(id);
    const rest = [...live.current.keys()];
    setActive((a) => (a === id ? rest[rest.length - 1] ?? null : a));
    sync();
  }, []);

  useEffect(() => {
    const offs: Promise<() => void>[] = [
      code.onPtyData(({ id, data }) => live.current.get(id)?.term.write(data)),
      code.onPtyExit(({ id, exitCode }) => {
        const l = live.current.get(id);
        if (!l) return;
        l.exited = true;
        l.term.write(`\r\n\x1b[2m[process exited with code ${exitCode}]\x1b[0m\r\n`);
        sync();
      }),
    ];
    return () => { offs.forEach((p) => p.then((off) => off())); };
  }, []);

  // Closing every terminal when the app closes is the main process's job; here only the views go.
  useEffect(() => () => { for (const l of live.current.values()) l.term.dispose(); }, []);

  useEffect(() => {
    for (const [id, l] of live.current) l.host.style.display = id === active ? "block" : "none";
    const t = setTimeout(fitActive, 30);
    if (active) live.current.get(active)?.term.focus();
    return () => clearTimeout(t);
  }, [active, fitActive, visible]);

  useEffect(() => {
    for (const l of live.current.values()) l.term.options.theme = dark ? DARK : LIGHT;
  }, [dark]);

  useEffect(() => {
    if (!box.current) return;
    const ro = new ResizeObserver(() => fitActive());
    ro.observe(box.current);
    return () => ro.disconnect();
  }, [fitActive]);

  // Opening the panel the first time starts a terminal in the open folder.
  useEffect(() => { if (visible && live.current.size === 0 && root) void open(); }, [visible, root, open]);

  apiRef.current = {
    /** Types a command into a new terminal, as if the person typed it. */
    run: async (text: string) => {
      const id = await open();
      if (id) setTimeout(() => { void code.ptyWrite(id, text + "\r"); }, 400);
    },
    focus: () => { if (active) live.current.get(active)?.term.focus(); },
  };

  return (
    <div className="term-panel">
      <div className="term-tabs" role="tablist" aria-label="Terminals">
        {tabs.map((t, i) => (
          <div key={t.id} className={`term-tab${t.id === active ? " active" : ""}${t.exited ? " exited" : ""}`}>
            <button role="tab" aria-selected={t.id === active} onClick={() => setActive(t.id)}>
              {t.title} {i + 1}
            </button>
            <button className="x" aria-label={`Close terminal ${i + 1}`} onClick={() => void close(t.id)}>×</button>
          </div>
        ))}
        <button className="term-new" onClick={() => void open()} aria-label="New terminal" title="New terminal">+</button>
        {error && <span className="term-err" role="alert">{error}</span>}
      </div>
      <div className="term-box" ref={box} />
    </div>
  );
}
