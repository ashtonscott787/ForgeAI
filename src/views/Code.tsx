import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type GitCommit, type GitCommitDetail, type GitHubInfo, type GitStatus } from "../lib/ipc";
import type { LocalModel } from "../lib/models";
import { applyEdits, editPrompt, explanation, lineDiff, parseEdits, parsePlan, patchLines, planPrompt, type DiffLine, type FileChange } from "../lib/coder";
import { complete } from "../lib/complete";

/**
 * Code: a repository's working tree, history and GitHub, and an assistant that
 * changes files with a diff to approve before anything is written.
 *
 * Git is the computer's own, run by the main process on a repository opened
 * through the folder dialog. GitHub is read through gh. Nothing is committed,
 * pushed or written without a button being pressed.
 */
type Side = "changes" | "history" | "github";
type Viewer =
  | { kind: "none" }
  | { kind: "file"; path: string; staged: boolean; lines: DiffLine[] }
  | { kind: "commit"; detail: GitCommitDetail; lines: DiffLine[] }
  | { kind: "assistant" };

const ago = (iso: string) => {
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 90) return "just now";
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short" });
};

export function Code({ models, installedFiles, value }: { models: LocalModel[]; installedFiles: string[]; value: string }) {
  const [repos, setRepos] = useState<string[]>([]);
  const [repo, setRepo] = useState<string>("");
  const [st, setSt] = useState<GitStatus | null>(null);
  const [side, setSide] = useState<Side>("changes");
  const [viewer, setViewer] = useState<Viewer>({ kind: "assistant" });
  const [log, setLog] = useState<GitCommit[]>([]);
  const [gh, setGh] = useState<GitHubInfo | null>(null);
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    void api.codeRepos().then((l) => { setRepos(l); if (l[0]) setRepo(l[0]); }).catch(() => undefined);
  }, []);

  const refresh = useCallback(async () => {
    if (!repo) return;
    try {
      setSt(await api.codeStatus(repo));
      setErr(null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }, [repo]);

  useEffect(() => {
    setSt(null); setLog([]); setGh(null);
    void refresh();
  }, [repo, refresh]);

  // The working tree changes under us (an editor, the assistant, a terminal): look again when the window comes back.
  useEffect(() => {
    const on = () => void refresh();
    window.addEventListener("focus", on);
    const t = window.setInterval(on, 8000);
    return () => { window.removeEventListener("focus", on); window.clearInterval(t); };
  }, [refresh]);

  useEffect(() => {
    if (!repo) return;
    if (side === "history") void api.codeLog(repo).then(setLog).catch(() => setLog([]));
    if (side === "github" && !gh) void api.codeGithub(repo).then(setGh).catch((e) => setGh({ available: false, why: String(e?.message ?? e) }));
  }, [side, repo, gh, st?.head]);

  async function act(what: string, fn: () => Promise<GitStatus | void>, done?: string) {
    setBusy(what); setErr(null); setNote(null);
    try {
      const next = await fn();
      if (next) setSt(next);
      if (done) setNote(done);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      void refresh();
    } finally {
      setBusy(null);
    }
  }

  async function openFile(path: string, staged: boolean) {
    try {
      const d = await api.codeDiff(repo, path, staged);
      setViewer({ kind: "file", path, staged, lines: patchLines(d) });
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }

  async function openCommit(hash: string) {
    try {
      const detail = await api.codeShow(repo, hash);
      setViewer({ kind: "commit", detail, lines: patchLines(detail.patch) });
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }

  const staged = st?.files.filter((f) => f.staged) ?? [];
  const unstaged = st?.files.filter((f) => f.unstaged) ?? [];

  async function writeMessage() {
    if (!staged.length) return;
    setBusy("message");
    try {
      const diffs = (await Promise.all(staged.slice(0, 12).map((f) => api.codeDiff(repo, f.path, true)))).join("\n").slice(0, 30_000);
      const reply = await complete(value, installedFiles, {
        system: "Write a git commit message for this diff: a subject line under 72 characters in the imperative, a blank line, then two or three short lines on what changed and why. Only the message.",
        user: diffs,
        maxTokens: 400,
      });
      setMsg(reply.replace(/^```\w*\n?|```$/g, "").trim());
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  if (!repo) {
    return (
      <div className="code-empty">
        <h2>Code</h2>
        <p className="hint">Open a git repository to see its changes, history and GitHub, and to have a model change files for you to review.</p>
        <button className="btn primary" onClick={() => void api.codeOpen().then((r) => { if (r.repo) { setRepos(r.repos ?? []); setRepo(r.repo); } }).catch((e) => setErr(String(e?.message ?? e)))}>
          Open a repository…
        </button>
        {err && <p className="sheet-bad">{err}</p>}
      </div>
    );
  }

  return (
    <div className="codev">
      <aside className="code-side">
        <div className="code-repo">
          <select aria-label="Repository" value={repo} onChange={(e) => {
            if (e.target.value === "__open") {
              void api.codeOpen().then((r) => { if (r.repo) { setRepos(r.repos ?? []); setRepo(r.repo); } }).catch((x) => setErr(String(x?.message ?? x)));
            } else setRepo(e.target.value);
          }}>
            {repos.map((r) => <option key={r} value={r}>{r.split(/[\\/]/).pop()}</option>)}
            <option value="__open">Open another…</option>
          </select>
          <button className="linkbtn" title="Show in Finder" onClick={() => void api.codeReveal(repo)}>Show</button>
        </div>
        {st && (
          <div className="code-branch">
            <span className="code-br" title={st.upstream ? `Tracks ${st.upstream}` : "No upstream"}>⎇ {st.branch || "(detached)"}</span>
            {st.upstream && <span className="hint">↑{st.ahead} ↓{st.behind}</span>}
            <span className="code-acts">
              <button className="ghostbtn small" disabled={!!busy} onClick={() => void act("fetch", () => api.codeFetch(repo), "Fetched.")}>Fetch</button>
              <button className="ghostbtn small" disabled={!!busy} onClick={() => void act("pull", () => api.codePull(repo), "Pulled.")}>Pull</button>
              <button className="ghostbtn small" disabled={!!busy || !st.upstream} onClick={() => {
                if (window.confirm(`Push ${st.branch} to ${st.upstream}?`)) void act("push", () => api.codePush(repo), "Pushed.");
              }}>Push</button>
            </span>
          </div>
        )}
        <div className="seg wide" role="tablist">
          {(["changes", "history", "github"] as const).map((s) => (
            <button key={s} role="tab" aria-selected={side === s} className={side === s ? "on" : ""} onClick={() => setSide(s)}>
              {s === "changes" ? `Changes${st?.files.length ? ` ${st.files.length}` : ""}` : s === "history" ? "History" : "GitHub"}
            </button>
          ))}
        </div>
        {err && <p className="sheet-bad code-msg">{err}</p>}
        {note && <p className="hint code-msg">{note}</p>}

        {side === "changes" && st && (
          <div className="code-list">
            <div className="code-commit">
              <textarea aria-label="Commit message" placeholder={`Message (commit on ${st.branch})`} value={msg} onChange={(e) => setMsg(e.target.value)} rows={3} />
              <div className="code-acts">
                <button className="btn primary small" disabled={!!busy || !staged.length || !msg.trim()} onClick={() => void act("commit", async () => { const r = await api.codeCommit(repo, msg); setMsg(""); return r; }, "Committed.")}>
                  Commit {staged.length ? `${staged.length} file${staged.length === 1 ? "" : "s"}` : ""}
                </button>
                <button className="ghostbtn small" disabled={!!busy || !staged.length} title="The chosen model writes a message from the staged diff" onClick={() => void writeMessage()}>
                  {busy === "message" ? "Writing…" : "Write message"}
                </button>
              </div>
            </div>
            <FileGroup title="Staged" files={staged.map((f) => ({ ...f, isStaged: true }))} active={viewer} onOpen={openFile}
              action={{ label: "−", title: "Unstage", run: (p) => void act("unstage", () => api.codeUnstage(repo, [p])) }}
              all={{ label: "Unstage all", run: () => void act("unstage", () => api.codeUnstage(repo, staged.map((f) => f.path))) }} />
            <FileGroup title="Changes" files={unstaged.map((f) => ({ ...f, isStaged: false }))} active={viewer} onOpen={openFile}
              action={{ label: "+", title: "Stage", run: (p) => void act("stage", () => api.codeStage(repo, [p])) }}
              all={{ label: "Stage all", run: () => void act("stage", () => api.codeStage(repo, unstaged.map((f) => f.path))) }}
              discard={(p) => { if (window.confirm(`Throw away your changes to ${p}? This cannot be undone.`)) void act("discard", () => api.codeDiscard(repo, p)); }} />
            {!st.files.length && <p className="hint">No changes. {st.head && <>Last commit: {st.head}</>}</p>}
          </div>
        )}

        {side === "history" && (
          <ul className="code-list code-log">
            {log.map((c) => (
              <li key={c.hash} className={viewer.kind === "commit" && viewer.detail.hash === c.hash ? "on" : ""}>
                <button onClick={() => void openCommit(c.hash)}>
                  <span className="code-subj">{c.subject}</span>
                  <span className="hint">{c.short} · {c.author} · {ago(c.date)}</span>
                  {c.refs.length > 0 && <span className="code-refs">{c.refs.map((r) => <b key={r}>{r.replace("HEAD -> ", "")}</b>)}</span>}
                </button>
              </li>
            ))}
            {!log.length && <li className="hint">No commits.</li>}
          </ul>
        )}

        {side === "github" && (
          <div className="code-list">
            {!gh && <p className="hint">Asking GitHub…</p>}
            {gh && !gh.available && <p className="hint">{gh.why}</p>}
            {gh?.available && (
              <>
                <p className="hint">
                  <button className="linkbtn" onClick={() => gh.url && void api.codeOpenUrl(gh.url)}>{gh.repo}</button> · {gh.visibility?.toLowerCase()} ·
                  <button className="linkbtn" onClick={() => setGh(null)}> Refresh</button>
                </p>
                <div className="side-label">Pull requests</div>
                <ul className="code-log">
                  {gh.pulls?.map((p) => (
                    <li key={p.number}><button onClick={() => void api.codeOpenUrl(p.url)}>
                      <span className="code-subj">#{p.number} {p.title}{p.isDraft ? " (draft)" : ""}</span>
                      <span className="hint">{p.author?.login} · {p.headRefName} · {ago(p.updatedAt)}{p.reviewDecision ? ` · ${p.reviewDecision.toLowerCase().replace("_", " ")}` : ""}</span>
                    </button></li>
                  ))}
                  {!gh.pulls?.length && <li className="hint">None open.</li>}
                </ul>
                <div className="side-label">Checks</div>
                <ul className="code-log">
                  {gh.runs?.map((r) => (
                    <li key={r.databaseId}><button onClick={() => void api.codeOpenUrl(r.url)}>
                      <span className="code-subj"><span className={`code-run ${r.conclusion || r.status}`} /> {r.displayTitle}</span>
                      <span className="hint">{r.workflowName} · {r.headBranch} · {r.conclusion || r.status.replace("_", " ")} · {ago(r.createdAt)}</span>
                    </button></li>
                  ))}
                  {!gh.runs?.length && <li className="hint">No runs.</li>}
                </ul>
              </>
            )}
          </div>
        )}
      </aside>

      <main className="code-main">
        <div className="code-tabs">
          <button className={viewer.kind === "assistant" ? "on" : ""} onClick={() => setViewer({ kind: "assistant" })}>Assistant</button>
          {viewer.kind === "file" && <button className="on">{viewer.path}{viewer.staged ? " (staged)" : ""}</button>}
          {viewer.kind === "commit" && <button className="on">{viewer.detail.hash.slice(0, 7)}</button>}
        </div>
        <div className={`code-pane${viewer.kind === "assistant" ? " hide" : ""}`}>
          {viewer.kind === "file" && <Diff lines={viewer.lines} />}
          {viewer.kind === "commit" && (
            <>
              <div className="code-cmeta">
                <pre className="code-cmsg">{viewer.detail.message}</pre>
                <p className="hint">{viewer.detail.author} · {new Date(viewer.detail.date).toLocaleString()} · {viewer.detail.files.length} file{viewer.detail.files.length === 1 ? "" : "s"}</p>
              </div>
              <Diff lines={viewer.lines} />
            </>
          )}
        </div>
        {/* Kept mounted, so a task running in it survives looking at a diff. */}
        <div className={`code-pane${viewer.kind === "assistant" ? "" : " hide"}`}>
          <Assistant repo={repo} models={models} installedFiles={installedFiles} initialValue={value} onWritten={() => void refresh()} />
        </div>
      </main>
    </div>
  );
}

function FileGroup({ title, files, active, onOpen, action, all, discard }: {
  title: string;
  files: { path: string; kind: string; isStaged: boolean }[];
  active: Viewer;
  onOpen: (path: string, staged: boolean) => void;
  action: { label: string; title: string; run: (path: string) => void };
  all: { label: string; run: () => void };
  discard?: (path: string) => void;
}) {
  if (!files.length) return null;
  return (
    <div className="code-group">
      <div className="side-label">{title} <span className="hint">{files.length}</span><button className="linkbtn" onClick={all.run}>{all.label}</button></div>
      <ul>
        {files.map((f) => {
          const on = active.kind === "file" && active.path === f.path && active.staged === f.isStaged;
          return (
            <li key={`${f.isStaged}${f.path}`} className={on ? "on" : ""}>
              <button className="code-file" onClick={() => onOpen(f.path, f.isStaged)} title={f.path}>
                <span className={`code-kind k-${f.kind.replace(" ", "-")}`}>{f.kind[0]!.toUpperCase()}</span>
                <span className="code-fname">{f.path.split("/").pop()}</span>
                <span className="code-fdir">{f.path.includes("/") ? f.path.slice(0, f.path.lastIndexOf("/")) : ""}</span>
              </button>
              {discard && f.kind !== "untracked" && <button className="linkbtn" title="Throw away this change" onClick={() => discard(f.path)}>↺</button>}
              <button className="linkbtn" title={action.title} aria-label={`${action.title} ${f.path}`} onClick={() => action.run(f.path)}>{action.label}</button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function Diff({ lines }: { lines: DiffLine[] }) {
  if (!lines.length || (lines.length === 1 && !lines[0]!.text)) return <p className="hint">No difference to show.</p>;
  return (
    <pre className="code-diff">
      {lines.map((l, i) => <div key={i} className={`dl ${l.kind}`}>{l.kind === "gap" ? `⋯ ${l.text}` : l.text || " "}</div>)}
    </pre>
  );
}

type Phase = "idle" | "planning" | "picked" | "editing" | "review";

/**
 * The coding assistant. Plan: the model names files to read. The person can
 * change that list. Edit: the model writes SEARCH/REPLACE blocks, shown per file
 * as a diff, written only on Apply.
 */
function Assistant({ repo, models, installedFiles, initialValue, onWritten }: {
  repo: string;
  models: LocalModel[];
  installedFiles: string[];
  initialValue: string;
  onWritten: () => void;
}) {
  const [model, setModel] = useState(initialValue || "auto");
  /** "review": any model, each change shown as a diff first. "claude": Claude Code edits the files itself. */
  const [mode, setMode] = useState<"review" | "claude">("review");
  const [claude, setClaude] = useState<{ found: boolean; version?: string; why?: string } | null>(null);
  const [claudeModel, setClaudeModel] = useState("default");
  const [claudeLog, setClaudeLog] = useState<{ kind: string; text: string }[]>([]);
  const [claudeRunning, setClaudeRunning] = useState(false);
  const runRef = useRef<string | null>(null);
  const [task, setTask] = useState("");
  const [phase, setPhase] = useState<Phase>("idle");
  const [all, setAll] = useState<string[]>([]);
  const [picked, setPicked] = useState<string[]>([]);
  const [add, setAdd] = useState("");
  const [live, setLive] = useState("");
  const [said, setSaid] = useState("");
  const [changes, setChanges] = useState<FileChange[]>([]);
  const [applied, setApplied] = useState<Record<string, "applied" | "skipped">>({});
  const [err, setErr] = useState<string | null>(null);
  const stop = useRef<AbortController | null>(null);

  useEffect(() => {
    setAll([]); setPicked([]); setChanges([]); setPhase("idle");
    void api.codeFiles(repo).then(setAll).catch(() => setAll([]));
  }, [repo]);

  useEffect(() => {
    if (mode === "claude" && !claude) void api.codeClaudeStatus().then(setClaude).catch(() => setClaude({ found: false, why: "Claude Code could not be checked." }));
  }, [mode, claude]);

  const written = useRef(onWritten);
  written.current = onWritten;
  useEffect(() => {
    const off = api.onCodeClaude(({ runId, kind, text }) => {
      if (runId !== runRef.current) return;
      setClaudeLog((l) => {
        if (kind === "text" && l.length && l[l.length - 1]!.kind === "text") {
          const copy = [...l];
          copy[copy.length - 1] = { kind: "text", text: copy[copy.length - 1]!.text + text };
          return copy;
        }
        return kind === "done" ? l : [...l, { kind, text }];
      });
      if (kind === "tool") written.current();
    });
    return () => void off.then((f) => f()).catch(() => undefined);
  }, []);

  async function runClaude() {
    const runId = `cc${Date.now().toString(36)}`;
    runRef.current = runId;
    setErr(null); setClaudeLog([]); setClaudeRunning(true);
    try {
      await api.codeClaudeRun(repo, task, claudeModel, runId);
      setClaudeLog((l) => [...l, { kind: "note", text: "Done. Its changes are in Changes on the left: open each to review it, then stage and commit, or throw it away." }]);
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      if (/could not be reached|did not finish in time/i.test(why) && installedFiles.length) {
        // Offline: the same task, done the reviewed way by the model on this computer.
        setClaudeLog((l) => [...l, { kind: "note", text: "Offline: Claude can't be reached, so the model on this computer is taking the task, with each change shown for you to apply." }]);
        setMode("review");
        setModel("auto");
        void plan("auto");
      } else if (!/^Stopped/.test(why)) setErr(why);
    } finally {
      setClaudeRunning(false);
      runRef.current = null;
      onWritten();
    }
  }

  const options = useMemo(() => models.filter((m) => m.value !== "auto" || installedFiles.length), [models, installedFiles]);

  /** The repository's own rules, and anything the knowledge packs know about the task. */
  async function guidance(): Promise<string> {
    const parts: string[] = [];
    for (const f of ["AGENTS.md", "CLAUDE.md", ".github/copilot-instructions.md"]) {
      if (!all.includes(f)) continue;
      const t = await api.codeRead(repo, f).catch(() => null);
      if (t) { parts.push(t.slice(0, 6000)); break; }
    }
    const k = await api.knowledgeContext(task).catch(() => null);
    if (k?.text) parts.push(`From the knowledge packs (${k.packs.join(", ")}):\n${k.text.slice(0, 8000)}`);
    return parts.join("\n\n");
  }

  async function plan(useModel = model) {
    setErr(null); setSaid(""); setChanges([]); setApplied({}); setLive("");
    setPhase("planning");
    stop.current = new AbortController();
    try {
      const p = planPrompt(task, all);
      const reply = await complete(useModel, installedFiles, {
        ...p, maxTokens: 400, signal: stop.current.signal, onToken: (t) => setLive((x) => x + t),
        onOffline: (from) => setLive(`Offline: ${from} can't be reached, so the model on this computer is choosing.\n\n`),
      });
      const files = parsePlan(reply, all);
      setPicked(files);
      setPhase("picked");
      if (!files.length) setErr("The model named no files that are in this repository. Add the files it should read below.");
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      setPhase("idle");
    }
  }

  async function edit() {
    setErr(null); setLive("");
    setPhase("editing");
    stop.current = new AbortController();
    try {
      const files = await Promise.all(picked.map(async (path) => ({ path, text: (await api.codeRead(repo, path)) ?? "" })));
      const p = editPrompt(task, files, await guidance());
      const reply = await complete(model, installedFiles, {
        ...p, maxTokens: 16_000, signal: stop.current.signal, onToken: (t) => setLive((x) => x + t),
        onOffline: (from) => setLive(`Offline: ${from} can't be reached, so the model on this computer is writing the changes.\n\n`),
      });
      const edits = parseEdits(reply);
      setSaid(explanation(reply));
      const current: Record<string, string | null> = {};
      for (const e of edits) {
        if (!(e.path in current)) current[e.path] = all.includes(e.path) ? await api.codeRead(repo, e.path).catch(() => null) : null;
      }
      setChanges(applyEdits(current, edits));
      setPhase("review");
      if (!edits.length) setErr("The model did not write any changes in the expected form. Its answer is above; try again, or a larger model.");
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      setPhase("picked");
    }
  }

  async function apply(c: FileChange) {
    try {
      await api.codeWrite(repo, c.path, c.after);
      setApplied((a) => ({ ...a, [c.path]: "applied" }));
      onWritten();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }

  const running = phase === "planning" || phase === "editing";
  const suggestions = add.length > 1 ? all.filter((f) => f.toLowerCase().includes(add.toLowerCase()) && !picked.includes(f)).slice(0, 8) : [];

  return (
    <div className="coder">
      <div className="coder-ask">
        <textarea
          aria-label="What should change"
          placeholder="What should change? e.g. “Add a Refresh button to the orders page that reloads the list”"
          value={task}
          rows={3}
          onChange={(e) => setTask(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && task.trim() && !running) void plan(); }}
        />
        <div className="seg coder-mode" role="tablist" aria-label="How the change is made">
          <button role="tab" aria-selected={mode === "review"} className={mode === "review" ? "on" : ""} onClick={() => setMode("review")}>Review each change</button>
          <button role="tab" aria-selected={mode === "claude"} className={mode === "claude" ? "on" : ""} onClick={() => setMode("claude")}>Claude Code edits</button>
        </div>
        {mode === "review" ? (
          <>
            <div className="code-acts">
              <select aria-label="Model" value={model} onChange={(e) => setModel(e.target.value)}>
                {options.map((m) => <option key={m.value} value={m.value}>{m.name} — {m.family}</option>)}
              </select>
              {running ? (
                <button className="btn small" onClick={() => stop.current?.abort()}>Stop</button>
              ) : (
                <button className="btn primary small" disabled={!task.trim() || !all.length} onClick={() => void plan()}>Find the files</button>
              )}
            </div>
            <p className="hint">Any model, local or cloud. It reads only the files listed below, and nothing is written until you press Apply. Then the change shows in Changes, ready to commit.</p>
          </>
        ) : (
          <>
            <div className="code-acts">
              <select aria-label="Claude model" value={claudeModel} onChange={(e) => setClaudeModel(e.target.value)}>
                <option value="default">Claude Code's default</option>
                <option value="opus">Opus</option>
                <option value="sonnet">Sonnet</option>
                <option value="haiku">Haiku</option>
              </select>
              {claudeRunning ? (
                <button className="btn small" onClick={() => runRef.current && void api.codeClaudeStop(runRef.current)}>Stop</button>
              ) : (
                <button className="btn primary small" disabled={!task.trim() || !claude?.found} onClick={() => void runClaude()}>Run Claude Code</button>
              )}
            </div>
            <p className="hint">
              {claude === null ? "Looking for Claude Code…"
                : claude.found ? `Your Claude Code (${claude.version}), signed in with your own Claude subscription. It reads, searches and edits files in this repository, and nothing else: no shell, no web. Its edits appear in Changes to review, stage or throw away. Offline, the model on this computer takes over.`
                : claude.why}
            </p>
          </>
        )}
      </div>

      {mode === "claude" && claudeLog.length > 0 && (
        <div className="coder-claude">
          {claudeLog.map((l, i) => (
            <div key={i} className={`cc-${l.kind}`}>{l.kind === "tool" ? `› ${l.text}` : l.text}</div>
          ))}
          {claudeRunning && <div className="hint">Working…</div>}
        </div>
      )}

      {err && <p className="sheet-bad">{err}</p>}

      {(phase === "picked" || phase === "editing" || phase === "review") && (
        <div className="coder-files">
          <div className="side-label">Files it will read</div>
          <ul>
            {picked.map((f) => (
              <li key={f}><code>{f}</code> <button className="linkbtn" aria-label={`Leave out ${f}`} onClick={() => setPicked((l) => l.filter((x) => x !== f))}>✕</button></li>
            ))}
          </ul>
          <div className="coder-add">
            <input placeholder="Add a file…" value={add} onChange={(e) => setAdd(e.target.value)} aria-label="Add a file" />
            {suggestions.length > 0 && (
              <ul className="coder-sugg">
                {suggestions.map((s) => <li key={s}><button onClick={() => { setPicked((l) => [...l, s]); setAdd(""); }}>{s}</button></li>)}
              </ul>
            )}
          </div>
          {phase !== "editing" && (
            <button className="btn primary small" disabled={!picked.length} onClick={() => void edit()}>
              {phase === "review" ? "Write the changes again" : "Write the changes"}
            </button>
          )}
        </div>
      )}

      {running && (
        <div className="coder-live">
          <div className="side-label">{phase === "planning" ? "Choosing files…" : "Writing changes…"}</div>
          <pre>{live.slice(-4000) || "Waiting for the model…"}</pre>
        </div>
      )}

      {phase === "review" && (
        <div className="coder-review">
          {said && <div className="coder-said">{said}</div>}
          {changes.map((c) => (
            <div key={c.path} className="coder-change">
              <div className="coder-head">
                <code>{c.path}</code>
                {c.created && <span className="hint">new file</span>}
                <span className="code-acts">
                  {applied[c.path] ? (
                    <span className="hint">{applied[c.path] === "applied" ? "Applied" : "Skipped"}</span>
                  ) : (
                    <>
                      <button className="ghostbtn small" onClick={() => setApplied((a) => ({ ...a, [c.path]: "skipped" }))}>Skip</button>
                      <button className="btn primary small" disabled={c.before === c.after} onClick={() => void apply(c)}>Apply</button>
                    </>
                  )}
                </span>
              </div>
              {c.problems.map((p, i) => <p key={i} className="sheet-bad coder-problem">{p}</p>)}
              <Diff lines={lineDiff(c.before, c.after)} />
            </div>
          ))}
          {changes.length > 1 && changes.some((c) => !applied[c.path] && c.before !== c.after) && (
            <button className="btn primary small" onClick={() => { for (const c of changes) if (!applied[c.path] && c.before !== c.after) void apply(c); }}>
              Apply all
            </button>
          )}
        </div>
      )}
    </div>
  );
}
