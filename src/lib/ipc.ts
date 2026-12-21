/**
 * The only place the frontend talks to the main process.
 *
 * Every type mirrors what electron/main.cjs returns. If the two drift, the
 * build breaks here rather than at runtime.
 *
 * This used to fall back to Tauri's IPC when the Electron bridge was absent,
 * which meant an Electron app shipping @tauri-apps/api in its bundle for a
 * path it can never take. The Rust shell in src-tauri/ is not what gets
 * built or released. A missing bridge is now a fault that says so.
 */

/** Electron exposes `window.forge` from its preload. */
type Bridge = {
  invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
  on: (event: string, cb: (payload: unknown) => void) => () => void;
  pathForFile?: (file: File) => string;
};
const bridge: Bridge | undefined =
  typeof window !== "undefined" ? (window as unknown as { forge?: Bridge }).forge : undefined;

/** The same sentence for both, because they fail for the same one reason. */
const noBridge = (what: string) =>
  new Error(
    `Forge AI cannot reach its own main process (${what}). The window was loaded without its preload script, `
    + "which should not be possible in the installed app — re-download it.",
  );

function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (bridge) return bridge.invoke(cmd, args) as Promise<T>;
  return Promise.reject(noBridge(cmd));
}
let warnedNoBridge = false;
/**
 * Subscribing without a bridge is a no-op, not a rejection.
 *
 * A caller awaits an invoke and can handle its failure; nobody awaits a
 * subscription, so rejecting one produces an unhandled rejection for every
 * event the app listens to — three of them before the window had finished
 * drawing. It warns once and returns an unsubscribe that does nothing.
 */
function listen<T>(event: string, cb: (e: { payload: T }) => void): Promise<() => void> {
  if (bridge) return Promise.resolve(bridge.on(event, (p) => cb({ payload: p as T })));
  if (!warnedNoBridge) {
    warnedNoBridge = true;
    console.warn(noBridge("events").message);
  }
  return Promise.resolve(() => undefined);
}

export type Backend = "metal" | "cuda" | "vulkan" | "cpu";
export type Trust = "selfhost" | "approved" | "pending";
export type Quant = "q4km" | "q5km" | "q6k" | "q80" | "f16";

export type Tier = "tiny" | "small" | "medium" | "large";

export interface TierSettings {
  id: Tier;
  label: string;
  says: string;
  max_model_bytes: number;
  context: number;
  parallel: number;
  flash_attention: boolean;
  kv_type: string;
  /**
   * Resolved from the hardware, not from the tier. A tier decides size,
   * context and cache precision; whether the graphics hardware is used is
   * never its business — in 0.7.1 it was, and every 8 GB Apple Silicon Mac
   * ran on the processor alone.
   */
  gpu_layers: number;
}

export interface MachineCapability {
  schema: number;
  id: number;
  name: string;
  os: string;
  backend: Backend;
  trust: Trust;
  ram_bytes: number;
  /** Free right now, not total: what a model can actually be loaded into. */
  free_bytes: number;
  vram_bytes: number;
  /** False when the card is known but its memory is not. Zero would be a lie. */
  vram_known: boolean;
  gpu_name: string;
  gpu_kind: string;
  accelerated: boolean;
  cores: number;
  performance_cores: number;
  tier: Tier;
  tier_label: string;
  tier_says: string;
  tier_detected: Tier;
  tier_is_override: boolean;
  tier_settings: TierSettings;
  unified_memory: boolean;
  usable_model_bytes: number;
  runtimes: string[];
  links: { peer_id: number; mbit_s: number; rtt_ms: number }[];
  load: number;
  online: boolean;
}

export type Capability = "chat" | "code" | "reasoning" | "math" | "fast" | "long" | "multilingual" | "vision";

/** A catalogue row names a repository; the file itself is resolved on demand. */
export interface CatalogueEntry {
  id: string;
  name: string;
  family: string;
  developer: string;
  params_b: number;
  layers: number;
  max_context: number;
  license: string;
  caps: Capability[];
  repo: string;
  quants: string[];
  vision: boolean;
  /** Estimated weight size per quantization. Replaced by the real figure once resolved. */
  est_bytes: Record<string, number>;
  /** Zero means Forge has not measured it. Show "unmeasured", never a guess. */
  reference_tok_s: number;
  note?: string;
  /** What the licence actually permits. `commercial_ok: null` means nobody has checked. */
  licence?: {
    id: string;
    known: boolean;
    label: string;
    kind: "free" | "conditions" | "research" | "unknown";
    commercial_ok: boolean | null;
    says: string;
  };
}

export interface Catalogue { schema: number; generated_at: string; models: CatalogueEntry[] }

/** What the Hugging Face repository actually holds, read at download time. */
export interface Resolved {
  repo: string;
  quant: string;
  matched_requested_quant: boolean;
  file_name: string;
  url: string;
  bytes: number;
  sha256: string;
  available_quants: string[];
}

export interface HubHit {
  repo: string;
  author: string;
  downloads: number;
  likes: number;
  updated: string;
  license: string;
  tags: string[];
}

export interface RepoFile {
  path: string;
  file_name: string;
  bytes: number;
  sha256: string;
  quant: string;
  split: boolean;
  url: string;
}

export type HubSort = "downloads" | "likes" | "lastModified" | "trendingScore";

export interface Health {
  runtime_available: boolean;
  runtime_id: string;
  models_dir: string;
  app_version: string;
}

export interface ClaudeAccount {
  id: string;
  label: string;
  email: string | null;
  org: string | null;
  plan: string | null;
  /** Null until Claude Code has been asked. */
  signedIn: boolean | null;
  /** Claude Code's own sign-in on this computer, as the terminal and VS Code use it. */
  thisComputer: boolean;
  /** Out of its plan's limit until then (ms), or null. */
  exhaustedUntil: number | null;
}
export interface ClaudeAccounts { active: string; autoSwitch: boolean; accounts: ClaudeAccount[] }
export interface EditFile {
  path: string;
  text: string;
  mtime: number;
  readOnly: boolean;
  missing?: boolean;
  binary?: boolean;
  truncated?: boolean;
  size?: number;
}
export type RoleId = "full" | "developer" | "ask";
export interface RoleStatus { role: RoleId; label: string; name: string; locked: boolean; projects: string[]; views: string[] | null; set_at: number }
export interface SetupApplied extends RoleStatus { by: string; packs: number; agents: number; connected: string[]; projectsFound: string[]; projectsMissing: string[] }
export interface InstallState { mac: boolean; packaged: boolean; inApplications: boolean; translocated: boolean }

export interface Settings {
  theme: "light" | "dark" | "system";
  /** Null means the tier decides, which is the default. */
  context_size: number | null;
  gpu_layers: number | null;
  threads: number | null;
  selected_model: string | null;
  experimental_cluster: boolean;
  run_mode?: "gpu" | "cpu" | "split";
  split_layers?: number;
  load_into_memory?: boolean;
  memory_budget_bytes?: number | null;
  update_check?: boolean;
  update_download?: boolean;
  update_install?: boolean;
  update_channel?: "stable" | "beta";
  last_update_check?: number;
  skipped_version?: string | null;
  skip_move_prompt?: boolean;
  share_enabled?: boolean;
  share_port?: number;
  share_mesh?: boolean;
  share_token?: string | null;
  /** Show the model's own reasoning, and how long the answer took. */
  show_thinking?: boolean;
  knowledge_active?: string[];
  search_provider?: string;
  searxng_instance?: string;
  mail_host?: string;
  mail_port?: number;
  mail_secure?: boolean;
  mail_user?: string;
  mail_from?: string;
  mail_provider?: string;
  imap_host?: string;
  imap_port?: number;
}

export interface EngineStatus {
  running: boolean;
  port: number;
  model_file: string | null;
  base_url: string;
  /**
   * The engine's key for this launch. It binds to 127.0.0.1, which does not
   * keep out other programs on this machine — a web page can reach localhost
   * and the engine answers any origin. Every request carries this.
   */
  api_key?: string;
}

export interface InstalledModel {
  file_name: string;
  bytes: number;
  /** A projector file sits beside this model, so it can read images. */
  vision?: boolean;
}

export interface LinkReadiness {
  mesh_interface_detected: boolean;
  mesh_address: string | null;
  distributed_inference_enabled: boolean;
  explanation: string;
}

/** One other computer that can run part of a model for this one. */
export interface ClusterPeer {
  host: string;
  port: number;
  label: string;
  /** null until it has been checked. */
  ok: boolean | null;
  ms?: number;
  why?: string;
}

export interface ClusterStatus {
  /** Whether this copy of the app ships the worker at all. */
  available: boolean;
  enabled: boolean;
  peers: ClusterPeer[];
  /** The machines the running engine is actually using. */
  using: string[];
  engine_running: boolean;
  worker: { running: boolean; host: string; port: number; log: string[] };
  addresses: { name: string; address: string; private: boolean }[];
}

/** A download that stopped partway and was never picked up again. */
export interface PartialDownload {
  part: string;
  file_name: string;
  bytes: number;
  at: number;
  superseded: boolean;
}

export interface ShellStatus {
  open: boolean;
  cwd: string;
  platform: string;
}
export interface ShellResult {
  ok: boolean;
  code?: number;
  output?: string;
  why?: string;
  refused?: boolean;
  timedOut?: boolean;
}

export interface WorkshopFormat { id: string; label: string; note: string }
export interface WorkshopStatus {
  formats: WorkshopFormat[];
  can_shrink: boolean;
  can_combine: boolean;
  /** Why combining is unavailable, when it is. Null when it works. */
  why_no_combine?: string | null;
  job: { kind: "shrink" | "combine"; out: string; started: number; log: string[] } | null;
}

export interface Attachment {
  name: string;
  path: string;
  bytes: number;
  ext: string;
  kind: "pdf" | "docx" | "pptx" | "xlsx" | "text" | "table" | "image" | "other";
  pages: number | null;
  text: string;
  preview?: string | null;
  readable: boolean;
  note: string;
}

export interface ContextReport {
  context: string;
  report: { name: string; trimmed: boolean; chars: number }[];
}

export interface UpdateInfo {
  available: boolean;
  current: string;
  version?: string;
  notes?: string;
  published_at?: string;
  html_url?: string;
  checked_at: number;
  asset: { name: string; url: string; bytes: number } | null;
  checksums_url: string | null;
  installable?: boolean;
  reason?: string;
}

export interface UpdateProgress { received: number; total: number }

export interface Reminder {
  id: string;
  text: string;
  at: number;
  repeat: { kind: "daily" | "weekly" | "weekdays" | "monthly"; day?: number } | null;
  state: "pending" | "done";
  created: number;
  late?: boolean;
  last_fired?: number;
  history?: { fired: number; late: boolean }[];
}

export interface Memory {
  id: string;
  text: string;
  scope: "personal" | "project";
  project: string;
  pinned: boolean;
  expires: number | null;
  source: string;
  created: number;
}

export interface SecretStatus {
  available: boolean;
  providers: Record<string, { saved: number; hint: string; verified: boolean | null; verified_at: number | null }>;
}

export interface ResearchResult {
  provider: string;
  answer: string;
  sources: { url: string; title: string; date: string }[];
  fetched_at: number;
}

export interface DownloadProgress {
  model_id: string;
  received: number;
  total: number;
  bytes_per_sec: number;
  done: boolean;
}

export interface Skill {
  id: string;
  name: string;
  description: string;
  instructions: string;
  enabled: boolean;
  created: number;
  updated: number;
}
export interface SkillInput {
  name: string;
  description?: string;
  instructions: string;
  enabled?: boolean;
}
export interface Connector {
  id: string;
  name: string;
  description: string;
  base_url: string;
  auth_header: string;
  has_token: boolean;
  created: number;
}
export interface ConnectorInput {
  name: string;
  description?: string;
  base_url: string;
  auth_header?: string;
  /** Written to the OS keychain; never returned to the app. */
  token?: string;
}

export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
  source: string;
  provider: string;
}

/** One search. `ok: false` means it did not run — never an empty success. */
export interface WebResult {
  ok: boolean;
  provider: string;
  label?: string;
  query: string;
  results: SearchHit[];
  found: number;
  context?: string;
  note?: string;
  fetched_at?: number;
  took_ms?: number;
  error?: string;
  kind?: string;
}

export interface SearchProvider {
  id: string;
  label: string;
  keyless: boolean;
  needs: "key" | "instance" | null;
  ready: boolean;
}
export type ProviderId =
  | "anthropic"
  | "openai"
  | "google"
  | "mistral"
  | "groq"
  | "openrouter"
  | "xai"
  | "deepseek"
  | "ollama"
  | "lmstudio"
  | "claudecode";
export interface GitFile {
  path: string;
  from: string;
  staged: boolean;
  unstaged: boolean;
  kind: string;
}
export interface GitStatus {
  repo: string;
  name: string;
  branch: string;
  upstream: string;
  ahead: number;
  behind: number;
  head: string;
  files: GitFile[];
}
export interface GitCommit {
  hash: string;
  short: string;
  author: string;
  email: string;
  date: string;
  refs: string[];
  subject: string;
}
export interface GitCommitDetail {
  hash: string;
  author: string;
  date: string;
  message: string;
  files: { path: string; added: number | null; deleted: number | null }[];
  patch: string;
}
export interface GitHubInfo {
  available: boolean;
  why?: string;
  repo?: string;
  url?: string;
  defaultBranch?: string;
  visibility?: string;
  pulls?: { number: number; title: string; author: { login: string }; headRefName: string; isDraft: boolean; updatedAt: string; url: string; reviewDecision: string }[];
  runs?: { databaseId: number; displayTitle: string; workflowName: string; headBranch: string; status: string; conclusion: string; createdAt: string; url: string }[];
}
export interface ProviderModel {
  id: string;
  label: string;
}
export interface ProviderStatus {
  provider: ProviderId;
  /** The provider's name as the shell gives it. */
  label?: string;
  /** Runs on this computer and takes no key (Ollama, LM Studio). */
  keyless?: boolean;
  /** A key is saved in the OS keychain (always true for a keyless provider). Says nothing about whether it works. */
  saved: boolean;
  /** The last authenticated test passed at this time (ms). Null if never, or since a failure. */
  verified_at: number | null;
  /** Models the last successful test returned, plus any typed in by hand. */
  models: ProviderModel[];
  manual: string[];
  last_error: string | null;
  last_error_at: number | null;
}
export interface ProviderUsage {
  input: number | null;
  output: number | null;
}
export interface ProviderStreamResult {
  tokens: number;
  stopReason: string | null;
  usage: ProviderUsage;
  cancelled: boolean;
}

/** The endpoint other applications and computers use to reach this machine's models. */
export interface ShareStatus {
  enabled: boolean;
  running: boolean;
  urls: string[];
  port: number;
  token: string | null;
  mesh_enabled: boolean;
  mesh_address: string | null;
  error: string | null;
}

export interface PackDoc { id: string; name: string; chars: number; chunks: number }
export interface KnowledgePack {
  id: string;
  name: string;
  description: string;
  updated: number;
  documents: PackDoc[];
  passages: number;
}

export interface AgentTool { id: string; label: string; changes: boolean; note?: string }
export interface Agent {
  id: string;
  name: string;
  icon: string;
  /** A picture for this agent, as a small data URL, or "" for none. */
  portrait: string;
  description: string;
  role: string;
  instructions: string;
  model: string | null;
  tools: string[];
  preapproved: string[];
  /** Knowledge packs this agent may read. Empty means the globally active ones. */
  packs: string[];
  updated: number;
}
export interface AgentActResult {
  ok: boolean;
  result?: string;
  error?: string;
  refused?: boolean;
  needs_approval?: boolean;
}

export interface SiteReport {
  ok: boolean;
  pages: number;
  files: number;
  broken: { from: string; href: string; target: string }[];
  orphans: string[];
  hasIndex: boolean;
}

export interface MailProvider {
  label: string;
  imap: { host: string; port: number };
  smtp: { host: string; port: number; secure: boolean };
  note: string;
  works: boolean;
}
export interface MailHeader {
  uid: number;
  seq: number;
  unread: boolean;
  from: string;
  to: string;
  subject: string;
  date: string;
}

export interface StatusRow {
  group: string;
  name: string;
  detail: string;
  state: "connected" | "off" | "failed" | "not_set_up";
  ms: number | null;
  note: string;
}
export interface SystemStatus {
  at: number;
  rows: StatusRow[];
  counts: Record<string, number>;
  headline: string;
  worst: string;
}
export interface Finding {
  id: string;
  severity: "high" | "medium" | "low";
  area: string;
  title: string;
  found: string;
  fix: string;
}
export interface SecurityReport {
  at: number;
  findings: Finding[];
  counts: Record<string, number>;
  worst: string;
  headline: string;
  scope: string;
}

export interface AgentActivityRow {
  id: string; name: string; icon: string;
  tools: string[]; packs: string[];
  runs: number; calls: number; failures: number; waiting: number;
  last_at: number | null; last_kind: string | null;
  used: Record<string, number>;
}
export interface AgentLink { a: string; b: string; tools: string[]; packs: string[]; why: string }
export interface AgentEvent {
  at: number; agent_id: string; agent_name: string; kind: string;
  tool: string | null; input: string; ok: boolean | null; detail: string;
}
export interface AgentActivity {
  agents: AgentActivityRow[];
  links: AgentLink[];
  events: number;
  recent: AgentEvent[];
}

export interface ContactFact {
  id: string; field: string; value: string;
  state: "suggested" | "confirmed" | "rejected" | "superseded";
  times: number; source: string; last_source?: string; at: number;
}
export interface ContactRow {
  id: string; email: string; seen: number; last_seen: number | null;
  known: { email: string; notes: string[]; name?: string; organisation?: string; role?: string; phone?: string; location?: string } | null;
  pending: ContactFact[];
  facts: ContactFact[];
}

export const api = {
  health: () => invoke<Health>("health"),
  /** Works out who hosts an email address, from its domain and that domain's MX records. */
  mailDetect: (address: string) =>
    invoke<{ ok: boolean; provider?: string; domain?: string; how?: string; why?: string }>("mail_detect", { address }),
  /** Records an app-side failure in the engine log, so one paste shows both sides. */
  noteFailure: (text: string) => invoke<boolean>("note_failure", { text }),
  /** What connecting Forge AI to Claude or ChatGPT would change. Writes nothing. */
  connectPlan: (which: string) => invoke<{
    ok: boolean; file?: string; existed?: boolean; others?: string[];
    already?: boolean; same?: boolean; command?: string; why?: string;
  }>("connect_plan", { app: which }),
  connectApply: (which: string) =>
    invoke<{ ok: boolean; file?: string; changed?: boolean; note?: string; why?: string }>("connect_apply", { app: which }),
  connectRemove: (which: string) =>
    invoke<{ ok: boolean; changed?: boolean; note?: string; why?: string }>("connect_remove", { app: which }),
  serverModeStatus: () => invoke<{ server_mode: boolean; tray: boolean; login_item: boolean }>("server_mode_status"),
  serverModeSet: (p: { server_mode?: boolean; login_item?: boolean }) =>
    invoke<{ server_mode: boolean; tray: boolean; login_item: boolean }>("server_mode_set", p),
  // ── Code: git and GitHub on repositories opened through the folder dialog ──
  codeRepos: () => invoke<string[]>("code_repos"),
  codeOpenIn: (repo: string, app: "vscode" | "cursor" | "claude" | "finder") => invoke<boolean>("code_open_in", { repo, app }),
  codeProjects: () => invoke<{ path: string; name: string; parent: string; mtime: number; added: boolean }[]>("code_projects"),
  codeAdd: (repo: string) => invoke<{ repo: string; repos: string[] }>("code_add", { repo }),
  codeOpen: () => invoke<{ cancelled?: boolean; repo?: string; repos?: string[] }>("code_open"),
  codeForget: (repo: string) => invoke<string[]>("code_forget", { repo }),
  codeStatus: (repo: string) => invoke<GitStatus>("code_status", { repo }),
  codeDiff: (repo: string, file: string, staged = false) => invoke<string>("code_diff", { repo, file, staged }),
  codeLog: (repo: string, ref = "", count = 80) => invoke<GitCommit[]>("code_log", { repo, ref, count }),
  codeShow: (repo: string, hash: string) => invoke<GitCommitDetail>("code_show", { repo, hash }),
  codeBranches: (repo: string) => invoke<{ name: string; current: boolean; upstream: string }[]>("code_branches", { repo }),
  codeFiles: (repo: string) => invoke<string[]>("code_files", { repo }),
  codeRead: (repo: string, file: string) => invoke<string | null>("code_read", { repo, file }),
  codeWrite: (repo: string, file: string, text: string) => invoke<{ path: string }>("code_write", { repo, file, text }),
  codeOpenFile: (repo: string, file: string) => invoke<EditFile>("code_open_file", { repo, file }),
  codeSaveFile: (repo: string, file: string, text: string, mtime: number) =>
    invoke<{ path: string; mtime: number }>("code_save_file", { repo, file, text, mtime }),
  newWindow: () => invoke<boolean>("new_window"),
  roleStatus: () => invoke<RoleStatus>("role_status"),
  roleChange: (a: { role: RoleId; pin?: string; newPin?: string; name?: string }) => invoke<RoleStatus>("role_change", a),
  setupMake: (a: { name: string; role: RoleId; pin: string; projects: string[]; packs: string[]; agents: string[]; connect: string[] }) =>
    invoke<{ cancelled?: boolean; saved?: string; bytes?: number }>("setup_make", a),
  setupApply: (pin?: string) => invoke<SetupApplied & { cancelled?: boolean }>("setup_apply", { pin }),
  onNavPeople: (cb: () => void) => listen<null>("nav://people", () => cb()),
  onRoleChanged: (cb: (r: RoleStatus) => void) => listen<RoleStatus>("role://changed", (e) => cb(e.payload)),
  installState: () => invoke<InstallState>("install_state"),
  moveToApplications: () => invoke<boolean>("move_to_applications"),
  claudeAccounts: (refresh = false) => invoke<ClaudeAccounts>("claude_accounts", { refresh }),
  claudeAccountAdd: (label: string) => invoke<{ id: string; label: string }>("claude_account_add", { label }),
  claudeAccountRename: (id: string, label: string) => invoke<ClaudeAccounts>("claude_account_rename", { id, label }),
  claudeAccountUse: (id: string) => invoke<ClaudeAccounts>("claude_account_use", { id }),
  claudeAccountAuto: (on: boolean) => invoke<ClaudeAccounts>("claude_account_auto", { on }),
  claudeAccountRemove: (id: string) => invoke<ClaudeAccounts>("claude_account_remove", { id }),
  claudeAccountLogin: (id: string, email?: string) => invoke<ClaudeAccounts>("claude_account_login", { id, email }),
  claudeAccountCode: (id: string, code: string) => invoke<boolean>("claude_account_code", { id, code }),
  claudeAccountCancel: (id: string) => invoke<boolean>("claude_account_cancel", { id }),
  onClaudeAccounts: (cb: (a: ClaudeAccounts) => void) => listen<ClaudeAccounts>("claude://accounts", (e) => cb(e.payload)),
  onClaudeSwitched: (cb: (s: { from: string; to: string }) => void) => listen<{ from: string; to: string }>("claude://switched", (e) => cb(e.payload)),
  onClaudeLogin: (cb: (s: { id: string; line: string }) => void) => listen<{ id: string; line: string }>("claude://login", (e) => cb(e.payload)),
  onSettingsChanged: (cb: (s: Settings) => void) => listen<Settings>("settings://changed", (e) => cb(e.payload)),
  codeStage: (repo: string, paths: string[]) => invoke<GitStatus>("code_stage", { repo, paths }),
  codeUnstage: (repo: string, paths: string[]) => invoke<GitStatus>("code_unstage", { repo, paths }),
  codeDiscard: (repo: string, file: string) => invoke<GitStatus>("code_discard", { repo, file }),
  codeCommit: (repo: string, message: string) => invoke<GitStatus>("code_commit", { repo, message }),
  codePull: (repo: string) => invoke<GitStatus>("code_pull", { repo }),
  codePush: (repo: string) => invoke<GitStatus>("code_push", { repo }),
  codeFetch: (repo: string) => invoke<GitStatus>("code_fetch", { repo }),
  codeGithub: (repo: string) => invoke<GitHubInfo>("code_github", { repo }),
  codeReveal: (repo: string) => invoke<string>("code_reveal", { repo }),
  codeClaudeStatus: () => invoke<{ found: boolean; path?: string; version?: string; why?: string }>("code_claude_status"),
  codeClaudeRun: (repo: string, task: string, model: string, runId: string) =>
    invoke<{ result: string; turns: number | null }>("code_claude_run", { repo, task, model, runId }),
  codeClaudeStop: (runId: string) => invoke<boolean>("code_claude_stop", { runId }),
  onCodeClaude: (cb: (p: { runId: string; kind: "text" | "tool" | "done"; text: string }) => void) =>
    listen<{ runId: string; kind: "text" | "tool" | "done"; text: string }>("code://claude", (e) => cb(e.payload)),
  codeOpenUrl: (url: string) => invoke<void>("code_open_url", { url }),
  /** Other tools Forge AI may connect to over MCP. */
  mcpList: () => invoke<{ id: string; name: string; command: string; args: string[]; enabled: boolean }[]>("mcp_list"),
  mcpSave: (servers: unknown[]) => invoke<unknown[]>("mcp_save", { servers }),
  mcpInspect: (a: { command: string; args: string[] }) =>
    invoke<{ ok: boolean; name: string; description: string; error?: string }>("mcp_inspect", a),
  /** The date, this machine and (if a location is set) the weather. */
  environmentFacts: () => invoke<{ brief: string }>("environment-facts"),
  detectHardware: () => invoke<MachineCapability>("detect_hardware"),
  /** How fast this machine really is, measured on the model that is loaded. */
  speedGet: () => invoke<{ valid: boolean; tok_s?: number; counted?: boolean; describe: string; model_file?: string; for_model?: string | null }>("speed_get"),
  speedMeasure: () => invoke<{ ok?: boolean; why?: string; valid?: boolean; tok_s?: number; describe?: string }>("speed_measure"),
  /** The four tiers, and which one this machine was put in. */
  tiers: () => invoke<{ tiers: TierSettings[]; machine: MachineCapability }>("tiers"),
  setTier: (tier: Tier | null) => invoke<MachineCapability>("set_tier", { tier }),
  cpuLabel: () => invoke<string>("cpu_label"),
  getSettings: () => invoke<Settings>("get_settings"),
  setSettings: (settings: Settings) => invoke<void>("set_settings", { settings }),
  catalogue: () => invoke<Catalogue>("catalogue"),
  installedModels: () => invoke<InstalledModel[]>("installed_models"),
  downloadModel: (modelId: string, url: string, fileName: string, sha256: string) =>
    invoke<string>("download_model", { modelId, url, fileName, sha256 }),
  deleteModel: (fileName: string) => invoke<void>("delete_model", { fileName }),
  startEngine: (modelFile: string) => invoke<EngineStatus>("start_engine", { modelFile }),
  /** Start the model only if it is not already the one running. */
  ensureEngine: (modelFile: string) => invoke<EngineStatus>("ensure_engine", { modelFile }),
  resolveProjector: (repo: string, quant: string) =>
    invoke<{ found: boolean; file_name?: string; url?: string; bytes?: number; sha256?: string }>("resolve_projector", { repo, quant }),
  resolveArtifact: (repo: string, quant: string) =>
    invoke<Resolved>("resolve_artifact", { repo, quant }),
  searchHub: (opts: { query: string; sort?: HubSort; author?: string; limit?: number }) =>
    invoke<HubHit[]>("search_hub", opts),
  listRepoFiles: (repo: string) => invoke<{ repo: string; files: RepoFile[] }>("list_repo_files", { repo }),
  openExternal: (url: string) => invoke<void>("open_external", { url }),
  previewInBrowser: (html: string, name: string) =>
    invoke<string>("preview_in_browser", { html, name }),
  saveTextFile: (suggestedName: string, content: string) =>
    invoke<string | null>("save_text_file", { suggestedName, content }),
  stopEngine: () => invoke<void>("stop_engine"),
  engineLog: () => invoke<string>("engine_log"),
  openEngineLog: () => invoke<void>("open_engine_log"),
  environment: () =>
    invoke<{
      translocated: boolean;
      app_path: string;
      in_applications: boolean;
      models_dir: string;
      free_disk_bytes: number;
      total_memory_bytes: number;
    }>("environment"),
  onEngineLoading: (cb: (p: { seconds: number; tail: string }) => void) =>
    listen<{ seconds: number; tail: string }>("engine://loading", (e) => cb(e.payload)),
  engineStatus: () => invoke<EngineStatus>("engine_status"),
  linkReadiness: () => invoke<LinkReadiness>("link_readiness"),
  /** Other computers, and this one as a worker. Nothing is contacted unless `check`. */
  /**
   * The shell. Nothing here runs without the person pressing Run: the
   * assistant can propose a command, and that is all it can do.
   */
  /** Whether this text fits the window, and the passes to read it if not. */
  chunkPlan: (text: string, question: string, contextTokens: number) =>
    invoke<{ needed: boolean; tokens: number; budget: number; count: number; describe: string; prompts: string[] }>(
      "chunk_plan", { text, question, contextTokens },
    ),
  chunkReduce: (question: string, notes: string[]) => invoke<string>("chunk_reduce", { question, notes }),
  partialDownloads: () => invoke<PartialDownload[]>("partial_downloads"),
  discardPartial: (part: string) => invoke<{ ok: boolean; why?: string }>("discard_partial", { part }),
  shellStatus: () => invoke<ShellStatus>("shell_status"),
  shellOpen: (cwd?: string) => invoke<{ ok: boolean; why?: string } & ShellStatus>("shell_open", { cwd }),
  shellRun: (command: string) => invoke<ShellResult & ShellStatus>("shell_run", { command }),
  shellInterrupt: () => invoke<{ ok: boolean }>("shell_interrupt"),
  shellClose: () => invoke<{ ok: boolean } & ShellStatus>("shell_close"),
  /** Whether a command would be refused, without running it. */
  shellCheck: (command: string) => invoke<{ allowed: boolean; why: string | null }>("shell_check", { command }),
  shellPickFolder: () => invoke<{ ok: boolean; cwd?: string }>("shell_pick_folder"),
  onShellData: (cb: (e: { chunk: string }) => void) => listen<{ chunk: string }>("shell://data", (e) => cb(e.payload)),

  /** Making a model from one already installed: smaller, or with an adapter baked in. */
  workshopStatus: () => invoke<WorkshopStatus>("workshop_status"),
  workshopSuggest: (source: string, format: string) => invoke<string>("workshop_suggest", { source, format }),
  workshopShrink: (a: { source: string; format: string; name?: string }) =>
    invoke<{ ok: boolean; why?: string } & Partial<WorkshopStatus>>("workshop_shrink", a),
  workshopCombine: (a: { source: string; adapter: string; name: string }) =>
    invoke<{ ok: boolean; why?: string } & Partial<WorkshopStatus>>("workshop_combine", a),
  workshopStop: () => invoke<{ ok: boolean } & Partial<WorkshopStatus>>("workshop_stop"),
  clusterStatus: (check = false) => invoke<ClusterStatus>("cluster_status", { check }),
  clusterCheck: () => invoke<ClusterStatus>("cluster_check"),
  clusterSet: (a: { peers?: string[]; enabled?: boolean }) =>
    invoke<{ ok: boolean; why?: string } & Partial<ClusterStatus>>("cluster_set", a),
  workerSet: (a: { enabled: boolean; host?: string; port?: number; allowPublic?: boolean }) =>
    invoke<{ ok: boolean; why?: string } & Partial<ClusterStatus>>("worker_set", a),
  shareStatus: () => invoke<ShareStatus>("share_status"),
  contactsList: (pendingOnly = false) => invoke<ContactRow[]>("contacts_list", { pending_only: pendingOnly }),
  contactsDecide: (a: { email: string; fact_id: string; state: "confirmed" | "rejected" }) => invoke<ContactFact | null>("contacts_decide", a),
  contactsState: (a: { email: string; field: string; value: string }) => invoke<ContactFact | null>("contacts_state", a),
  contactsForget: (email: string) => invoke<{ forgotten: boolean }>("contacts_forget", { email }),
  contactsScan: (count = 40) => invoke<{ ok: boolean; read?: number; people?: number; error?: string }>("contacts_scan", { count }),
  contactsLearnFrom: (uid: number) => invoke<{ ok: boolean; suggested?: number; email?: string; error?: string }>("contacts_learn_from", { uid }),
  agentActivity: () => invoke<AgentActivity>("agent_activity"),
  agentActivityClear: () => invoke<{ cleared: boolean }>("agent_activity_clear"),
  agentEvent: (a: { id: string; name: string; kind: string; detail?: string }) => invoke<unknown>("agent_event", a),
  systemStatus: () => invoke<SystemStatus>("system_status"),
  securityAudit: () => invoke<SecurityReport>("security_audit"),
  mailProviders: () => invoke<Record<string, MailProvider>>("mail_providers"),
  mailCheck: () => invoke<{ ok: boolean; mailboxes?: string[]; error?: string }>("mail_check"),
  mailInbox: (a?: { mailbox?: string; count?: number }) =>
    invoke<{ ok: boolean; total?: number; messages?: MailHeader[]; error?: string }>("mail_inbox", a ?? {}),
  mailRead: (a: { uid: number; mailbox?: string }) =>
    invoke<{ ok: boolean; subject?: string; from?: string; date?: string; text?: string; error?: string }>("mail_read", a),
  mailStatus: () => invoke<{ configured: boolean; host: string; port: number; secure: boolean; user: string; from: string; has_password: boolean; provider: string; imap_host: string; imap_port: number; can_read: boolean }>("mail_status"),
  mailSave: (a: { host: string; port: number; secure: boolean; user: string; from: string; password?: string; provider?: string; imap_host?: string; imap_port?: number }) =>
    invoke<{ ok: boolean }>("mail_save", a),
  mailSend: (a: { to: string; cc?: string; subject: string; text: string; approved: true }) =>
    invoke<{ ok: boolean; recipients?: number; error?: string; stage?: string }>("mail_send", a),
  saveDocument: (a: { kind: "pdf" | "docx" | "md" | "txt" | "csv" | "html"; title: string; text: string }) =>
    invoke<{ ok: boolean; path?: string; bytes?: number; error?: string; cancelled?: boolean }>("save_document", a),
  siteParse: (text: string) =>
    invoke<{ files: Record<string, string>; report: SiteReport; summary: string }>("site_parse", { text }),
  sitePreview: (files: Record<string, string>) =>
    invoke<{ url: string; served: string[]; report: SiteReport; summary: string }>("site_preview", { files }),
  siteExport: (a: { files: Record<string, string>; name?: string }) =>
    invoke<{ ok: boolean; path?: string; bytes?: number; files?: number; error?: string; cancelled?: boolean }>("site_export", a),
  readUrl: (url: string) => invoke<{ ok: boolean; url?: string; text?: string; error?: string }>("read_url", { url }),
  agentTools: () => invoke<AgentTool[]>("agent_tools"),
  agentList: () => invoke<Agent[]>("agent_list"),
  agentCreateForge: (modelFile?: string) => invoke<Agent>("agent_create_forge", { model_file: modelFile ?? "" }),
  agentSave: (agent: Agent) => invoke<Agent>("agent_save", { agent }),
  agentDuplicate: (id: string) => invoke<Agent>("agent_duplicate", { id }),
  agentIcons: () => invoke<string[]>("agent_icons"),
  agentDelete: (id: string) => invoke<{ deleted: boolean }>("agent_delete", { id }),
  agentPrompt: (id: string) => invoke<{ system: string }>("agent_prompt", { id }),
  agentAdvice: (a: { usable_bytes: number; model_bytes?: number }) => invoke<{ ok: boolean; warn?: boolean; text: string }>("agent_advice", a),
  agentExport: (id: string) => invoke<{ cancelled?: boolean; saved?: string }>("agent_export", { id }),
  agentImport: () => invoke<Agent | { cancelled: true }>("agent_import"),
  agentAct: (a: { id: string; tool: string; input: string; approved?: boolean }) => invoke<AgentActResult>("agent_act", a),
  knowledgeList: () => invoke<KnowledgePack[]>("knowledge_list"),
  knowledgeCreate: (a: { name: string; description?: string }) => invoke<KnowledgePack>("knowledge_create", a),
  knowledgeDelete: (id: string) => invoke<{ deleted: boolean }>("knowledge_delete", { id }),
  knowledgeAddText: (a: { id: string; name: string; text: string }) => invoke<KnowledgePack>("knowledge_add_text", a),
  knowledgeAddFiles: (id: string) => invoke<{ cancelled?: boolean; pack?: KnowledgePack; failed?: string[] }>("knowledge_add_files", { id }),
  knowledgeRemoveDoc: (a: { id: string; doc_id: string }) => invoke<KnowledgePack>("knowledge_remove_doc", a),
  knowledgeExport: (id: string) => invoke<{ cancelled?: boolean; saved?: string }>("knowledge_export", { id }),
  knowledgeImport: () => invoke<{ cancelled?: boolean; pack?: KnowledgePack }>("knowledge_import"),
  knowledgeContext: (query: string) => invoke<{ text: string; packs: string[] }>("knowledge_context", { query }),
  shareSet: (a: { enabled: boolean; port?: number; mesh?: boolean }) => invoke<ShareStatus>("share_set", a),
  shareNewToken: () => invoke<ShareStatus>("share_new_token"),
  parseWhen: (text: string) =>
    invoke<{ at: number; repeat: Reminder["repeat"]; text: string } | { error: string }>("parse_when", { text }),
  remindersList: () => invoke<Reminder[]>("reminders_list"),
  reminderCreate: (text: string, when: string) => invoke<Reminder>("reminder_create", { text, when }),
  reminderUpdate: (patch: Partial<Reminder> & { id: string }) => invoke<Reminder>("reminder_update", patch),
  reminderDelete: (id: string) => invoke<void>("reminder_delete", { id }),
  reminderSnooze: (id: string, minutes: number) => invoke<Reminder>("reminder_snooze", { id, minutes }),
  onReminderFired: (cb: (p: { reminder: Reminder; late: boolean }) => void) =>
    listen<{ reminder: Reminder; late: boolean }>("reminder://fired", (e) => cb(e.payload)),

  skillsList: () => invoke<Skill[]>("skills_list"),
  skillAdd: (s: SkillInput) => invoke<Skill>("skills_add", { ...s }),
  skillUpdate: (s: Partial<SkillInput> & { id: string }) => invoke<Skill>("skills_update", { ...s }),
  skillDelete: (id: string) => invoke<void>("skills_delete", { id }),
  skillsForPrompt: () => invoke<{ name: string; instructions: string }[]>("skills_for_prompt"),
  skillsExport: () => invoke<string | null>("skills_export"),
  skillsImport: () => invoke<{ added: number } | null>("skills_import"),
  connectorsList: () => invoke<Connector[]>("connectors_list"),
  connectorAdd: (c: ConnectorInput) => invoke<Connector>("connectors_add", { ...c }),
  connectorUpdate: (c: Partial<ConnectorInput> & { id: string }) => invoke<Connector>("connectors_update", { ...c }),
  connectorDelete: (id: string) => invoke<void>("connectors_delete", { id }),
  connectorCall: (id: string, path: string, method: "GET" | "POST", body?: string) =>
    invoke<{ status: number; body: string; truncated: boolean }>("connectors_call", { id, path, method, body }),
  memoryList: () => invoke<Memory[]>("memory_list"),
  memoryAdd: (m: { text: string; scope?: string; project?: string; pinned?: boolean; expires?: number | null; source?: string }) =>
    invoke<Memory>("memory_add", m),
  memoryUpdate: (m: Partial<Memory> & { id: string }) => invoke<Memory>("memory_update", m),
  memoryDelete: (id: string) => invoke<void>("memory_delete", { id }),
  memoryForPrompt: (project?: string) => invoke<string[]>("memory_for_prompt", { project }),
  memoryExport: () => invoke<string | null>("memory_export"),
  memoryImport: (replace: boolean) => invoke<{ added: number; total: number } | null>("memory_import", { replace }),

  secretStatus: () => invoke<SecretStatus>("secret_status"),
  secretConnect: (provider: string, key: string) =>
    invoke<{ connected: boolean; detail: string }>("secret_connect", { provider, key }),
  secretClear: (provider: string) => invoke<void>("secret_clear", { provider }),

  research: (query: string, provider?: string) => invoke<ResearchResult>("research_run", { query, provider }),
  researchScrape: (url: string) => invoke<ResearchResult>("research_scrape", { url }),

  pickFiles: () => invoke<Attachment[]>("pick_files"),
  readFiles: (paths: string[]) => invoke<Attachment[]>("read_files", { paths }),
  buildContext: (files: { name: string; text: string }[], question: string, budget: number) =>
    invoke<ContextReport>("build_context", { files, question, budget }),
  checkUpdate: (channel: "stable" | "beta") => invoke<UpdateInfo>("check_update", { channel }),
  downloadUpdate: (info: UpdateInfo) => invoke<{ file: string; version: string }>("download_update", { info }),
  applyUpdate: (file: string) => invoke<{ restarting: boolean }>("apply_update", { file }),
  revealUpdate: (file: string) => invoke<{ revealed: boolean }>("reveal_update", { file }),
  publisherAvatar: (author: string) => invoke<{ avatar: string | null }>("publisher_avatar", { author }),
  onUpdateProgress: (cb: (p: UpdateProgress) => void) =>
    listen<UpdateProgress>("update://progress", (e) => cb(e.payload)),
  defaultBrowserStatus: () => invoke<{ is_default: boolean; platform: string }>("default_browser_status"),
  defaultBrowserRequest: () => invoke<{ is_default: boolean; platform: string }>("default_browser_request"),
  defaultBrowserSettings: () => invoke<{ opened: boolean }>("default_browser_settings"),
  /** Links that arrive from outside Forge AI, to open in the built-in browser. */
  onBrowserOpen: (cb: (p: { url: string }) => void) => listen<{ url: string }>("browser://open", (e) => cb(e.payload)),
  webSearch: (query: string, provider?: string) => invoke<WebResult>("web_search", { query, provider }),
  searchKeySave: (provider: string, key: string) =>
    invoke<{ ok: boolean; detail?: string; error?: string }>("search_key_save", { provider, key }),
  searchKeyClear: (provider: string) => invoke<{ ok: boolean }>("search_key_clear", { provider }),
  searchProviders: () => invoke<{ providers: SearchProvider[]; chosen: string; instance: string }>("search_providers"),
  webArticle: (title: string) => invoke<{ title: string; text: string; url: string }>("web_article", { title }),
  /** Saves a PNG the person chose a place for. Returns the path, or null if cancelled. */
  saveScreenshot: (dataUrl: string) => invoke<string | null>("save_screenshot", { dataUrl }),
  previewRegister: (html: string) => invoke<{ id: string; url: string }>("preview_register", { html }),
  previewForget: (id: string) => invoke<null>("preview_forget", { id }),
  providerStatus: () => invoke<ProviderStatus[]>("provider_status"),
  providerKeySave: (provider: ProviderId, key: string) => invoke<ProviderStatus[]>("provider_key_save", { provider, key }),
  providerTest: (provider: ProviderId) => invoke<ProviderStatus[]>("provider_test", { provider }),
  providerDisconnect: (provider: ProviderId) => invoke<ProviderStatus[]>("provider_disconnect", { provider }),
  providerRemove: (provider: ProviderId) => invoke<ProviderStatus[]>("provider_remove", { provider }),
  providerManualAdd: (provider: ProviderId, id: string) => invoke<ProviderStatus[]>("provider_manual_add", { provider, id }),
  providerManualRemove: (provider: ProviderId, id: string) => invoke<ProviderStatus[]>("provider_manual_remove", { provider, id }),
  /** Streams a cloud reply. Tokens arrive through onProviderToken; the promise resolves with usage at the end. */
  providerStream: (args: { requestId: string; provider: ProviderId; model: string; system?: string; maxTokens?: number; messages: { role: "user" | "assistant"; content: string }[] }) =>
    invoke<ProviderStreamResult>("provider_stream", { ...args }),
  providerCancel: (requestId: string) => invoke<{ cancelled: boolean }>("provider_cancel", { requestId }),
  onProviderToken: (cb: (p: { requestId: string; text: string }) => void) =>
    listen<{ requestId: string; text: string }>("provider://token", (e) => cb(e.payload)),
  onDownloadProgress: (cb: (p: DownloadProgress) => void) =>
    listen<DownloadProgress>("download://progress", (e) => cb(e.payload)),
};

/** True when running in a plain browser (`pnpm dev`) rather than inside Tauri. */
export const inTauri =
  typeof window !== "undefined" && ("__TAURI_INTERNALS__" in window || "forge" in window);

export const GB = 1024 ** 3;
export const fmtBytes = (b: number) => {
  if (b >= GB) return `${(b / GB).toFixed(1)} GB`;
  if (b >= 1024 ** 2) return `${Math.round(b / 1024 ** 2)} MB`;
  return `${Math.round(b / 1024)} KB`;
};
/** Drag-and-drop gives a File; the shell needs its path. Empty when unavailable. */
export const pathForFile = (file: File): string => bridge?.pathForFile?.(file) ?? "";

export const CAP_LABEL: Record<string, string> = {
  chat: "Chat",
  code: "Coding",
  reasoning: "Reasoning",
  math: "Maths",
  fast: "Fast",
  long: "Long context",
  multilingual: "Multilingual",
  vision: "Vision",
};
