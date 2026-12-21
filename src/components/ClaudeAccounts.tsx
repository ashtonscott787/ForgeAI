import { useEffect, useRef, useState } from "react";
import { api, inTauri, type ClaudeAccount, type ClaudeAccounts as Accounts } from "../lib/ipc";

/** Shared by the title-bar switcher and the panel in Settings: the accounts, kept current from every window. */
export function useClaudeAccounts() {
  const [accts, setAccts] = useState<Accounts | null>(null);
  useEffect(() => {
    if (!inTauri) return;
    let live = true;
    void api.claudeAccounts().then((a) => live && setAccts(a)).catch(() => undefined);
    // Who each is signed in as is asked of Claude Code once, in the background.
    void api.claudeAccounts(true).then((a) => live && setAccts(a)).catch(() => undefined);
    const off = api.onClaudeAccounts((a) => live && setAccts(a));
    return () => { live = false; void off.then((f) => f()).catch(() => undefined); };
  }, []);
  return [accts, setAccts] as const;
}

const until = (t: number) => new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

function who(a: ClaudeAccount) {
  if (a.signedIn === false) return "Not signed in";
  const bits = [a.email, a.org, a.plan].filter(Boolean);
  return bits.length ? bits.join(" · ") : a.signedIn ? "Signed in" : "Checking…";
}

/**
 * The account Claude Code is using, in the title bar, and one click to change
 * it. Every window shows the same one.
 */
export function ClaudeSwitcher({ onManage }: { onManage: () => void }) {
  const [accts, setAccts] = useClaudeAccounts();
  const [open, setOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!inTauri) return;
    const off = api.onClaudeSwitched(({ from, to }) => {
      setToast(`${from} reached its limit. Claude Code is now using ${to}.`);
      window.setTimeout(() => setToast(null), 9000);
    });
    return () => void off.then((f) => f()).catch(() => undefined);
  }, []);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [open]);

  if (!accts) return null;
  const active = accts.accounts.find((a) => a.id === accts.active) ?? accts.accounts[0];
  // One account and nobody has added another: nothing to switch, so nothing drawn.
  if (accts.accounts.length < 2) return null;

  return (
    <div className="ccsw" ref={ref}>
      <button className={`chip on ccsw-btn${active?.exhaustedUntil ? " warn" : ""}`} aria-haspopup="menu" aria-expanded={open}
        title={`Claude Code is using ${active?.label}${active?.email ? ` (${active.email})` : ""}`} onClick={() => setOpen((o) => !o)}>
        <span className="dot" />
        Claude · {active?.label}
        <span aria-hidden>▾</span>
      </button>
      {open && (
        <div className="ccsw-menu" role="menu">
          {accts.accounts.map((a) => (
            <button key={a.id} role="menuitemradio" aria-checked={a.id === accts.active} className={`ccsw-row${a.id === accts.active ? " on" : ""}`}
              disabled={a.signedIn === false}
              onClick={() => void api.claudeAccountUse(a.id).then((x) => { setAccts(x); setOpen(false); })}>
              <span className="ccsw-tick">{a.id === accts.active ? "✓" : ""}</span>
              <span className="ccsw-text">
                <b>{a.label}</b>
                <span className="hint">{a.exhaustedUntil ? `Limit reached · back at ${until(a.exhaustedUntil)}` : who(a)}</span>
              </span>
            </button>
          ))}
          <label className="ccsw-auto">
            <input type="checkbox" checked={accts.autoSwitch} onChange={(e) => void api.claudeAccountAuto(e.target.checked).then(setAccts)} />
            Switch to the next account when one reaches its limit
          </label>
          <button className="linkbtn ccsw-manage" onClick={() => { setOpen(false); onManage(); }}>Manage accounts…</button>
        </div>
      )}
      {toast && <div className="ccsw-toast" role="status">{toast}</div>}
    </div>
  );
}

/** Settings: add each Claude account once, sign it in, and choose the one in use. */
export function ClaudeAccountsPanel() {
  const [accts, setAccts] = useClaudeAccounts();
  const [label, setLabel] = useState("");
  const [email, setEmail] = useState("");
  const [signing, setSigning] = useState<string | null>(null);
  const [lines, setLines] = useState<string[]>([]);
  const [code, setCode] = useState("");
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (!inTauri) return;
    const off = api.onClaudeLogin(({ id, line }) => { if (id === signing) setLines((l) => [...l, line].slice(-12)); });
    return () => void off.then((f) => f()).catch(() => undefined);
  }, [signing]);

  async function signIn(id: string, mail?: string) {
    setErr(null); setLines([]); setCode(""); setSigning(id);
    try {
      setAccts(await api.claudeAccountLogin(id, mail || undefined));
    } catch (e) {
      setErr(e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "") : String(e));
    } finally {
      setSigning(null);
    }
  }

  async function addAccount() {
    const name = label.trim();
    if (!name) return;
    const a = await api.claudeAccountAdd(name);
    setLabel("");
    const mail = email.trim();
    setEmail("");
    setAccts(await api.claudeAccounts());
    await signIn(a.id, mail);
  }

  if (!inTauri) return null;
  const url = lines.map((l) => l.match(/https:\/\/\S+/)?.[0]).filter(Boolean).pop();

  return (
    <div className="ccacc">
      <h3>Claude accounts</h3>
      <p className="hint">
        Add each Claude account once (one for work and one for a client, say) and each stays signed in. Switch from the title bar, or let
        Forge AI move to the next account when one reaches its limit.
      </p>
      {accts && (
        <>
          <ul className="ccacc-list">
            {accts.accounts.map((a) => (
              <li key={a.id} className={a.id === accts.active ? "on" : ""}>
                <div className="ccacc-main">
                  <b>{a.label}</b>
                  {a.id === accts.active && <span className="ccacc-tag">In use</span>}
                  {a.exhaustedUntil && <span className="ccacc-tag warn">Limit reached · back at {until(a.exhaustedUntil)}</span>}
                  <div className="hint">{a.thisComputer ? `Claude Code's own sign-in on this computer · ${who(a)}` : who(a)}</div>
                </div>
                <div className="ccacc-acts">
                  {a.id !== accts.active && a.signedIn !== false && (
                    <button className="ghostbtn small" onClick={() => void api.claudeAccountUse(a.id).then(setAccts)}>Use</button>
                  )}
                  {!a.thisComputer && (
                    <button className="ghostbtn small" disabled={!!signing} onClick={() => void signIn(a.id, a.email ?? undefined)}>
                      {a.signedIn ? "Sign in again" : "Sign in"}
                    </button>
                  )}
                  {!a.thisComputer && (
                    <button className="ghostbtn small" onClick={() => {
                      const n = window.prompt("Name this account", a.label);
                      if (n) void api.claudeAccountRename(a.id, n).then(setAccts);
                    }}>Rename</button>
                  )}
                  {!a.thisComputer && (
                    <button className="ghostbtn small" onClick={() => {
                      if (window.confirm(`Sign ${a.label} out of Forge AI and remove it?`)) void api.claudeAccountRemove(a.id).then(setAccts);
                    }}>Remove</button>
                  )}
                </div>
              </li>
            ))}
          </ul>
          <label className="ccsw-auto">
            <input type="checkbox" checked={accts.autoSwitch} onChange={(e) => void api.claudeAccountAuto(e.target.checked).then(setAccts)} />
            Switch to the next account when one reaches its limit
          </label>
        </>
      )}

      {signing ? (
        <div className="ccacc-signin" role="status">
          <b>Signing in…</b>
          <p className="hint">
            Your browser has opened Claude's sign-in page. Sign in with the account you want here. If it signs you straight in as your
            other account, sign out of claude.ai in the browser first, or copy the link into a private window.
          </p>
          {url && (
            <div className="code-acts">
              <button className="ghostbtn small" onClick={() => void navigator.clipboard.writeText(url)}>Copy the sign-in link</button>
            </div>
          )}
          <div className="ccacc-code">
            <input aria-label="Code from the sign-in page" placeholder="Paste the code here if the page shows one" value={code} onChange={(e) => setCode(e.target.value)} />
            <button className="ghostbtn small" disabled={!code.trim()} onClick={() => { void api.claudeAccountCode(signing, code); setCode(""); }}>Send code</button>
            <button className="ghostbtn small" onClick={() => void api.claudeAccountCancel(signing)}>Cancel</button>
          </div>
        </div>
      ) : (
        <div className="ccacc-add">
          <input aria-label="Account name" placeholder="Name, e.g. Work" value={label} onChange={(e) => setLabel(e.target.value)} />
          <input aria-label="Email (optional)" placeholder="Email (optional)" value={email} onChange={(e) => setEmail(e.target.value)} />
          <button className="btn primary small" disabled={!label.trim()} onClick={() => void addAccount().catch((e) => setErr(String(e?.message ?? e)))}>
            Add and sign in
          </button>
        </div>
      )}
      {err && <p className="sheet-bad">{err}</p>}
    </div>
  );
}
