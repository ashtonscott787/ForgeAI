import { useCallback, useEffect, useState } from "react";
import { code, gitLetter, type Branches, type Commit, type GhStatus, type GitFile, type GitStatus, type Pr } from "../../lib/code";

type Props = {
  status: GitStatus | null;
  setStatus: (s: GitStatus) => void;
  refreshKey: number;
  onOpenDiff: (f: GitFile, staged: boolean) => void;
  onRunInTerminal: (command: string) => void;
  onError: (m: string) => void;
};

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function GitPanel({ status, setStatus, refreshKey, onOpenDiff, onRunInTerminal, onError }: Props) {
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [branches, setBranches] = useState<Branches | null>(null);
  const [log, setLog] = useState<Commit[]>([]);
  const [gh, setGh] = useState<GhStatus | null>(null);
  const [pr, setPr] = useState<Pr>(null);
  const [newBranch, setNewBranch] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const repo = status && status.repo ? status : null;

  const refreshExtras = useCallback(async () => {
    if (!repo) return;
    const [b, l] = await Promise.all([code.gitBranches().catch(() => null), code.gitLog(15).catch(() => [])]);
    setBranches(b);
    setLog(l);
  }, [repo?.branch, repo?.oid]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { void refreshExtras(); }, [refreshExtras, refreshKey]);
  useEffect(() => { void code.ghStatus().then(setGh).catch(() => setGh(null)); }, []);
  useEffect(() => { if (repo && gh?.signedIn) void code.ghPr().then(setPr).catch(() => setPr(null)); else setPr(null); }, [repo?.branch, gh?.signedIn]); // eslint-disable-line react-hooks/exhaustive-deps

  const act = async (label: string, fn: () => Promise<GitStatus | void>, done?: string) => {
    setBusy(label);
    setNote(null);
    try {
      const s = await fn();
      if (s) setStatus(s);
      if (done) setNote(done);
      await refreshExtras();
    } catch (e) {
      onError(msg(e));
    } finally {
      setBusy(null);
    }
  };

  if (!status) return <div className="git-panel"><div className="side-head"><span className="side-title">Source Control</span></div><p className="muted pad">Reading…</p></div>;

  if (!repo) {
    return (
      <div className="git-panel">
        <div className="side-head"><span className="side-title">Source Control</span></div>
        <div className="pad">
          <p className="muted">This folder is not a Git repository, so changes are not being tracked.</p>
          <button className="btn primary" disabled={!!busy} onClick={() => void act("init", () => code.gitInit(), "Repository started.")}>Start a repository</button>
        </div>
      </div>
    );
  }

  const staged = repo.files.filter((f) => !f.untracked && f.index !== "." && !f.conflict);
  const changes = repo.files.filter((f) => f.untracked || f.worktree !== "." || f.conflict);
  const canCommit = message.trim().length > 0 && staged.length > 0 && !busy;

  const row = (f: GitFile, isStaged: boolean) => {
    const g = gitLetter(f);
    const name = f.path.split("/").pop();
    const dir = f.path.includes("/") ? f.path.slice(0, f.path.lastIndexOf("/")) : "";
    return (
      <div key={(isStaged ? "s:" : "c:") + f.path} className={`git-row git-${g.tone}`}>
        <button className="git-file" onClick={() => onOpenDiff(f, isStaged)} title={`Show changes in ${f.path}`}>
          <span className="git-name">{name}</span>
          {dir && <span className="git-dir">{dir}</span>}
        </button>
        {isStaged
          ? <button className="git-act" aria-label={`Unstage ${f.path}`} title="Unstage" onClick={() => void act("unstage", () => code.gitUnstage([f.path]))}>−</button>
          : <button className="git-act" aria-label={`Stage ${f.path}`} title="Stage" onClick={() => void act("stage", () => code.gitStage([f.path]))}>+</button>}
        <span className="git-letter">{g.letter}</span>
      </div>
    );
  };

  return (
    <div className="git-panel">
      <div className="side-head">
        <span className="side-title">Source Control</span>
        <span className="side-acts">
          <button onClick={() => void act("fetch", () => code.gitFetch(), "Fetched.")} disabled={!!busy} title="Fetch from GitHub" aria-label="Fetch">↻</button>
        </span>
      </div>

      <div className="git-branch">
        <label className="sr-only" htmlFor="git-branch-select">Branch</label>
        <select
          id="git-branch-select"
          value={repo.branch ?? ""}
          disabled={!!busy}
          onChange={(e) => {
            const v = e.target.value;
            if (v === "__new") { setNewBranch(""); return; }
            void act("switch", () => code.gitSwitch(v), `Switched to ${v}.`);
          }}
        >
          {!repo.branch && <option value="">(no branch)</option>}
          {(branches?.local ?? (repo.branch ? [{ name: repo.branch, current: true, upstream: null, when: "" }] : [])).map((b) => (
            <option key={b.name} value={b.name}>{b.name}</option>
          ))}
          <option value="__new">New branch…</option>
        </select>
        <span className="git-sync" title={repo.upstream ? `Tracking ${repo.upstream}` : "Not on GitHub yet"}>
          {repo.upstream ? `↑${repo.ahead} ↓${repo.behind}` : "local only"}
        </span>
      </div>
      {newBranch !== null && (
        <div className="git-newbranch">
          <input
            autoFocus
            placeholder="feature/my-change"
            aria-label="New branch name"
            value={newBranch}
            onChange={(e) => setNewBranch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") setNewBranch(null);
              if (e.key === "Enter" && newBranch.trim()) { const n = newBranch.trim(); setNewBranch(null); void act("branch", () => code.gitSwitch(n, true), `Now on ${n}.`); }
            }}
          />
        </div>
      )}

      <div className="git-sync-row">
        <button className="btn" disabled={!!busy || !repo.upstream} title={repo.upstream ? "" : "Publish the branch first"} onClick={() => void act("pull", () => code.gitPull(), "Up to date with GitHub.")}>Pull</button>
        <button className="btn" disabled={!!busy || (!!repo.upstream && repo.ahead === 0)} onClick={() => void act("push", () => code.gitPush(), "Pushed to GitHub.")}>
          {repo.upstream ? "Push" : "Publish branch"}
        </button>
      </div>

      <div className="git-commit">
        <textarea
          rows={3}
          placeholder={staged.length ? "Message (⌘↵ to commit)" : "Stage changes, then write a message"}
          aria-label="Commit message"
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && canCommit) void act("commit", async () => { const s = await code.gitCommit(message); setMessage(""); return s; }, "Committed."); }}
        />
        <button className="btn primary" disabled={!canCommit} onClick={() => void act("commit", async () => { const s = await code.gitCommit(message); setMessage(""); return s; }, "Committed.")}>
          {busy === "commit" ? "Committing…" : `Commit${staged.length ? ` ${staged.length} file${staged.length === 1 ? "" : "s"}` : ""}`}
        </button>
      </div>
      {busy && <p className="muted pad small" role="status">Working: {busy}…</p>}
      {note && !busy && <p className="ok-note pad small" role="status">{note}</p>}

      <div className="git-section">
        <div className="git-section-head">
          <span>Staged changes ({staged.length})</span>
          {staged.length > 0 && <button className="link" onClick={() => void act("unstage", () => code.gitUnstage(staged.map((f) => f.path)))}>Unstage all</button>}
        </div>
        {staged.map((f) => row(f, true))}
      </div>
      <div className="git-section">
        <div className="git-section-head">
          <span>Changes ({changes.length})</span>
          {changes.length > 0 && <button className="link" onClick={() => void act("stage", () => code.gitStage(changes.map((f) => f.path)))}>Stage all</button>}
        </div>
        {changes.map((f) => row(f, false))}
        {repo.files.length === 0 && <p className="muted pad small">No changes. Everything is committed.</p>}
      </div>

      <div className="git-section">
        <div className="git-section-head"><span>GitHub</span></div>
        <div className="pad gh">
          {!gh && <p className="muted small">Checking the GitHub CLI…</p>}
          {gh && !gh.installed && (
            <p className="small">Install the GitHub CLI from <a href="https://cli.github.com" target="_blank" rel="noreferrer">cli.github.com</a> to sign in, open pull requests and clone your repositories.</p>
          )}
          {gh && gh.installed && !gh.signedIn && (
            <>
              <p className="small muted">Sign in once and Git can push to GitHub without asking again.</p>
              <button className="btn" onClick={() => onRunInTerminal("gh auth login --web --git-protocol https && gh auth setup-git")}>Sign in to GitHub</button>
              <button className="link" onClick={() => void code.ghStatus().then(setGh)}>I've signed in</button>
            </>
          )}
          {gh?.signedIn && (
            <>
              <p className="small muted">Signed in{gh.user ? ` as ${gh.user}` : ""}.</p>
              <div className="gh-acts">
                <button className="btn" onClick={() => void code.ghOpen("repo").catch((e) => onError(msg(e)))}>Open on GitHub</button>
                {pr
                  ? <button className="btn" onClick={() => void code.ghOpen("pr").catch((e) => onError(msg(e)))}>Pull request #{pr.number} ({pr.isDraft ? "draft" : pr.state.toLowerCase()})</button>
                  : <button className="btn" disabled={!repo.upstream || !!busy} title={repo.upstream ? "" : "Publish the branch first"}
                      onClick={() => void act("pull request", async () => { const r = await code.ghPrCreate({ draft: true }); setNote(`Draft pull request opened: ${r.url}`); setPr(await code.ghPr()); })}>Create pull request</button>}
              </div>
            </>
          )}
        </div>
      </div>

      {log.length > 0 && (
        <div className="git-section">
          <div className="git-section-head"><span>Recent commits</span></div>
          {log.map((c) => (
            <div key={c.hash} className="git-commit-row" title={`${c.hash}\n${c.author}`}>
              <span className="git-subject">{c.subject}</span>
              <span className="git-when">{c.when}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
