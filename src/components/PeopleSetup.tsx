import { useEffect, useState } from "react";
import { api, inTauri, type RoleId, type RoleStatus, type SetupApplied } from "../lib/ipc";

const ROLE_INFO: Record<RoleId, { title: string; what: string; icon: string }> = {
  ask: { title: "Ask questions", icon: "💬", what: "Chat with Claude or a local model, your knowledge packs and agents. No code, no terminal, no changing connections or keys." },
  developer: { title: "Developer (limited)", icon: "🛠", what: "Also the Code view on the projects you pick: edit, commit, Claude Code edits. No push, no terminal, no changing connections or keys." },
  full: { title: "Full access", icon: "🔑", what: "Everything, as on your own machine." },
};

/** The role this Forge AI runs as, kept current from every window. */
export function useRole() {
  const [role, setRole] = useState<RoleStatus | null>(null);
  useEffect(() => {
    if (!inTauri) return;
    void api.roleStatus().then(setRole).catch(() => undefined);
    const off = api.onRoleChanged(setRole);
    return () => void off.then((f) => f()).catch(() => undefined);
  }, []);
  return role;
}

/**
 * Settings › People: set someone up (a setup file you send them), use a setup
 * file you were sent, and the role this machine is set up as.
 */
export function PeopleSetup({ onSignInClaude }: { onSignInClaude: () => void }) {
  const role = useRole();
  const [name, setName] = useState("");
  const [pick, setPick] = useState<RoleId>("ask");
  const [pin, setPin] = useState("");
  const [projects, setProjects] = useState<{ name: string; parent: string }[]>([]);
  const [packs, setPacks] = useState<{ id: string; name: string }[]>([]);
  const [agents, setAgents] = useState<{ id: string; name: string }[]>([]);
  const [chosen, setChosen] = useState<{ projects: string[]; packs: string[]; agents: string[]; connect: string[] }>({ projects: [], packs: [], agents: [], connect: ["claude"] });
  const [made, setMade] = useState<string | null>(null);
  const [applied, setApplied] = useState<SetupApplied | null>(null);
  const [unlock, setUnlock] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const clean = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");

  useEffect(() => {
    if (!inTauri || role?.role !== "full") return;
    void api.codeProjects().then((l) => setProjects(l.map((p) => ({ name: p.name, parent: p.parent })))).catch(() => undefined);
    void api.knowledgeList().then((l) => setPacks(l.map((p) => ({ id: p.id, name: p.name })))).catch(() => undefined);
    void api.agentList().then((l) => setAgents(l.map((a) => ({ id: a.id, name: a.name })))).catch(() => undefined);
  }, [role?.role]);

  const toggle = (k: keyof typeof chosen, v: string) =>
    setChosen((c) => ({ ...c, [k]: c[k].includes(v) ? c[k].filter((x) => x !== v) : [...c[k], v] }));

  async function make() {
    setErr(null); setMade(null);
    try {
      const r = await api.setupMake({ name: name.trim(), role: pick, pin, ...chosen, projects: pick === "developer" ? chosen.projects : [] });
      if (r.saved) setMade(r.saved);
    } catch (e) { setErr(clean(e)); }
  }
  async function use() {
    setErr(null); setApplied(null);
    try {
      const r = await api.setupApply(unlock || undefined);
      if (!r.cancelled) setApplied(r);
    } catch (e) { setErr(clean(e)); }
  }

  if (!inTauri || !role) return null;

  return (
    <div className="ppl">
      <h3>People</h3>

      {role.role !== "full" ? (
        <div className="ppl-me">
          <span className="ppl-icon" aria-hidden>{ROLE_INFO[role.role].icon}</span>
          <div>
            <b>Set up {role.name ? `for ${role.name}` : ""} as {ROLE_INFO[role.role].title}</b>
            <p className="hint">{ROLE_INFO[role.role].what}{role.projects.length ? ` Projects: ${role.projects.join(", ")}.` : ""}</p>
            <div className="ppl-row">
              <input type="password" inputMode="numeric" aria-label="PIN" placeholder="PIN" value={unlock} onChange={(e) => setUnlock(e.target.value)} />
              <button className="ghostbtn small" disabled={!unlock} onClick={() => void api.roleChange({ role: "full", pin: unlock }).then(() => setUnlock("")).catch((e) => setErr(clean(e)))}>Unlock full access</button>
              <button className="ghostbtn small" onClick={() => void use()}>Use another setup file…</button>
            </div>
          </div>
        </div>
      ) : (
        <>
          <p className="hint">Set someone up in a minute: pick what they can do, make a setup file, and send it to them privately. They open Forge AI, choose <b>Use a setup file</b>, and sign in to Claude with their own account.</p>
          <div className="ppl-roles" role="radiogroup" aria-label="What they can do">
            {(["ask", "developer", "full"] as const).map((r) => (
              <button key={r} role="radio" aria-checked={pick === r} className={`ppl-role${pick === r ? " on" : ""}`} onClick={() => setPick(r)}>
                <span className="ppl-icon" aria-hidden>{ROLE_INFO[r].icon}</span>
                <b>{ROLE_INFO[r].title}</b>
                <span className="hint">{ROLE_INFO[r].what}</span>
              </button>
            ))}
          </div>
          <div className="ppl-row">
            <input aria-label="Their name" placeholder="Their name" value={name} onChange={(e) => setName(e.target.value)} />
            {pick !== "full" && <input aria-label="PIN to lock it" inputMode="numeric" placeholder="PIN to lock it (4–8 digits)" value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, "").slice(0, 8))} />}
          </div>
          {pick === "developer" && (
            <fieldset className="ppl-pick"><legend>Projects they can work on</legend>
              {projects.map((p) => (
                <label key={p.name}><input type="checkbox" checked={chosen.projects.includes(p.name)} onChange={() => toggle("projects", p.name)} /> {p.name} <span className="hint">{p.parent}</span></label>
              ))}
              <span className="hint">They need their own clone of each, in ~/code or ~/Code. Forge AI finds it by its folder name.</span>
            </fieldset>
          )}
          {packs.length > 0 && (
            <fieldset className="ppl-pick"><legend>Knowledge packs to give them</legend>
              {packs.map((p) => <label key={p.id}><input type="checkbox" checked={chosen.packs.includes(p.id)} onChange={() => toggle("packs", p.id)} /> {p.name}</label>)}
            </fieldset>
          )}
          {agents.length > 0 && (
            <fieldset className="ppl-pick"><legend>Agents to give them</legend>
              {agents.map((a) => <label key={a.id}><input type="checkbox" checked={chosen.agents.includes(a.id)} onChange={() => toggle("agents", a.id)} /> {a.name}</label>)}
            </fieldset>
          )}
          <fieldset className="ppl-pick"><legend>Connect for them</legend>
            {([["claude", "The Claude app (so Claude can use Forge AI and these packs)"], ["vscode", "VS Code"], ["cursor", "Cursor"]] as const).map(([id, label]) => (
              <label key={id}><input type="checkbox" checked={chosen.connect.includes(id)} onChange={() => toggle("connect", id)} /> {label}</label>
            ))}
          </fieldset>
          <div className="ppl-row">
            <button className="btn primary" disabled={!name.trim() || (pick !== "full" && pin.length < 4)} onClick={() => void make()}>Make their setup file…</button>
            <button className="ghostbtn" onClick={() => void use()}>Use a setup file on this computer…</button>
          </div>
          {made && <p className="ppl-ok">Saved {made.split(/[\\/]/).pop()}. Send it to {name || "them"} privately: it holds the packs you ticked. Keep the PIN to yourself.</p>}
        </>
      )}

      {applied && (
        <div className="ppl-ok">
          <b>All set{applied.name ? `, ${applied.name}` : ""}.</b> {ROLE_INFO[applied.role].title}
          {applied.packs ? ` · ${applied.packs} knowledge pack${applied.packs === 1 ? "" : "s"}` : ""}
          {applied.agents ? ` · ${applied.agents} agent${applied.agents === 1 ? "" : "s"}` : ""}
          {applied.connected.length ? ` · connected ${applied.connected.join(", ")}` : ""}
          {applied.projectsMissing.length ? <div className="hint">Not on this computer yet: {applied.projectsMissing.join(", ")}. Clone them into ~/code and they appear in Code.</div> : null}
          <div className="ppl-row"><button className="btn primary small" onClick={onSignInClaude}>Next: sign in to Claude</button></div>
        </div>
      )}
      {err && <p className="sheet-bad">{err}</p>}
    </div>
  );
}
