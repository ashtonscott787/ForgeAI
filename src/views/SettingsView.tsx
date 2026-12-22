import { CloudPanel } from "../components/CloudPanel";
import { ClaudeAccountsPanel } from "../components/ClaudeAccounts";
import { PeopleSetup } from "../components/PeopleSetup";
import { TierPanel } from "../components/TierPanel";
import { SkillsPanel, ConnectorsPanel } from "../components/Extensions";
import { McpPanel } from "../components/McpPanel";
import { ConnectPanel } from "../components/ConnectPanel";
import { SharePanel } from "../components/SharePanel";
import { ServerModePanel } from "../components/ServerModePanel";
import { KnowledgePanel } from "../components/KnowledgePanel";
import { SearchSettings } from "../components/SearchSettings";
import { MailPanel } from "../components/MailPanel";
import { useEffect, useState } from "react";
import { api, type ProviderStatus, type Settings, type UpdateInfo } from "../lib/ipc";
import type { LocalModel } from "../lib/models";

/**
 * One category of settings.
 *
 * The page used to be all eight of these stacked, which is why it was hard to
 * work: finding one switch meant scrolling past every other. They are now a
 * list on the left and one category at a time on the right. The group still
 * renders its own heading, so a category reads as a page rather than as a
 * fragment that lost its title.
 */
function Group({ title, note, children, active }: { title: string; note?: string; children: React.ReactNode; active: string }) {
  if (active !== title) return null;
  return (
    <section className="setgroup" aria-label={title}>
      <div className="setgroup-h">
        <h3>{title}</h3>
        {note && <p className="hint">{note}</p>}
      </div>
      {children}
    </section>
  );
}

/** The categories, in the order they are listed. Titles match the groups. */
const CATEGORIES = [
  "Answering",
  "AI models",
  "Claude accounts and people",
  "Internet and search",
  "Email",
  "Files and documents",
  "Sharing and privacy",
  "Agents and tools",
  "Inference, appearance and updates",
] as const;
type Category = (typeof CATEGORIES)[number];

export function SettingsView({
  settings,
  onChange,
  version,
  update,
  checking,
  onCheck,
  providers,
  onProviders,
  models,
  onUseModel,
  jump,
}: {
  settings: Settings;
  onChange: (s: Settings) => void;
  version: string;
  update: UpdateInfo | null;
  checking: boolean;
  onCheck: () => void;
  providers: ProviderStatus[];
  onProviders: (p: ProviderStatus[]) => void;
  models: LocalModel[];
  onUseModel: (value: string) => void;
  /** Opens a category from elsewhere (the title bar's Manage accounts, File › Use a Setup File), then scrolls to `id`. */
  jump?: { id: "claude-accounts" | "people"; at: number } | null;
}) {
  const [saved, setSaved] = useState(false);
  const [category, setCategory] = useState<Category>("Answering");
  useEffect(() => {
    if (!jump) return;
    setCategory("Claude accounts and people");
    setQuery("");
    const t = window.setTimeout(() => document.getElementById(jump.id)?.scrollIntoView({ behavior: "smooth", block: "start" }), 80);
    return () => window.clearTimeout(t);
  }, [jump]);
  const [query, setQuery] = useState("");

  const save = async (patch: Partial<Settings>) => {
    const next = { ...settings, ...patch };
    onChange(next);
    try {
      await api.setSettings(next);
      setSaved(true);
      setTimeout(() => setSaved(false), 1200);
    } catch {
      /* the UI already reflects it; a failed write is reported on next load */
    }
  };

  const shown = CATEGORIES.filter((c) => c.toLowerCase().includes(query.trim().toLowerCase()));

  return (
    <>
      <div className="phead wide">
        <h2>Settings</h2>
        <p>Applied the next time a model is loaded. {saved && <span className="savedtag">Saved</span>}</p>
      </div>
      <div className="setshell">
        <nav className="setnav" aria-label="Settings categories">
          <input
            className="convsearch setsearch"
            type="search"
            aria-label="Search settings"
            placeholder="Search settings"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              const hit = CATEGORIES.find((c) => c.toLowerCase().includes(e.target.value.trim().toLowerCase()));
              if (e.target.value.trim() && hit) setCategory(hit);
            }}
          />
          {shown.map((c) => (
            <button
              key={c}
              type="button"
              className={`sitem setcat${c === category ? " active" : ""}`}
              aria-current={c === category ? "page" : undefined}
              onClick={() => setCategory(c)}
            >
              <span>{c}</span>
            </button>
          ))}
          {!shown.length && <p className="hint setnone">Nothing matches that.</p>}
        </nav>
        <div className="scroll setpane">
        <div className="pbody">
          <Group active={category} title="Answering" note="How replies are produced, and what you see while they are.">
            <div className="panel">
              <div className="panel-h"><span className="t">While it answers</span></div>
              <div className="panel-b">
              <Field
                label="Show its thinking and how long it took"
                hint="Models that reason out loud put that working in the reply. Shown as a separate, collapsed section, with the time the answer finished and how long it took."
              >
                <Toggle on={settings.show_thinking === true} onChange={(v) => save({ show_thinking: v })} />
              </Field>
            </div>
            </div>
          </Group>

          <Group active={category} title="AI models" note="Where models come from, and which ones you can use.">
            <CloudPanel providers={providers} onProviders={onProviders} models={models} onUseModel={onUseModel} />
          </Group>

          <Group active={category} title="Claude accounts and people" note="Your Claude accounts, each signed in once, and setting Forge AI up for someone else.">
            <div id="claude-accounts"><ClaudeAccountsPanel /></div>
            <div id="people"><PeopleSetup onSignInClaude={() => document.getElementById("claude-accounts")?.scrollIntoView({ behavior: "smooth" })} /></div>
          </Group>

          <Group active={category} title="Internet and search" note="Where Forge AI looks things up, and what it needs to do so.">
            <SearchSettings settings={settings} onChange={onChange} />
          </Group>

          <Group active={category} title="Email" note="Your own outgoing account. Forge AI drafts; you send.">
            <MailPanel />
          </Group>

          <Group active={category} title="Files and documents" note="Your own documents and notes, which Forge AI can answer from. They stay on this computer.">
            <KnowledgePanel settings={settings} onChange={onChange} />
          </Group>

          <Group active={category} title="Sharing and privacy" note="Letting other apps, and other computers, use the models here. Off until you switch it on.">
            <ServerModePanel />
            <SharePanel />
          </Group>

          <Group active={category} title="Agents and tools" note="Skills you write, and connectors to other tools. Agents themselves live on the Agents page.">
            <ConnectPanel />
            <SkillsPanel />
            <McpPanel />
            <ConnectorsPanel />
          </Group>
          <Group active={category} title="Inference, appearance and updates" note="How models run on this machine, how Forge AI looks, and how it updates.">
          <div className="panel">
            <div className="panel-h"><span className="t">Updates</span></div>
            <div className="panel-b">
              <Field label="Automatically check for updates" hint="Looks at the GitHub releases page on launch and every few hours.">
                <Toggle on={settings.update_check !== false} onChange={(v) => save({ update_check: v })} />
              </Field>
              <Field label="Automatically download updates" hint="Fetches the update in the background once one is found.">
                <Toggle on={settings.update_download === true} onChange={(v) => save({ update_download: v })} />
              </Field>
              <Field label="Install when safe" hint="Applies a downloaded update once nothing is generating or downloading. Forge AI restarts itself.">
                <Toggle on={settings.update_install === true} onChange={(v) => save({ update_install: v })} />
              </Field>
              <Field label="Channel" hint="Beta also offers pre-releases.">
                <select
                  value={settings.update_channel ?? "stable"}
                  onChange={(e) => save({ update_channel: e.target.value as "stable" | "beta", skipped_version: null })}
                >
                  <option value="stable">Stable</option>
                  <option value="beta">Beta</option>
                </select>
              </Field>
              <Field
                label="This version"
                hint={`Forge AI ${version}${settings.last_update_check ? ` · last checked ${new Date(settings.last_update_check).toLocaleString()}` : " · not checked yet"}`}
              >
                <div className="rowbtns">
                  <button className="ghostbtn" disabled={checking} onClick={onCheck}>
                    {checking ? "Checking…" : "Check for updates"}
                  </button>
                  {update?.html_url && (
                    <button className="ghostbtn" onClick={() => void api.openExternal(update.html_url!)}>
                      Release notes
                    </button>
                  )}
                </div>
              </Field>
              {update && !update.available && (
                <p className="fhint">Forge AI {version} is the newest release.</p>
              )}
              {settings.skipped_version && (
                <p className="fhint">
                  Skipping {settings.skipped_version}.{" "}
                  <button className="linkbtn" onClick={() => save({ skipped_version: null })}>
                    Stop skipping
                  </button>
                </p>
              )}
            </div>
          </div>

          <TierPanel />

          <div className="panel">
            <div className="panel-h"><span className="t">Inference</span></div>
            <div className="panel-b">
              <Field
                label="Context size"
                hint="Tokens the model can see at once. Larger uses more memory. Left to the machine unless you choose."
              >
                <select
                  value={settings.context_size ?? ""}
                  onChange={(e) => save({ context_size: e.target.value ? Number(e.target.value) : null })}
                >
                  <option value="">Chosen for this computer</option>
                  {[2048, 4096, 8192, 16384, 32768].map((n) => (
                    <option key={n} value={n}>{n.toLocaleString()}</option>
                  ))}
                </select>
              </Field>

              <Field
                label="Where the model runs"
                hint="Graphics card is fastest where there is one. Processor only avoids the GPU entirely — slower, but it works when video memory is short. Split puts some layers on each."
              >
                <select
                  value={settings.run_mode ?? "gpu"}
                  onChange={(e) => save({ run_mode: e.target.value as "gpu" | "cpu" | "split" })}
                >
                  <option value="gpu">Graphics card</option>
                  <option value="cpu">Processor only</option>
                  <option value="split">Split between both</option>
                </select>
              </Field>

              {(settings.run_mode ?? "gpu") === "split" && (
                <Field label="Layers on the graphics card" hint="The rest stay on the processor.">
                  <input
                    type="number"
                    min={0}
                    max={999}
                    value={settings.split_layers ?? 20}
                    onChange={(e) => save({ split_layers: Number(e.target.value) })}
                  />
                </Field>
              )}

              <Field
                label="Hold the model in memory"
                hint="On, the whole model is read into RAM before answering: faster, but it must fit. Off, it stays on disk and is paged in as needed."
              >
                <Toggle
                  on={settings.load_into_memory === true}
                  onChange={(v) => save({ load_into_memory: v })}
                />
              </Field>

              <Field
                label="Memory Forge AI may use"
                hint="A ceiling on what models may take. Lower it to keep room for other apps; it cannot exceed what this computer has."
              >
                <MemoryBudget settings={settings} save={save} />
              </Field>

              <Field label="CPU threads" hint="Leave empty to let the runtime decide.">
                <input
                  type="number"
                  min={1}
                  max={256}
                  value={settings.threads ?? ""}
                  placeholder="auto"
                  onChange={(e) =>
                    save({ threads: e.target.value === "" ? null : Number(e.target.value) })
                  }
                />
              </Field>
            </div>
          </div>

          <div className="panel">
            <div className="panel-h"><span className="t">Appearance</span></div>
            <div className="panel-b">
              <Field label="Theme" hint="Follows your operating system by default.">
                <div className="seg wide">
                  {(["light", "system", "dark"] as const).map((t) => (
                    <button
                      key={t}
                      className={settings.theme === t ? "on" : ""}
                      onClick={() => save({ theme: t })}
                    >
                      {t === "system" ? "System" : t === "light" ? "Light" : "Dark"}
                    </button>
                  ))}
                </div>
              </Field>
            </div>
          </div>
          </Group>
        </div>
        </div>
      </div>
    </>
  );
}

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint: string;
  children: React.ReactNode;
}) {
  return (
    <div className="field">
      <div className="fieldtext">
        <div className="flabel">{label}</div>
        <div className="fhint">{hint}</div>
      </div>
      <div className="fctl">{children}</div>
    </div>
  );
}

function Toggle({ on, onChange }: { on: boolean; onChange: (v: boolean) => void }) {
  return (
    <button className={`toggle${on ? " on" : ""}`} role="switch" aria-checked={on} onClick={() => onChange(!on)}>
      <span className="knob" />
    </button>
  );
}

/** The ceiling is expressed against the machine's real memory, read live. */
function MemoryBudget({
  settings,
  save,
}: {
  settings: Settings;
  save: (p: Partial<Settings>) => void;
}) {
  const [total, setTotal] = useState(0);
  useEffect(() => {
    void api
      .environment()
      .then((e) => setTotal(e.total_memory_bytes))
      .catch(() => undefined);
  }, []);
  const GiB = 1024 ** 3;
  const max = Math.max(2, Math.floor((total || 8 * GiB) / GiB));
  const current = settings.memory_budget_bytes ? Math.round(settings.memory_budget_bytes / GiB) : max;
  return (
    <div className="budget">
      <input
        type="range"
        min={1}
        max={max}
        step={1}
        value={Math.min(current, max)}
        onChange={(e) => {
          const gib = Number(e.target.value);
          save({ memory_budget_bytes: gib >= max ? null : gib * GiB });
        }}
      />
      <span className="num">
        {Math.min(current, max)} GB{current >= max ? " · no limit" : ""} of {max} GB
      </span>
    </div>
  );
}
