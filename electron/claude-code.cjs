/**
 * Claude through the Claude Code installed on this computer, signed in with the
 * person's own Claude subscription (or their API key): the same sign-in their
 * Claude Code in the terminal or VS Code uses.
 *
 * Forge AI never sees or stores that sign-in. It runs the person's own
 * `claude` in print mode, hands it the conversation on stdin, and reads its
 * streamed answer. Claude Code's own tools, settings, hooks and MCP servers are
 * switched off for these runs, so it answers as a model and does nothing else.
 *
 * Where it looks, newest first: FORGE_CLAUDE_PATH, `claude` on the PATH, the
 * usual install places, and the copy inside the Claude Code extension for VS
 * Code or Cursor.
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, execFileSync } = require("node:child_process");

/** Aliases Claude Code resolves to the current model of each kind. */
const MODELS = [
  { id: "default", label: "Claude (your Claude Code default)" },
  { id: "opus", label: "Claude Opus (latest)" },
  { id: "sonnet", label: "Claude Sonnet (latest)" },
  { id: "haiku", label: "Claude Haiku (latest)" },
];

const exe = process.platform === "win32" ? "claude.exe" : "claude";

function candidates() {
  const home = os.homedir();
  const out = [];
  if (process.env.FORGE_CLAUDE_PATH) out.push(process.env.FORGE_CLAUDE_PATH);
  for (const dir of String(process.env.PATH || "").split(path.delimiter)) if (dir) out.push(path.join(dir, exe));
  out.push(
    path.join(home, ".claude", "local", exe),
    path.join(home, ".local", "bin", exe),
    "/opt/homebrew/bin/claude",
    "/usr/local/bin/claude",
  );
  if (process.platform === "win32") out.push(path.join(process.env.APPDATA || "", "npm", "claude.cmd"));
  // The binary inside the editor extension, newest version first.
  for (const ext of [path.join(home, ".vscode", "extensions"), path.join(home, ".cursor", "extensions"), path.join(home, ".vscode-insiders", "extensions")]) {
    let names = [];
    try { names = fs.readdirSync(ext).filter((n) => n.startsWith("anthropic.claude-code-")); } catch { continue; }
    names.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const n of names) out.push(path.join(ext, n, "resources", "native-binary", exe));
  }
  return out;
}

let cached = null;

/** Where Claude Code is, and its version, or why it was not found. */
function find({ refresh = false } = {}) {
  if (cached && !refresh) return cached;
  for (const p of candidates()) {
    try {
      if (!fs.statSync(p).isFile()) continue;
      const v = execFileSync(p, ["--version"], { timeout: 15_000, encoding: "utf8", windowsHide: true }).trim();
      cached = { found: true, path: p, version: v.split("\n")[0] };
      return cached;
    } catch { /* not this one */ }
  }
  cached = { found: false, why: "Claude Code is not installed. Install it (claude.ai/code, or the Claude Code extension for VS Code) and sign in with your Claude account, then test again." };
  return cached;
}

/** One prompt from a conversation: earlier turns as a transcript, then the latest message. */
function promptFrom(messages) {
  const list = (messages || []).filter((m) => m && typeof m.content === "string");
  if (!list.length) return "";
  const last = list[list.length - 1];
  const earlier = list.slice(0, -1);
  if (!earlier.length) return last.content;
  const t = earlier.map((m) => `${m.role === "assistant" ? "Assistant" : "User"}: ${m.content}`).join("\n\n");
  return `The conversation so far:\n\n${t}\n\nThe user's new message, to answer now:\n\n${last.content}`;
}

/** Words that mean the network, not Claude, failed: these are the ones that fall back to a local model. */
const NETWORK = /ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|network|connection error|unable to connect|fetch failed|offline|getaddrinfo/i;

/** Words that mean this account's plan has run out for now. */
const LIMIT = /rate limit|usage limit|limit reached|hit your (?:\w+ )*limit|out of (?:extra )?usage|limit (?:will )?resets?/i;

class ClaudeCodeError extends Error {
  constructor(message, kind) { super(message); this.name = "ProviderError"; this.kind = kind; }
}

/**
 * Streams one answer. Resolves { tokens, stopReason, usage }, as providers.cjs does.
 * `spawnFn` is for tests.
 */
function streamOnce({ model = "default", system, messages, maxTokens, signal, onToken, timeoutMs = 10 * 60_000, spawnFn = spawn, binary, env = {} }) {
  const where = binary ? { found: true, path: binary } : find();
  if (!where.found) return Promise.reject(new ClaudeCodeError(where.why, "unsupported"));
  const args = [
    "-p",
    "--output-format", "stream-json", "--verbose", "--include-partial-messages",
    "--no-session-persistence",
    // As a model only: no tools, none of the person's settings or hooks, no MCP servers.
    "--tools", "", "--setting-sources", "", "--strict-mcp-config",
  ];
  if (model && model !== "default") args.push("--model", model);
  if (system) args.push("--system-prompt", String(system).slice(0, 20_000));
  return new Promise((resolve, reject) => {
    let child;
    try {
      // A neutral folder, so no project's CLAUDE.md is read into the answer.
      child = spawnFn(where.path, args, { cwd: os.tmpdir(), windowsHide: true, env: { ...process.env, ...env, CLAUDE_CODE_ENTRYPOINT: "forge-ai" } });
    } catch (e) {
      return reject(new ClaudeCodeError(`Claude Code could not start: ${e.message}`, "unsupported"));
    }
    let buf = "", err = "", tokens = 0, stopReason = null, done = false, result = null;
    const usage = { input: null, output: null };
    const finish = (fn) => { if (done) return; done = true; clearTimeout(timer); fn(); };
    const timer = setTimeout(() => { child.kill(); finish(() => reject(new ClaudeCodeError("Claude Code did not finish in time.", "timeout"))); }, timeoutMs);
    signal?.addEventListener("abort", () => { child.kill(); finish(() => reject(new ClaudeCodeError("Stopped.", "cancelled"))); });
    const onLine = (line) => {
      if (!line.trim()) return;
      let e;
      try { e = JSON.parse(line); } catch { return; }
      if (e.type === "stream_event") {
        const ev = e.event || {};
        if (ev.type === "content_block_delta" && ev.delta?.type === "text_delta" && typeof ev.delta.text === "string") {
          tokens += 1;
          onToken?.(ev.delta.text);
        }
        if (ev.type === "message_delta" && ev.delta?.stop_reason) stopReason = ev.delta.stop_reason;
        if (ev.type === "message_delta" && typeof ev.usage?.output_tokens === "number") usage.output = ev.usage.output_tokens;
        if (ev.type === "message_start" && typeof ev.message?.usage?.input_tokens === "number") usage.input = ev.message.usage.input_tokens;
      } else if (e.type === "result") {
        result = e;
      }
    };
    child.stdout.on("data", (d) => {
      buf += d;
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const l of lines) onLine(l);
    });
    child.stderr.on("data", (d) => { err += d; if (err.length > 8000) err = err.slice(-8000); });
    child.on("error", (e) => finish(() => reject(new ClaudeCodeError(`Claude Code could not start: ${e.message}`, "unsupported"))));
    child.on("close", (code) => {
      onLine(buf);
      finish(() => {
        if (result && !result.is_error) {
          // Nothing streamed (an older Claude Code): the whole answer arrives in the result.
          if (!tokens && typeof result.result === "string" && result.result) { tokens = 1; onToken?.(result.result); }
          return resolve({ tokens, stopReason: stopReason || "end_turn", usage });
        }
        const said = String((result && (result.result || result.error)) || err || `Claude Code stopped (exit ${code}).`).trim().slice(0, 600);
        if (/log ?in|logged out|not authenticated|invalid api key|\/login|OAuth/i.test(said)) {
          return reject(new ClaudeCodeError(`Claude Code is not signed in. Open a terminal, run claude, and sign in with your Claude account. (${said})`, "auth"));
        }
        if (LIMIT.test(said)) return reject(Object.assign(new ClaudeCodeError(`Your Claude plan's limit was reached: ${said}`, "rate_limit"), { streamed: tokens > 0 }));
        if (NETWORK.test(said)) return reject(new ClaudeCodeError(`Claude could not be reached: ${said}`, "network"));
        return reject(new ClaudeCodeError(`Claude Code said: ${said}`, "server"));
      });
    });
    child.stdin.on("error", () => { /* it exited early; close reports why */ });
    child.stdin.end(promptFrom(messages));
    void maxTokens; // Claude Code sizes its own answers.
  });
}

/** For the connection test: Claude Code is here, and it answers. */
async function test({ binary } = {}) {
  const where = binary ? { found: true, path: binary } : find({ refresh: true });
  if (!where.found) throw new ClaudeCodeError(where.why, "unsupported");
  await stream({ model: "haiku", messages: [{ role: "user", content: "Reply with the single word: ready" }], binary: where.path, timeoutMs: 90_000, env: accounts ? accounts.envFor(accounts.order()[0]) : {} });
  return { models: MODELS };
}

/**
 * Claude Code working in a repository, as it does in VS Code: it reads, searches
 * and edits files itself. Only file tools are allowed (no shell, no web), edits
 * are accepted as it goes, and every change lands in the working tree, where the
 * Code view shows it to review, stage or throw away. Nothing is committed.
 *
 * onEvent({ kind: "text" | "tool" | "done", text }) as it works.
 */
const AGENT_TOOLS = ["Read", "Glob", "Grep", "Edit", "MultiEdit", "Write", "NotebookEdit"];

function agentOnce({ repo, task, model = "default", onEvent, signal, spawnFn = spawn, binary, timeoutMs = 30 * 60_000, env = {} }) {
  const where = binary ? { found: true, path: binary } : find();
  if (!where.found) return Promise.reject(new ClaudeCodeError(where.why, "unsupported"));
  const args = [
    "-p",
    "--output-format", "stream-json", "--verbose", "--include-partial-messages",
    "--no-session-persistence",
    "--permission-mode", "acceptEdits",
    "--allowedTools", AGENT_TOOLS.join(","),
    "--disallowedTools", "Bash,WebFetch,WebSearch,Task",
    "--strict-mcp-config",
  ];
  if (model && model !== "default") args.push("--model", model);
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnFn(where.path, args, { cwd: repo, windowsHide: true, env: { ...process.env, ...env, CLAUDE_CODE_ENTRYPOINT: "forge-ai" } });
    } catch (e) {
      return reject(new ClaudeCodeError(`Claude Code could not start: ${e.message}`, "unsupported"));
    }
    let buf = "", err = "", done = false, result = null;
    const finish = (fn) => { if (done) return; done = true; clearTimeout(timer); fn(); };
    const timer = setTimeout(() => { child.kill(); finish(() => reject(new ClaudeCodeError("Claude Code did not finish in time.", "timeout"))); }, timeoutMs);
    signal?.addEventListener("abort", () => { child.kill(); finish(() => reject(new ClaudeCodeError("Stopped.", "cancelled"))); });
    const onLine = (line) => {
      if (!line.trim()) return;
      let e;
      try { e = JSON.parse(line); } catch { return; }
      if (e.type === "stream_event") {
        const ev = e.event || {};
        if (ev.type === "content_block_delta" && ev.delta?.type === "text_delta") onEvent?.({ kind: "text", text: ev.delta.text });
      } else if (e.type === "assistant") {
        for (const b of e.message?.content || []) {
          if (b.type !== "tool_use") continue;
          const target = b.input?.file_path || b.input?.path || b.input?.pattern || "";
          onEvent?.({ kind: "tool", text: `${b.name}${target ? ` ${String(target).replace(repo, "").replace(/^[\\/]/, "")}` : ""}` });
        }
      } else if (e.type === "result") {
        result = e;
      }
    };
    child.stdout.on("data", (d) => {
      buf += d;
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const l of lines) onLine(l);
    });
    child.stderr.on("data", (d) => { err += d; if (err.length > 8000) err = err.slice(-8000); });
    child.on("error", (e) => finish(() => reject(new ClaudeCodeError(`Claude Code could not start: ${e.message}`, "unsupported"))));
    child.on("close", (code) => {
      onLine(buf);
      finish(() => {
        if (result && !result.is_error) {
          onEvent?.({ kind: "done", text: typeof result.result === "string" ? result.result : "" });
          return resolve({ result: result.result || "", turns: result.num_turns ?? null });
        }
        const said = String((result && (result.result || result.error)) || err || `Claude Code stopped (exit ${code}).`).trim().slice(0, 600);
        if (/log ?in|not authenticated|invalid api key|\/login|OAuth/i.test(said)) return reject(new ClaudeCodeError(`Claude Code is not signed in. Run claude in a terminal and sign in. (${said})`, "auth"));
        if (LIMIT.test(said)) return reject(new ClaudeCodeError(`Your Claude plan's limit was reached: ${said}`, "rate_limit"));
        if (NETWORK.test(said)) return reject(new ClaudeCodeError(`Claude could not be reached: ${said}`, "network"));
        return reject(new ClaudeCodeError(`Claude Code said: ${said}`, "server"));
      });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(String(task));
  });
}

// ── accounts ────────────────────────────────────────────────
// With claude-accounts.cjs in use, each run goes out under the active account,
// and one that has reached its plan's limit hands the run to the next.
let accounts = null;
const switched = new Set();
function useAccounts(a) { accounts = a; }
function onSwitched(fn) { switched.add(fn); return () => switched.delete(fn); }

async function withAccounts(runOnce) {
  if (!accounts) return runOnce({});
  const tried = new Set();
  let id = accounts.order()[0];
  for (;;) {
    tried.add(id);
    try {
      return await runOnce(accounts.envFor(id));
    } catch (e) {
      // Half an answer is not retried under another account: it would be said twice.
      if (e?.kind !== "rate_limit" || e.streamed) throw e;
      const next = accounts.exhaust(id, e.message);
      if (!next || tried.has(next)) throw e;
      for (const fn of switched) { try { fn({ from: id, to: next }); } catch { /* a closed window */ } }
      id = next;
    }
  }
}

/** Streams one answer under the active account (tests pass `binary` and run once, as before). */
function stream(args) {
  if (args.binary || args.env) return streamOnce(args);
  return withAccounts((env) => streamOnce({ ...args, env }));
}
function agent(args) {
  if (args.binary || args.env) return agentOnce(args);
  return withAccounts((env) => agentOnce({ ...args, env }));
}

module.exports = { MODELS, find, stream, agent, test, promptFrom, candidates, NETWORK, LIMIT, AGENT_TOOLS, useAccounts, onSwitched, withAccounts };
