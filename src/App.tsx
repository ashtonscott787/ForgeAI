import { Agents } from "./views/Agents";
import { Mail } from "./views/Mail";
import { Systems } from "./views/Systems";
import { People } from "./views/People";
import { Browser } from "./views/Browser";
import { GhostMark } from "./components/GhostMark";
import { Boot, type BootStage } from "./components/Boot";
import { ASSISTANTS } from "./lib/assistants";
import { Code } from "./views/Code";
import { EMPTY, add as addUsage, describe as describeUsage, money, wouldHaveCost, type Usage } from "./lib/saved";
import type { BrowserActivity } from "./lib/chat";

// Long enough to be seen and read, short enough that nobody waits on it.
// Long enough to be watched rather than glimpsed. It was 1150ms, which on a
// warm machine is one blink: the stages were drawn and gone before anybody
// could read them.
const BOOT_MIN_MS = 2200;
const BOOT_FADE_MS = 420;
import { cloudRows } from "./lib/cloud";
import { publisherFor } from "./lib/publisher";
import { KEY as CONVERSATIONS_KEY, loadConversations, markDeleted, mergeConversations, newConversation, newTempConversation, saveConversations, titleFrom, type Conversation } from "./lib/history";
import { ClaudeSwitcher } from "./components/ClaudeAccounts";
import { useRole } from "./components/PeopleSetup";
import { SpaceSwitcher } from "./components/SpaceSwitcher";
import { PERSONAL, loadCurrent, loadSpaces, saveCurrent, saveSpaces, spaceOf, type Space } from "./lib/spaces";
import type { ChatMessage } from "./lib/chat";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Chat } from "./views/Chat";
import { Integrations } from "./views/Integrations";
import { MemoryView } from "./views/MemoryView";
import { Models } from "./views/Models";
import { Setup } from "./views/Setup";
import { SettingsView } from "./views/SettingsView";
import {
  api,
  fmtBytes,
  inTauri,
  type Catalogue,
  type EngineStatus,
  type Health,
  type InstalledModel,
  type UpdateInfo,
  type UpdateProgress,
  type MachineCapability,
  type Settings,
  type ProviderStatus,
} from "./lib/ipc";
import type { LocalModel, ModelConfiguration } from "./lib/models";
import { describeInstalled, type InstalledEntry } from "./lib/library";
import { Orb } from "./components/Orb";
import { UpdateCard } from "./components/UpdateCard";
import { markFor } from "./components/Marks";
import "./styles.css";

/** Set by the main process: windows after the first start on a chat of their own. */
const FRESH_WINDOW = typeof location !== "undefined" && new URLSearchParams(location.search).get("fresh") === "1";

type View = "chat" | "code" | "mail" | "people" | "agents" | "systems" | "models" | "memory" | "integrations" | "setup" | "settings";

const DEFAULT_SETTINGS: Settings = {
  theme: "system",
  context_size: null,
  gpu_layers: null,
  threads: null,
  selected_model: null,
  experimental_cluster: false,
};

/** The chat selector lists what is installed, with Auto at the top. */
function selectorRows(installed: InstalledEntry[]): LocalModel[] {
  const auto: LocalModel = {
    value: "auto",
    name: "Auto",
    family: "Best model for this request",
    mark: "generic",
    params: "—",
    iq: 0,
    tps: 0,
    context: 0,
    bytes: 0,
  };
  const rows = installed.map((m) => ({
    value: m.file_name,
    name: m.label,
    author: publisherFor(m.record?.developer),
    family: m.record?.developer ?? "Installed file",
    mark: markFor(m.record?.family ?? m.label),
    params: m.record ? `${m.record.params_b}B` : "GGUF",
    iq: 0,
    tps: 0,
    context: m.record?.max_context ?? 0,
    bytes: m.bytes,
  }));
  return installed.length ? [auto, ...rows] : rows;
}

export default function App() {
  const [view, setView] = useState<View>("chat");
  // What this machine was set up to do. Hidden views are also refused by the main process.
  const role = useRole();
  const [settingsJump, setSettingsJump] = useState<{ id: "claude-accounts" | "people"; at: number } | null>(null);
  const canSee = (v: View) => !role?.views || role.views.includes(v);
  useEffect(() => { if (role?.views && !role.views.includes(view)) setView("chat"); }, [role, view]);
  // File › Use a Setup File…, and Set Up Someone…: both land on Settings › People.
  useEffect(() => {
    if (!inTauri) return;
    const off = api.onNavPeople(() => {
      setView("settings");
      setSettingsJump({ id: "people", at: Date.now() });
    });
    return () => void off.then((f) => f()).catch(() => undefined);
  }, []);
  const [health, setHealth] = useState<Health | null>(null);
  const [self, setSelf] = useState<MachineCapability | null>(null);
  const [cat, setCat] = useState<Catalogue | null>(null);
  const [engine, setEngine] = useState<EngineStatus>({
    running: false,
    port: 0,
    model_file: null,
    base_url: "",
  });
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS);
  const [value, setValue] = useState("auto");
  const [installedFiles, setInstalledFiles] = useState<InstalledModel[]>([]);
  const [configurations, setConfigurations] = useState<Record<string, ModelConfiguration>>({});
  const [providers, setProviders] = useState<ProviderStatus[]>([]);
  // Text and images handed over from the browser. The chat puts them in the composer; the person sends them.
  const [handoff, setHandoff] = useState<{ text: string; images: string[]; browser?: BrowserActivity } | null>(null);
  // The browser pane belongs to a conversation, so switching chats keeps each one's pane as it was.
  const [panes, setPanes] = useState<Record<string, boolean>>({});
  const [convQuery, setConvQuery] = useState("");
  // Chats open beside the main one (at most two more), and the model each uses.
  const [split, setSplit] = useState<string[]>([]);
  const [splitModels, setSplitModels] = useState<Record<string, string>>({});
  const [paneUrl, setPaneUrl] = useState<{ url: string; at: number } | null>(null);
  useEffect(() => {
    if (!inTauri) return;
    void api.providerStatus().then(setProviders).catch(() => undefined);
  }, []);

  // updates
  const [update, setUpdate] = useState<UpdateInfo | null>(null);
  const [checking, setChecking] = useState(false);
  const [uPhase, setUPhase] = useState<"idle" | "downloading" | "verifying" | "ready" | "installing">("idle");
  const [uProgress, setUProgress] = useState<UpdateProgress | null>(null);
  const [uFile, setUFile] = useState<string | null>(null);
  const [uError, setUError] = useState<string | null>(null);
  const [uDismissed, setUDismissed] = useState(false);

  // theme
  const applyTheme = useCallback((pref: Settings["theme"]) => {
    const light = window.matchMedia("(prefers-color-scheme: light)").matches;
    document.documentElement.dataset.theme = pref === "system" ? (light ? "light" : "dark") : pref;
  }, []);

  useEffect(() => {
    applyTheme(settings.theme);
    if (settings.theme !== "system") return;
    const mq = window.matchMedia("(prefers-color-scheme: light)");
    const on = () => applyTheme("system");
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, [settings.theme, applyTheme]);

  // workspaces. Loaded before the conversations, because which chats are
  // listed depends on which one is current.
  const [spaces, setSpaces] = useState<Space[]>(() => loadSpaces());
  const [space, setSpace] = useState<string>(() => loadCurrent(loadSpaces()));
  useEffect(() => saveSpaces(spaces), [spaces]);
  useEffect(() => saveCurrent(space), [space]);

  // conversations
  const [convos, setConvos] = useState<Conversation[]>(() => {
    const l = loadConversations();
    if (FRESH_WINDOW) return [newConversation(loadCurrent(loadSpaces())), ...l];
    return l.length ? l : [newConversation()];
  });
  // Another window changed the chats: take its changes, keep this window's own.
  useEffect(() => {
    const on = (e: StorageEvent) => {
      if (e.key === CONVERSATIONS_KEY) setConvos((l) => mergeConversations(l, loadConversations()));
      if (e.key === "forge.usage.v1" && e.newValue) {
        try { setUsage(JSON.parse(e.newValue) as Usage); } catch { /* ignore */ }
      }
    };
    window.addEventListener("storage", on);
    return () => window.removeEventListener("storage", on);
  }, []);
  const [activeId, setActiveId] = useState<string>(() => convos[0]?.id ?? "");
  /** Chats of the workspace in view. Everything in the sidebar comes from here. */
  const here = useMemo(() => convos.filter((c) => spaceOf(c) === space), [convos, space]);
  const spaceCounts = useMemo(() => {
    const out: Record<string, number> = {};
    for (const c of convos) {
      if (!c.messages.length || c.temporary) continue;
      const id = spaceOf(c);
      out[id] = (out[id] ?? 0) + 1;
    }
    return out;
  }, [convos]);
  const active: Conversation = convos.find((c) => c.id === activeId) ?? convos[0] ?? newConversation();
  useEffect(() => saveConversations(convos), [convos]);
  /** The chats beside the main one that still exist and are not the main one. */
  const splitConvos = useMemo(
    () => split.filter((id) => id !== activeId).map((id) => convos.find((c) => c.id === id)).filter((c): c is Conversation => Boolean(c)),
    [split, convos, activeId],
  );
  /** Opens a new chat beside the ones on screen, up to three in all. */
  const addPane = () => {
    if (splitConvos.length >= 2) return;
    const c = newConversation(space);
    setConvos((l) => [c, ...l]);
    setSplit((l) => [...l.filter((id) => id !== activeId), c.id]);
    setView("chat");
  };
  // Writes name their conversation, so a reply that finishes after a switch lands where it started.
  const setMessagesFor = useCallback(
    (convId: string, m: ChatMessage[] | ((prev: ChatMessage[]) => ChatMessage[])) =>
      setConvos((list) =>
        list.map((c) => {
          if (c.id !== convId) return c;
          const messages = typeof m === "function" ? m(c.messages) : m;
          const firstUser = messages.find((x) => x.role === "user");
          return {
            ...c,
            messages,
            // Anything added after a compaction makes the undo wrong: putting
            // the old messages back would silently drop what was said since.
            // Compaction itself only ever shortens, so it keeps its undo.
            before: messages.length > c.messages.length ? undefined : c.before,
            updated: Date.now(),
            title: c.title === "New chat" && firstUser ? titleFrom(firstUser.content) : c.title,
          };
        }),
      ),
    [activeId],
  );
  /** A chat that leaves nothing behind: not stored, and gone once it is left. */
  const startTempChat = () => {
    setView("chat");
    if (active.temporary) return;
    const c = newTempConversation(space);
    setConvos((l) => [c, ...l]);
    setActiveId(c.id);
  };
  // Leaving a temporary chat ends it. Nothing was ever written to storage, so
  // closing the app ends it too, without any clean-up to run.
  useEffect(() => {
    setConvos((l) => (l.some((c) => c.temporary && c.id !== activeId) ? l.filter((c) => !c.temporary || c.id === activeId) : l));
  }, [activeId]);

  const startNewChat = () => {
    setView("chat");
    // An empty chat is reused — but only if it is in the workspace being
    // worked in. Otherwise "New chat" after a switch would carry on in the
    // workspace just left.
    if (active.messages.length === 0 && spaceOf(active) === space) return;
    const c = newConversation(space);
    setConvos((l) => [c, ...l]);
    setActiveId(c.id);
  };
  /**
   * Moving between workspaces. The open chat follows, so the view is never
   * showing one workspace in the sidebar and another in the pane.
   */
  const switchSpace = (id: string) => {
    setSpace(id);
    setView("chat");
    const mine = convos.filter((c) => spaceOf(c) === id && !c.temporary);
    const next = mine.sort((a, b) => b.updated - a.updated)[0];
    if (next) {
      setActiveId(next.id);
      if (next.unseen) setConvos((l) => l.map((x) => (x.id === next.id ? { ...x, unseen: 0 } : x)));
    } else {
      const c = newConversation(id);
      setConvos((l) => [c, ...l]);
      setActiveId(c.id);
    }
  };

  /**
   * Deleting a workspace never deletes what was said in it. Its chats move to
   * Personal, where they can be found again. Throwing away somebody's
   * conversations as a side effect of tidying a label is not a tidy-up.
   */
  const deleteSpace = (id: string) => {
    if (id === PERSONAL.id) return;
    const count = convos.filter((c) => spaceOf(c) === id && c.messages.length).length;
    const ok = window.confirm(
      count
        ? `Delete this workspace? Its ${count} chat${count === 1 ? "" : "s"} will move to Personal, not be deleted.`
        : "Delete this workspace?",
    );
    if (!ok) return;
    setConvos((l) => l.map((c) => (spaceOf(c) === id ? { ...c, space: PERSONAL.id } : c)));
    setSpaces((l) => l.filter((s) => s.id !== id));
    if (space === id) switchSpace(PERSONAL.id);
  };

  const deleteChat = (id: string) => {
    markDeleted(id);
    setConvos((l) => {
      const rest = l.filter((c) => c.id !== id);
      const next = rest.length ? rest : [newConversation(space)];
      if (id === activeId && next[0]) setActiveId(next[0].id);
      return next;
    });
  };

  // Starting up. The stages are reported as each one actually finishes, rather
  // than on a timer, so a slow stage is visible as itself. Reading model
  // headers is the slow one on a first run, which is why it is last.
  const [boot, setBoot] = useState<BootStage>(inTauri ? "settings" : "ready");
  const [bootError, setBootError] = useState<string | null>(null);
  // What is true right now, handed to the model with every question so it
  // does not have to guess at the date or what it is running on.
  const [envBrief, setEnvBrief] = useState("");
  // What has actually been run here, and what it would have cost elsewhere.
  const [usage, setUsage] = useState<Usage>(() => {
    try { return JSON.parse(localStorage.getItem("forge.usage.v1") || "") as Usage; } catch { return EMPTY; }
  });
  useEffect(() => {
    try {
      const next = JSON.stringify(usage);
      if (localStorage.getItem("forge.usage.v1") !== next) localStorage.setItem("forge.usage.v1", next);
    } catch { /* private window */ }
  }, [usage]);
  // How wide the browser pane is, kept between sessions because a size you
  // chose once should not be chosen again every time.
  const [paneW, setPaneW] = useState(() => localStorage.getItem("forge.pane.width") || "clamp(320px, 38%, 560px)");
  const [paneFull, setPaneFull] = useState(false);
  const [gripping, setGripping] = useState(false);
  useEffect(() => {
    try { localStorage.setItem("forge.pane.width", paneW); } catch { /* private window */ }
  }, [paneW]);

  // The starting screen is held for a moment and then faded out. Every stage
  // it reports is real, and on a warm machine all of them finish inside about
  // a tenth of a second — so the screen was drawn and removed between two
  // frames and nobody ever saw it. Holding it is honest as long as what it
  // says is true; what would not be honest is inventing stages to fill it.
  const [bootVisible, setBootVisible] = useState(inTauri);
  const [bootLeaving, setBootLeaving] = useState(false);
  const bootBegan = useRef(Date.now());

  useEffect(() => {
    if (!bootVisible || boot !== "ready") return;
    const wait = Math.max(0, BOOT_MIN_MS - (Date.now() - bootBegan.current));
    const fade = setTimeout(() => setBootLeaving(true), wait);
    const gone = setTimeout(() => setBootVisible(false), wait + BOOT_FADE_MS);
    return () => { clearTimeout(fade); clearTimeout(gone); };
  }, [boot, bootVisible]);

  const start = useCallback(() => {
    if (!inTauri) return;
    setBootError(null);
    setBoot("settings");
    void (async () => {
      try {
        const [s, e] = await Promise.all([
          api.getSettings().catch(() => DEFAULT_SETTINGS),
          api.engineStatus().catch(() => null),
        ]);
        setSettings(s);
        if (e) setEngine(e);
        if (s.selected_model) setValue(s.selected_model);

        setBoot("hardware");
        const [h, m, envFacts] = await Promise.all([
          api.health().catch(() => null),
          api.detectHardware().catch(() => null),
          api.environmentFacts().catch(() => null),
        ]);
        setHealth(h);
        setSelf(m);
        if (envFacts && envFacts.brief) setEnvBrief(envFacts.brief);

        setBoot("models");
        const [c, inst] = await Promise.all([
          api.catalogue().catch(() => null),
          api.installedModels().catch(() => []),
        ]);
        setCat(c);
        setInstalledFiles(inst);

        setBoot("ready");
      } catch (err) {
        // The app still opens; it says what failed rather than hanging on a
        // screen that cannot finish.
        setBootError(err instanceof Error ? err.message : String(err));
      }
    })();
  }, []);

  useEffect(start, [start]);

  const refreshInstalled = useCallback(() => {
    void api
      .installedModels()
      .then(setInstalledFiles)
      .catch(() => undefined);
  }, []);
  const installed = useMemo(() => describeInstalled(installedFiles), [installedFiles]);
  // One selector: installed local models first, then verified cloud models.
  const models = useMemo(() => [...selectorRows(installed), ...cloudRows(providers)], [installed, providers]);

  const runCheck = useCallback(
    async (manual: boolean) => {
      if (!inTauri) return;
      setChecking(true);
      setUError(null);
      try {
        const info = await api.checkUpdate(settings.update_channel ?? "stable");
        setUpdate(info);
        if (manual) setUDismissed(false);
        const next = { ...settings, last_update_check: Date.now() };
        setSettings(next);
        void api.setSettings(next).catch(() => undefined);
      } catch (e) {
        setUError(e instanceof Error ? e.message : String(e));
      } finally {
        setChecking(false);
      }
    },
    [settings],
  );

  const downloadUpdate = useCallback(async () => {
    if (!update?.installable) return;
    setUPhase("downloading");
    setUError(null);
    try {
      const r = await api.downloadUpdate(update);
      setUPhase("verifying");
      setUFile(r.file);
      setUPhase("ready");
      return r.file;
    } catch (e) {
      setUPhase("idle");
      setUError(e instanceof Error ? e.message : String(e));
      return null;
    }
  }, [update]);

  const installUpdate = useCallback(
    async (file: string) => {
      setUPhase("installing");
      try {
        await api.applyUpdate(file);
      } catch (e) {
        setUPhase("ready");
        setUError(e instanceof Error ? e.message : String(e));
      }
    },
    [],
  );

  // Check on launch and every six hours, unless the user turned it off.
  useEffect(() => {
    if (!inTauri || settings.update_check === false) return;
    const t = setTimeout(() => void runCheck(false), 4000);
    const i = setInterval(() => void runCheck(false), 6 * 60 * 60 * 1000);
    return () => {
      clearTimeout(t);
      clearInterval(i);
    };
    // Re-running on every settings change would re-check constantly.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings.update_check, settings.update_channel]);

  // Fetch in the background when asked to.
  useEffect(() => {
    if (!update?.available || !update.installable) return;
    if (settings.update_download !== true || uPhase !== "idle" || uFile) return;
    void downloadUpdate();
  }, [update, settings.update_download, uPhase, uFile, downloadUpdate]);

  // Settings saved in another window, or by the app itself, replace this window's copy.
  useEffect(() => {
    if (!inTauri) return;
    const off = api.onSettingsChanged((s) => setSettings(s));
    return () => void off.then((f) => f()).catch(() => undefined);
  }, []);
  // Whether this copy is in Applications: if not, the update card offers to move it there.
  const [notInApps, setNotInApps] = useState(false);
  useEffect(() => {
    if (!inTauri) return;
    void api.installState().then((s) => setNotInApps(s.mac && s.packaged && !s.inApplications)).catch(() => undefined);
  }, []);

  useEffect(() => {
    const off = api.onUpdateProgress(setUProgress);
    return () => void off.then((f) => f()).catch(() => undefined);
  }, []);

  // Keep the chosen model persisted so a restart lands where you left off.
  useEffect(() => {
    if (!inTauri || !value || value === settings.selected_model) return;
    const next = { ...settings, selected_model: value };
    setSettings(next);
    void api.setSettings(next).catch(() => undefined);
  }, [value, settings]);


  // The chat beside the code: its own, so the Chat view and the Code view can each have a different one open.
  const [codeChatId, setCodeChatId] = useState<string | null>(null);
  const codeChat = useMemo(() => {
    const found = codeChatId ? convos.find((c) => c.id === codeChatId) : undefined;
    return found ?? here.find((c) => !c.temporary) ?? null;
  }, [codeChatId, convos, here]);
  /** Every chat in this workspace, marked cloud or local by the model that last answered in it. */
  const codeChats = useMemo(() => {
    const cloudNames = new Set(models.filter((m) => m.value.startsWith("cloud:")).flatMap((m) => [m.name, m.value.split(":").slice(2).join(":")]));
    return here
      .filter((c) => !c.temporary && (c.messages.length > 0 || c.id === codeChat?.id))
      .sort((a, b) => b.updated - a.updated)
      .map((c) => {
        const last = [...c.messages].reverse().find((m) => m.role === "assistant" && m.model);
        const model = last?.model ?? "";
        const kind: "cloud" | "local" | "new" = !last ? "new" : /offline, in place of/.test(model) ? "local" : cloudNames.has(model) ? "cloud" : "local";
        return { id: c.id, title: c.title, kind, model: model.replace(/ · offline, in place of .*/, ""), updated: c.updated, unseen: c.unseen };
      });
  }, [here, models, codeChat?.id]);

  /**
   * One chat, for the main pane or one beside it. Up to three are side by side,
   * each with its own conversation and model. Only the main one takes what the
   * browser or another view hands over.
   */
  const chatFor = (conv: Conversation, main: boolean) => (
      <Chat
        key={conv.id}
              models={models}
              installed={installed}
              onEngineChange={setEngine}
              value={main ? value : (splitModels[conv.id] ?? value)}
              configurations={configurations}
              engine={engine}
              health={health}
              self={self}
              onModelChange={main ? setValue : (v) => setSplitModels((p) => ({ ...p, [conv.id]: v }))}
              onConfigurationChange={(v, c) => setConfigurations((p) => ({ ...p, [v]: c }))}
              onGoto={setView}
              // The tier's own context when nothing was chosen, so the
              // meter measures against the window the engine was actually
              // given rather than a number nobody set.
              contextSize={settings.context_size ?? self?.tier_settings?.context ?? 8192}
              showThinking={settings.show_thinking === true}
              onOpenPane={(url) => {
                setPanes((p) => ({ ...p, [activeId]: true }));
                setPaneUrl({ url, at: Date.now() });
              }}
              messages={conv.messages}
              canUndoCompact={Boolean(conv.before?.length)}
              onBeforeCompact={(m) => setConvos((l) => l.map((c) => (c.id === conv.id ? { ...c, before: m } : c)))}
              onUndoCompact={() =>
                setConvos((l) =>
                  l.map((c) =>
                    c.id === conv.id && c.before?.length
                      ? { ...c, messages: c.before, before: undefined, updated: Date.now() }
                      : c,
                  ),
                )
              }
              conversationId={conv.id}
              handoff={main ? handoff : null}
              onHandoffUsed={main ? () => setHandoff(null) : undefined}
              providers={providers}
              onMessagesFor={setMessagesFor}
              onUsage={(prompt, completion) => setUsage((u) => addUsage(u, prompt, completion))}
              onReplyFinished={(cid) => {
                // Only a chat you are not looking at can be unseen.
                if ((cid === activeId || split.includes(cid)) && view === "chat") return;
                if (cid === codeChat?.id && view === "code") return;
                setConvos((l) => l.map((c) => (c.id === cid ? { ...c, unseen: Date.now() } : c)));
              }}
              environment={envBrief}
            />
  );

  return (
    <>
      {bootVisible && (
        <Boot stage={boot} error={bootError} onRetry={start} leaving={bootLeaving} />
      )}
    {/* The app is not marked aria-hidden while the starting screen is up. It
        was, and that hid every control from assistive technology and from
        anything driving the app for just over a second — long enough to make
        the interface tests intermittently fail to find a button that was
        plainly on screen. The starting screen covers the window and takes the
        pointer; that is enough. */}
    <div className="app">
      <div className="titlebar" data-tauri-drag-region>
        <div className="brand">
          <Orb size={20} spin={engine.running} />
          Forge AI
        </div>
        <div className="tb-spacer" />
        <div className="chips">
          {role && role.role !== "full" && (
            <div className="chip on" title={`Set up${role.name ? ` for ${role.name}` : ""} as ${role.label}. Change it in Settings › People (needs the PIN).`}>
              <span className="dot" />
              {role.label}{role.name ? ` · ${role.name}` : ""}
            </div>
          )}
          <ClaudeSwitcher onManage={() => { setView("settings"); setSettingsJump({ id: "claude-accounts", at: Date.now() }); }} />
          <button className="chip newwin" title="New window (⌘⇧N): another Forge AI window to put on another desktop" aria-label="New window" onClick={() => void api.newWindow().catch(() => undefined)}>
            ⧉ New window
          </button>
          <div className={`chip${engine.running ? " on" : ""}`}>
            <span className="dot" />
            {engine.running ? "Local · running" : "Local · idle"}
          </div>
          <div className="chip on">
            <span className="dot" />
            Private
          </div>
        </div>
      </div>

      <div className="body">
        <aside className="side">
          <SpaceSwitcher
            spaces={spaces}
            current={space}
            counts={spaceCounts}
            onPick={switchSpace}
            onCreate={(s) => setSpaces((l) => [...l, s])}
            onRename={(id, name) => setSpaces((l) => l.map((x) => (x.id === id ? { ...x, name } : x)))}
            onDelete={deleteSpace}
          />
          <button className="newchat" onClick={startNewChat}>
            New chat
          </button>
          <nav className="side-nav" aria-label="Sections">
            {(
              [
                ["chat", "Chat"],
                ["code", "Code"],
                ["mail", "Mail"],
                ["people", "People"],
                ["agents", "Agents"],
                ["systems", "Systems"],
                ["models", "Models"],
                ["memory", "Memory"],
                ["integrations", "Integrations"],
                ["setup", "Hardware"],
                ["settings", "Settings"],
              ] as const
            ).filter(([v]) => canSee(v)).map(([v, label]) => (
              <button
                key={v}
                className={`sitem nav${view === v ? " active" : ""}`}
                onClick={() => setView(v)}
              >
                <span>{label}</span>
              </button>
            ))}
          </nav>
          {here.filter((c) => c.messages.length > 0).length > 3 && (
            <input
              className="convsearch"
              type="search"
              aria-label="Search chats"
              placeholder="Search chats"
              value={convQuery}
              onChange={(e) => setConvQuery(e.target.value)}
            />
          )}
          <div className="side-label">Chats</div>
          <div className="convlist">
            {here
              .filter((c) => c.messages.length > 0 && !c.temporary)
              .filter((c) => {
                // Titles alone miss the chat you remember by something said in it.
                const q = convQuery.trim().toLowerCase();
                if (!q) return true;
                return (
                  c.title.toLowerCase().includes(q) ||
                  c.messages.some((m) => m.content.toLowerCase().includes(q))
                );
              })
              .sort((a, b) => b.updated - a.updated)
              .map((c) => (
                <div
                  key={c.id}
                  className={`conv${c.id === activeId && view === "chat" ? " active" : ""}`}
                  onClick={() => {
                    setActiveId(c.id);
                    setView("chat");
                    if (c.unseen) setConvos((l) => l.map((x) => (x.id === c.id ? { ...x, unseen: 0 } : x)));
                  }}
                >
                  <span className="conv-t">{c.title}</span>
                  {c.unseen ? <span className="conv-new" title="Answered since you last looked" aria-label="Unread reply" /> : null}
                  <button
                    className="conv-x"
                    title="Delete conversation"
                    onClick={(e) => {
                      e.stopPropagation();
                      deleteChat(c.id);
                    }}
                  >
                    ×
                  </button>
                </div>
              ))}
          </div>
          {usage.replies > 0 && (
            <div className="sidefoot saved" title={describeUsage(usage)}>
              <b>{money(wouldHaveCost(usage))}</b> not spent · {usage.replies} {usage.replies === 1 ? "reply" : "replies"} here
            </div>
          )}
          {self && (
            <div className="sidefoot">
              {self.backend.toUpperCase()} · {fmtBytes(self.usable_model_bytes)} usable
            </div>
          )}
        </aside>

        <main className="main">
          {!inTauri && (
            <div className="banner warn standalone">
              Preview mode: hardware detection, downloads and inference only work in the desktop app.
            </div>
          )}

          {update?.available && !uDismissed && settings.skipped_version !== update.version && (
            <div className="updateslot">
              <UpdateCard
                info={update}
                progress={uProgress}
                phase={uPhase}
                error={uError}
                onUpdate={() => {
                  void (async () => {
                    const file = uFile ?? (await downloadUpdate());
                    if (file) await installUpdate(file);
                  })();
                }}
                onReveal={uFile ? () => void api.revealUpdate(uFile).catch(() => undefined) : undefined}
                onLater={() => setUDismissed(true)}
                onMove={notInApps ? () => void api.moveToApplications().catch(() => undefined) : undefined}
                onSkip={() => {
                  const next = { ...settings, skipped_version: update.version ?? null };
                  setSettings(next);
                  void api.setSettings(next).catch(() => undefined);
                }}
              />
            </div>
          )}

          <div className="views">
          <section className={`view${view === "chat" ? " active" : ""}`}>
            {active.temporary && (
              <div className="tempnote" role="status">
                <GhostMark /> Temporary chat — not saved, and it ends when you leave it or close Forge AI.
              </div>
            )}
            <div
              className={`chat-split${panes[activeId] ? " withpane" : ""}${paneFull ? " panefull" : ""}${gripping ? " dragging" : ""}`}
              style={{ ["--pane-w" as string]: paneW }}
            >
            <button
              type="button"
              className={`ghost-toggle${active.temporary ? " on" : ""}`}
              aria-pressed={Boolean(active.temporary)}
              title={active.temporary ? "This chat is temporary" : "Start a temporary chat"}
              aria-label={active.temporary ? "This chat is temporary" : "Start a temporary chat"}
              onClick={startTempChat}
            >
              <GhostMark />
            </button>
            <button
              type="button"
              className={`browser-toggle${panes[activeId] ? " on" : ""}`}
              aria-pressed={Boolean(panes[activeId])}
              title={panes[activeId] ? "Hide the browser" : "Open the browser"}
              aria-label={panes[activeId] ? "Hide the browser" : "Open the browser"}
              onClick={() => setPanes((p) => ({ ...p, [activeId]: !p[activeId] }))}
            >
              🌐
            </button>
            <button
              type="button"
              className="split-toggle"
              disabled={splitConvos.length >= 2}
              title={splitConvos.length >= 2 ? "Three chats are open" : "Open another chat beside this one"}
              aria-label="Open another chat beside this one"
              onClick={addPane}
            >
              ◫
            </button>
            <div className={`chat-multi n${1 + splitConvos.length}`}>
              <div className="chat-cell">
                {splitConvos.length > 0 && (
                  <div className="cell-head">
                    <span className="cell-title" title={active.title}>{active.title}</span>
                    <span className="cell-main">Main</span>
                  </div>
                )}
                {chatFor(active, true)}
              </div>
              {splitConvos.map((c) => (
                <div className="chat-cell" key={c.id}>
                  <div className="cell-head">
                    <span className="cell-title" title={c.title}>{c.title}</span>
                    <button className="linkbtn" title="Make this the main chat" onClick={() => {
                      setSplit((l) => l.map((x) => (x === c.id ? activeId : x)));
                      setActiveId(c.id);
                    }}>Main</button>
                    <button className="linkbtn" aria-label={`Close ${c.title}`} title="Close this pane (the chat is kept)" onClick={() => setSplit((l) => l.filter((x) => x !== c.id))}>✕</button>
                  </div>
                  {chatFor(c, false)}
                </div>
              ))}
            </div>
            {panes[activeId] && (
              <div
                className={`pane-grip${gripping ? " dragging" : ""}`}
                role="separator"
                aria-orientation="vertical"
                aria-label="Resize the browser"
                tabIndex={0}
                onPointerDown={(e) => {
                  // Dragging is pointer events on the handle rather than a
                  // library: the pane is a flex item, so all that changes is
                  // one custom property.
                  e.currentTarget.setPointerCapture(e.pointerId);
                  setGripping(true);
                }}
                onPointerMove={(e) => {
                  if (!gripping) return;
                  const w = Math.min(Math.max(window.innerWidth - e.clientX, 280), window.innerWidth - 360);
                  setPaneW(`${Math.round(w)}px`);
                }}
                onPointerUp={(e) => { e.currentTarget.releasePointerCapture(e.pointerId); setGripping(false); }}
                onKeyDown={(e) => {
                  // It has to be movable without a pointer.
                  const cur = parseInt(paneW, 10) || 480;
                  if (e.key === "ArrowLeft") setPaneW(`${Math.min(cur + 40, window.innerWidth - 360)}px`);
                  if (e.key === "ArrowRight") setPaneW(`${Math.max(cur - 40, 280)}px`);
                }}
                onDoubleClick={() => setPaneFull((f) => !f)}
                title="Drag to resize. Double-click for full width."
              />
            )}
            {panes[activeId] && (
              <aside className="chat-pane" aria-label="Browser">
                <Browser
                  compact
                  openUrl={paneUrl}
                  onClose={() => setPanes((p) => ({ ...p, [activeId]: false }))}
                  onSendToChat={(text, images = [], browser) => setHandoff({ text, images, browser })}
                  onToggleFull={() => setPaneFull((f) => !f)}
                />
              </aside>
            )}
            </div>
          </section>

          <section className={`view${view === "code" ? " active" : ""}`}>
            <Code
              models={models}
              installedFiles={installed.map((m) => m.file_name)}
              value={value}
              chats={codeChats}
              chatId={codeChat?.id ?? null}
              onPickChat={(id) => {
                setCodeChatId(id);
                setConvos((l) => l.map((x) => (x.id === id && x.unseen ? { ...x, unseen: 0 } : x)));
              }}
              onNewChat={() => {
                const c = newConversation(space);
                setConvos((l) => [c, ...l]);
                setCodeChatId(c.id);
              }}
              // Only while Code is on screen: a second chat box kept alive behind the Chat view would do everything twice.
              renderChat={() => (codeChat && view === "code" ? chatFor(codeChat, false) : null)}
            />
          </section>

          <section className={`view${view === "mail" ? " active" : ""}`}>
            <Mail onAsk={(text) => { setHandoff({ text, images: [] }); setView("chat"); }} />
          </section>

          <section className={`view${view === "people" ? " active" : ""}`}>
            <People onAsk={(text) => { setHandoff({ text, images: [] }); setView("chat"); }} />
          </section>

          <section className={`view${view === "systems" ? " active" : ""}`}>
            <Systems onAsk={(text) => { setHandoff({ text, images: [] }); setView("chat"); }} />
          </section>

          <section className={`view${view === "agents" ? " active" : ""}`}>
            <Agents
              installed={installed}
              self={self}
              onGetModel={() => setView("models")}
              onMessageAssistant={(aid) => {
                const who = ASSISTANTS.find((x) => x.id === aid);
                if (!who) return;
                // A specialist runs on the model it does best on, when that is downloaded.
                const best = who.bestOn ? installed.find((m) => m.record?.model_id === who.bestOn) : undefined;
                if (best) setValue(best.file_name);
                // A chat of their own, opened with their handle already typed:
                // the chat is with that assistant, not with "the model".
                const c = newConversation();
                c.title = who.name;
                setConvos((l) => [c, ...l]);
                setActiveId(c.id);
                setHandoff({ text: `${who.handle} `, images: [] });
                setView("chat");
              }}
            />
          </section>

          <section className={`view${view === "models" ? " active" : ""}`}>
            <Models
              self={self}
              health={health}
              engine={engine}
              catalogue={cat}
              installed={installedFiles}
              onInstalledChange={refreshInstalled}
              onEngineChange={setEngine}
              onUse={(f) => {
                setValue(f);
                setView("chat");
              }}
            />
          </section>

          <section className={`view${view === "memory" ? " active" : ""}`}>
            <MemoryView />
          </section>

          <section className={`view${view === "integrations" ? " active" : ""}`}>
            <Integrations />
          </section>

          <section className={`view${view === "setup" ? " active" : ""}`}>
            <Setup self={self} health={health} />
          </section>

          <section className={`view${view === "settings" ? " active" : ""}`}>
            <SettingsView
              settings={settings}
              onChange={setSettings}
              version={health?.app_version ?? "—"}
              update={update}
              checking={checking}
              onCheck={() => void runCheck(true)}
              providers={providers}
              onProviders={setProviders}
              models={models}
              onUseModel={setValue}
              jump={settingsJump}
            />
          </section>
          </div>
        </main>
      </div>
    </div>
    </>
  );
}
