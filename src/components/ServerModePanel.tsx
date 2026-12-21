import { useEffect, useState } from "react";
import { api } from "../lib/ipc";

/**
 * Forge AI as the model server only: an icon in the menu bar, no window, the
 * model and the shared address kept running for Claude, VS Code and anything
 * else that speaks the OpenAI format or MCP. The window opens from the icon.
 */
export function ServerModePanel() {
  const [st, setSt] = useState<{ server_mode: boolean; tray: boolean; login_item: boolean } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { void api.serverModeStatus().then(setSt).catch(() => undefined); }, []);
  const set = (p: { server_mode?: boolean; login_item?: boolean }) =>
    void api.serverModeSet(p).then((r) => { setSt(r); setErr(null); }).catch((e) => setErr(e instanceof Error ? e.message : String(e)));
  if (!st) return null;
  return (
    <div className="panel">
      <div className="panel-h"><span className="t">Run as a model server</span></div>
      <div className="panel-b">
        <p className="hint">
          Keeps Forge AI in the menu bar with the model and its address running, so Claude, VS Code, Cursor and your
          scripts can use it with the window closed. The icon's menu loads a model, connects apps, copies the address and
          opens this window.
        </p>
        <label className="field-row">
          <input type="checkbox" checked={st.server_mode} onChange={(e) => set({ server_mode: e.target.checked })} />
          <span>Start as the server only, in the menu bar {st.tray && <span className="hint">· running now</span>}</span>
        </label>
        <label className="field-row">
          <input type="checkbox" checked={st.login_item} onChange={(e) => set({ login_item: e.target.checked })} />
          <span>Start the server when I log in</span>
        </label>
        <p className="hint">Switching the server on also switches on sharing (Sharing and privacy, above), on this computer only unless you add your mesh.</p>
        {err && <p className="sheet-bad">{err}</p>}
      </div>
    </div>
  );
}
