// Forge AI desktop shell (Electron). Mirrors the Tauri command surface so the
// same React frontend runs unchanged. Inference is the bundled llama.cpp
// `llama-server`, bound to 127.0.0.1 on a free port.
const { app, BrowserWindow, ipcMain, screen, shell, session, dialog, protocol, net: electronNet, Tray, Menu, clipboard, nativeImage, globalShortcut } = require("electron");
const preview = require("./preview.cjs");

// Generated pages load from this scheme, with their own policy. Must be declared before the app is ready.
protocol.registerSchemesAsPrivileged([{ scheme: preview.SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: false, corsEnabled: false } }]);
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const net = require("node:net");
const https = require("node:https");
const http = require("node:http");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const { readAttachment, selectRelevant } = require("./extract.cjs");
const updater = require("./updater.cjs");
const transfer = require("./transfer.cjs");
const modelLink = require("./model-link.cjs");
const { downloadModel } = transfer;
const reminders = require("./reminders.cjs");
const memory = require("./memory.cjs");
const skills = require("./skills.cjs");
const { isTrustedSender } = require("./trust.cjs");
const providers = require("./providers.cjs");
const { openEngineLog } = require("./engine-log.cjs");
const openWeb = require("./open-web.cjs");
// Required here, with the other modules, because the transport below runs at
// load time. Declared further down it is in the temporal dead zone, and the
// app dies before it opens a window.
const search = require("./search.cjs");
const environment = require("./environment.cjs");
const mcpClient = require("./mcp-client.cjs");
const connectClaude = require("./connect-claude.cjs");
const claudeAccounts = require("./claude-accounts.cjs");
const roles = require("./roles.cjs");
const gitOps = require("./git.cjs");
const serverMode = require("./server-mode.cjs");
// Keyless lookups leave through Electron's network stack, so they follow the system proxy.
openWeb.useTransport((url, { timeoutMs, maxBytes, userAgent }) => new Promise((resolve, reject) => {
  const req = electronNet.request({ method: "GET", url, redirect: "error" });
  req.setHeader("User-Agent", userAgent);
  req.setHeader("Accept", "application/json");
  const timer = setTimeout(() => { req.abort(); reject(new openWeb.WebError("The source did not answer in time.", "timeout")); }, timeoutMs);
  req.on("response", (res) => {
    let body = "";
    let size = 0;
    res.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) { clearTimeout(timer); req.abort(); reject(new openWeb.WebError("The source sent too much data.", "limit")); return; }
      body += chunk.toString("utf8");
    });
    res.on("end", () => { clearTimeout(timer); resolve({ status: res.statusCode, body }); });
    res.on("error", () => { clearTimeout(timer); reject(new openWeb.WebError("The connection to the source was lost.", "network")); });
  });
  req.on("error", (e) => {
    clearTimeout(timer);
    reject(new openWeb.WebError(/redirect/i.test(e.message) ? "The source redirected the request, which Forge AI refuses." : `Could not reach the source: ${e.message}`, /redirect/i.test(e.message) ? "redirect" : "network"));
  });
  req.end();
}));
// Search goes out the same way, so a corporate proxy is honoured and keys
// never travel through a transport the app did not choose.
search.useTransport((url, { headers = {}, method = "GET", body } = {}) => new Promise((resolve, reject) => {
  const payload = body === undefined ? null : JSON.stringify(body);
  const req = electronNet.request({ method, url });
  req.setHeader("User-Agent", "ForgeAI/1.0 (local desktop assistant)");
  for (const [k, v] of Object.entries(headers)) if (v) req.setHeader(k, String(v));
  if (payload) req.setHeader("Content-Type", "application/json");
  const timer = setTimeout(() => { req.abort(); reject(new Error("the search timed out")); }, search.LIMITS.timeoutMs);
  req.on("response", (res) => {
    let text = "";
    let size = 0;
    res.on("data", (c) => {
      size += c.length;
      if (size > search.LIMITS.bodyBytes) { res.destroy?.(); return; }
      text += c.toString("utf8");
    });
    res.on("end", () => { clearTimeout(timer); resolve({ status: res.statusCode ?? 0, text }); });
    res.on("error", (e) => { clearTimeout(timer); reject(e); });
  });
  req.on("error", (e) => { clearTimeout(timer); reject(e); });
  if (payload) req.write(payload);
  req.end();
}));
const providerState = require("./provider-state.cjs");
const connectors = require("./connectors.cjs");
const secrets = require("./secrets.cjs");
const research = require("./research.cjs");
const { parseWhen } = require("./when.cjs");

const RUNTIME_ID = "llamacpp-b12180";
const IDLE_UNLOAD_MS = 20 * 60 * 1000;
const GiB = 1024 ** 3;
const root = () => path.join(app.getPath("userData"));
const modelsDir = () => { const d = path.join(root(), "models"); fs.mkdirSync(d, { recursive: true }); return d; };
const settingsFile = () => path.join(root(), "settings.json");
const engineDir = () => app.isPackaged ? path.join(process.resourcesPath, "engine") : path.join(__dirname, "..", "engine-dev");
const hardware_ = require("./hardware.cjs");
const engineArgs = require("./engine-args.cjs");
const chunking = require("./chunking.cjs");
const benchmark = require("./benchmark.cjs");
const licences = require("./licences.cjs");
const cluster = require("./cluster.cjs");
const workshop = require("./workshop.cjs");
const terminal = require("./terminal.cjs");
/** The one shell, if it has been opened. Opening is always the person's doing. */
let shellSession = null;
/** The one job the workshop is running, if any. One at a time, on purpose:
 *  two quantisations at once on a laptop is two slow jobs, not two fast ones. */
let shopJob = null;
/** Machines this engine run is actually using. Empty means this one alone. */
let clusterUsing = [];
/** This machine lending itself out, if it is. */
let workerProc = null;
const workerLog = [];
const serverBin = () => path.join(engineDir(), process.platform === "win32" ? "llama-server.exe" : "llama-server");
const exe = (name) => path.join(engineDir(), process.platform === "win32" ? `${name}.exe` : name);
const rpcWorkerBin = () => exe("ggml-rpc-server");

// ── settings ────────────────────────────────────────────────
/**
 * macOS runs a quarantined app from a read-only copy ("app translocation")
 * until it is moved to Applications. Nothing can write next to the bundle in
 * that state, so updating is impossible and the only honest answer is to say
 * so and tell the person what to do.
 */
const translocated = () => process.platform === "darwin" && process.execPath.includes("/AppTranslocation/");

const DEFAULTS = {
  theme: "system",
  /**
   * Other tools Forge AI may connect to over the Model Context Protocol.
   * Each is { id, name, command, args, enabled }. A server is a program on
   * this computer; nothing is contacted until it is switched on, and adding
   * one never runs it.
   */
  mcp_servers: [],
  /**
   * Nothing, so the machine decides. A number here is a person's own
   * choice and overrides what the tier would have picked.
   */
  context_size: null,
  gpu_layers: null,
  /** One of tiny/small/medium/large, set by hand. Null means detected. */
  tier_override: null,
  threads: null,
  selected_model: null,
  experimental_cluster: false,
  /**
   * Other computers that lend their compute to this one, as "host:port".
   * Adding one contacts nothing; they are reached when a model is started
   * and the ones that answer are the ones used.
   */
  cluster_peers: [],
  /** Use them. Off means every model runs on this machine alone. */
  cluster_enabled: false,
  /** This machine lending itself to another. Off until it is switched on. */
  worker_enabled: false,
  worker_host: "127.0.0.1",
  worker_port: 50052,
  // How the weights are run: "gpu" offloads everything it can, "cpu" keeps
  // them off the GPU entirely, "split" offloads a chosen number of layers.
  run_mode: "gpu",
  split_layers: 20,
  // Memory-mapped weights stay on disk and page in; loading them into RAM is
  // faster per token but needs the whole model resident.
  load_into_memory: false,
  /** Ceiling on how much of this machine's memory models may use, in bytes. */
  memory_budget_bytes: null,
  // Letting other applications, and other computers on a private mesh, use the
  // models on this machine. Off until it is switched on, and never without a token.
  share_enabled: false,
  /** Start as the model server only: an icon in the menu bar, no window, sharing on. */
  server_mode: false,
  /** Set when "Don't ask again" was ticked on the offer to move Forge AI into Applications. */
  skip_move_prompt: false,
  share_port: 11435,
  share_mesh: false,
  share_token: null,
  /** Show the model's own reasoning, and how long the answer took. */
  show_thinking: false,
  /** Ids of the knowledge packs whose material may be used in answers. */
  knowledge_active: [],
  // The person's own outgoing mail account. The password lives in the key
  // store, never here.
  mail_provider: "other",
  imap_host: "",
  imap_port: 993,
  mail_host: "",
  mail_port: 587,
  mail_secure: false,
  mail_user: "",
  mail_from: "",
  /** Which search engine answers a lookup, and the SearXNG address when that is chosen. */
  search_provider: "wikipedia",
  searxng_instance: "",
};
function loadSettings() { try { return { ...DEFAULTS, ...JSON.parse(fs.readFileSync(settingsFile(), "utf8")) }; } catch { return { ...DEFAULTS }; } }
function saveSettings(s) { const t = settingsFile() + ".tmp"; fs.writeFileSync(t, JSON.stringify(s, null, 2)); fs.renameSync(t, settingsFile()); }
let settings;

// ── hardware ────────────────────────────────────────────────
function usableBytes(ram, vram, unified) {
  const pool = unified || vram === 0 ? ram : vram;
  const headroom = unified || vram === 0 ? 0.75 : 0.92;
  return Math.max(0, Math.min(Math.floor(pool * headroom), pool - 3 * GiB));
}
function hardware() {
  // Detected, not assumed. This used to report vram_bytes: 0 on every
  // machine ever made and pick the backend from "is this an Apple chip",
  // so a PC with a 24 GB card ran everything on its processor and was
  // offered the same model as an eight-year-old laptop.
  const m = hardware_.describeMachine();
  const mac = process.platform === "darwin";
  const metal = mac && process.arch === "arm64";
  const backend =
    metal ? "metal"
      // The shipped engine is CPU-only off macOS, so a card that is there
      // and unusable is reported as what it is rather than as what the
      // machine could do with a different build.
      : "cpu";
  // The override has to go through the same resolution as the detected
  // tier, or choosing a tier by hand would reintroduce the missing
  // gpu_layers it was just taken out for.
  const chosen = settings?.tier_override && hardware_.tierById(settings.tier_override);
  const tier = hardware_.settingsFor(chosen || hardware_.tierById(m.tier), m.accelerated);
  return {
    schema: 1, id: 1, name: os.hostname(), os: process.platform === "win32" ? "windows" : process.platform,
    backend, trust: "selfhost",
    ram_bytes: m.ram_bytes,
    free_bytes: m.free_bytes,
    vram_bytes: m.gpu.vram_bytes ?? 0,
    vram_known: m.gpu.vram_bytes !== null,
    gpu_name: m.gpu.name,
    gpu_kind: m.gpu.kind,
    accelerated: m.accelerated,
    cores: m.cores,
    performance_cores: m.performance_cores,
    tier: tier.id,
    tier_label: tier.label,
    tier_says: tier.says,
    tier_detected: m.tier,
    tier_is_override: Boolean(chosen),
    tier_settings: tier,
    unified_memory: m.gpu.unified,
    usable_model_bytes: Math.min(
      usableBytes(m.ram_bytes, m.gpu.unified ? 0 : (m.gpu.vram_bytes ?? 0), m.gpu.unified),
      Number(settings?.memory_budget_bytes) > 0 ? Number(settings.memory_budget_bytes) : Infinity,
    ),
    memory_budget_bytes: Number(settings?.memory_budget_bytes) || null, runtimes: [RUNTIME_ID], links: [], load: 0, online: true,
  };
}
const cpuLabel = () => `${os.cpus()[0]?.model?.trim() ?? "CPU"} · ${os.cpus().length} threads`;

// ── models ──────────────────────────────────────────────────
const safeName = (n) => { if (!n || n !== path.basename(n) || !n.endsWith(".gguf")) throw new Error("invalid model file name"); return n; };
// A vision model is a language model plus a projector file named "mmproj-<model file>".
// Projectors are never listed as models of their own.
const projectorName = (modelFile) => "mmproj-" + modelFile;
const isProjector = (f) => f.startsWith("mmproj-");
/**
 * Reading a model's header costs tens of megabytes of disk, so the answer is
 * kept against the file's size and modification time. A model that has not
 * changed is described once per run, not once per listing.
 */
const metaCache = new Map();
function modelMeta(file) {
  let st;
  try { st = fs.statSync(file); } catch { return null; }
  const key = `${file}:${st.size}:${st.mtimeMs}`;
  if (metaCache.has(key)) return metaCache.get(key);
  let out = null;
  try {
    const d = gguf.describeFile(file);
    out = {
      parameters: d.parameters,
      parameters_label: d.parameters_label,
      parameters_source: d.parameters_source,
      architecture: d.architecture,
      model_name: d.name,
      context_length: d.context_length,
      block_count: d.block_count,
    };
  } catch {
    // Not a readable GGUF: the app still lists the file, it just says nothing
    // about it rather than guessing from the name.
    out = null;
  }
  metaCache.set(key, out);
  return out;
}

function installed() {
  return fs.readdirSync(modelsDir()).filter((f) => f.endsWith(".gguf") && !isProjector(f))
    .map((f) => ({
      file_name: f,
      bytes: fs.statSync(path.join(modelsDir(), f)).size,
      vision: fs.existsSync(path.join(modelsDir(), projectorName(f))),
      meta: modelMeta(path.join(modelsDir(), f)),
    }));
}
function get(url, headers, redirects = 0) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith("https:") ? https : http;
    const req = lib.get(url, { headers: { "User-Agent": "ForgeAI/0.1", ...headers } }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects < 10) {
        res.resume(); resolve(get(new URL(res.headers.location, url).toString(), headers, redirects + 1)); return;
      }
      resolve(res);
    });
    req.on("error", reject);
  });
}

// ── Hugging Face resolution ─────────────────────────────────
// Catalogue entries name a repository, not a file. The exact GGUF file name is
// read from the repository at download time, so a renamed upload does not turn
// into a dead link inside the app.
const { resolveArtifact, resolveProjector } = require("./hf.cjs");
const { missingEngineLibraries } = require("./engine-check.cjs");
const share = require("./share-server.cjs");
const knowledge = require("./knowledge.cjs");
const agents = require("./agents.cjs");
const documents = require("./documents.cjs");
const gguf = require("./gguf.cjs");
const mail = require("./mail.cjs");
const imap = require("./imap.cjs");
// `status` is already the engine's own status function in this file.
const sysStatus = require("./status.cjs");
const security = require("./security.cjs");
const agentLog = require("./agent-log.cjs");
const contacts = require("./contacts.cjs");
const website = require("./website.cjs");

async function searchHub({ query, sort, author, limit }) {
  const q = String(query || "").trim();
  const params = new URLSearchParams();
  if (q) params.set("search", q);
  if (author) params.set("author", String(author));
  params.set("filter", "gguf");
  params.set("sort", ["downloads", "likes", "lastModified", "trendingScore"].includes(sort) ? sort : "downloads");
  params.set("direction", "-1");
  params.set("limit", String(Math.min(Number(limit) || 30, 60)));
  const list = await getJSON(`https://huggingface.co/api/models?${params.toString()}`);
  return (Array.isArray(list) ? list : []).map((r) => {
    const id = r.modelId || r.id || "";
    const tags = Array.isArray(r.tags) ? r.tags : [];
    return {
      repo: id,
      author: id.split("/")[0] || "",
      downloads: r.downloads || 0,
      likes: r.likes || 0,
      updated: r.lastModified || "",
      license: (tags.find((t) => t.startsWith("license:")) || "").slice(8),
      tags: tags.filter((t) => !t.includes(":")).slice(0, 8),
    };
  });
}

/** Every GGUF in a repository, so the user picks the exact file and size. */
async function listRepoFiles({ repo }) {
  const clean = String(repo || "").trim().replace(/^https?:\/\/huggingface\.co\//, "").replace(/\/+$/, "");
  if (!/^[\w.-]+\/[\w.-]+$/.test(clean)) throw new Error("expected a repository in the form owner/name");
  const tree = await getJSON(`https://huggingface.co/api/models/${clean}/tree/main?recursive=1`);
  const files = (Array.isArray(tree) ? tree : [])
    .filter((f) => f.type === "file" && /\.gguf$/i.test(f.path))
    .map((f) => ({
      path: f.path,
      file_name: f.path.split("/").pop(),
      bytes: size(f),
      sha256: f.lfs && typeof f.lfs.oid === "string" && f.lfs.oid.length === 64 ? f.lfs.oid : "",
      quant: (f.path.match(/(IQ\d[\w]*|Q\d[_\w]*|BF16|F16|F32)/i) || ["GGUF"])[0].toUpperCase(),
      split: /-\d{5}-of-\d{5}\./.test(f.path),
      url: `https://huggingface.co/${clean}/resolve/main/${encodeURI(f.path)}?download=true`,
    }))
    .sort((a, b) => a.bytes - b.bytes);
  if (!files.length) throw new Error(`no GGUF files in ${clean} — that repository may hold the original weights rather than a GGUF conversion`);
  return { repo: clean, files };
}

// ── engine ──────────────────────────────────────────────────
let engine = { proc: null, port: 0, model_file: null };

/**
 * A key for the engine, made fresh every time this process starts.
 *
 * llama-server binds to 127.0.0.1, which keeps other machines out but not
 * other programs on this one — and that includes any web page open in a
 * browser, which can reach localhost and which the server answers with
 * Access-Control-Allow-Origin: *. The engine's own log says so on every
 * launch: "no API key is set and CORS allows all origins". A page could
 * find the port and use the model.
 *
 * The key closes that. It is never written to disk, never leaves this
 * process except to the window's own code, and a different one is generated
 * on every launch, so nothing can remember it between runs.
 */
const engineKey = require("node:crypto").randomBytes(24).toString("hex");
const status = () => ({
  running: !!engine.proc,
  port: engine.port,
  model_file: engine.model_file,
  base_url: engine.proc ? `http://127.0.0.1:${engine.port}` : "",
  api_key: engine.proc ? engineKey : "",
});
/** A small JSON GET, used only for the weather lookup. */
const getJsonOverHttps = (url) => new Promise((resolve, reject) => {
  const req = require("node:https").get(url, { headers: { accept: "application/json" } }, (res) => {
    let out = "";
    res.on("data", (c) => { out += c; });
    res.on("end", () => {
      if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
      try { resolve(JSON.parse(out)); } catch (e) { reject(e); }
    });
  });
  req.on("error", reject);
  req.setTimeout(15_000, () => req.destroy(new Error("timed out")));
});

const freePort = () => new Promise((r, j) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); s.on("error", j); });
function stopEngine() { if (engine.proc) { try { engine.proc.kill(); } catch {} } engine = { proc: null, port: 0, model_file: null }; }
const logFile = () => path.join(root(), "engine.log");
const logTail = (lines = 12) => {
  try {
    return fs.readFileSync(logFile(), "utf8").split("\n").filter(Boolean).slice(-lines).join("\n");
  } catch {
    return "(the engine wrote nothing to its log)";
  }
};
// ── the shared endpoint ──────────────────────────────────────
let shared = null;
let shareError = null;

const meshAddress = () => {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) {
      if (i.family === "IPv4" && share.isMeshAddress(i.address)) return i.address;
    }
  }
  return null;
};

function shareStatus() {
  return {
    enabled: Boolean(settings.share_enabled),
    running: Boolean(shared),
    urls: shared ? shared.urls : [],
    port: settings.share_port,
    token: settings.share_token || null,
    mesh_enabled: Boolean(settings.share_mesh),
    mesh_address: meshAddress(),
    error: shareError,
  };
}

async function restartShare() {
  if (shared) { try { shared.close(); } catch {} shared = null; }
  shareError = null;
  if (!settings.share_enabled) return;
  try {
    const srv = share.createServer({
      listModels: () => installed(),
      ensureEngine: async (fileName) => ensureEngine({ modelFile: fileName }),
      getToken: () => settings.share_token,
      machineName: () => os.hostname(),
    });
    const mesh = settings.share_mesh ? meshAddress() : null;
    if (settings.share_mesh && !mesh) {
      shareError = "No private mesh address was found on this machine, so only this computer can reach it. Start Tailscale (or your mesh) and switch it on again.";
    }
    shared = await share.listen(srv, { port: Number(settings.share_port) || 11435, meshAddress: mesh });
  } catch (e) {
    shareError = e instanceof Error ? e.message : String(e);
  }
}

// ── knowledge packs on disk ──────────────────────────────────
// One JSON file per pack, so exporting is a copy and importing is a read.
const knowledgeDir = () => { const d = path.join(root(), "knowledge"); fs.mkdirSync(d, { recursive: true }); return d; };
const packPath = (id) => (/^[a-f0-9]{8,32}$/i.test(id) ? path.join(knowledgeDir(), `${id}.json`) : null);
function readPack(id) {
  const f = packPath(id);
  if (!f || !fs.existsSync(f)) throw new Error("That knowledge pack is not on this computer.");
  return JSON.parse(fs.readFileSync(f, "utf8"));
}
const writePack = (pack) => fs.writeFileSync(path.join(knowledgeDir(), `${pack.id}.json`), knowledge.exportPack(pack), "utf8");
function listPacks() {
  try {
    return fs.readdirSync(knowledgeDir()).filter((f) => f.endsWith(".json")).map((f) => {
      try { return JSON.parse(fs.readFileSync(path.join(knowledgeDir(), f), "utf8")); } catch { return null; }
    }).filter(Boolean);
  } catch { return []; }
}
const packSummary = (p) => ({
  id: p.id,
  name: p.name,
  description: p.description,
  updated: p.updated,
  documents: (p.documents || []).map((d) => ({ id: d.id, name: d.name, chars: d.chars, chunks: d.chunks })),
  passages: (p.chunks || []).length,
});

// ── agents on disk ───────────────────────────────────────────
const agentsDir = () => { const d = path.join(root(), "agents"); fs.mkdirSync(d, { recursive: true }); return d; };
const agentPath = (id) => (/^[a-f0-9]{8,32}$/i.test(id) ? path.join(agentsDir(), `${id}.json`) : null);
function readAgent(id) {
  const f = agentPath(id);
  if (!f || !fs.existsSync(f)) throw new Error("That agent is not on this computer.");
  return agents.validateAgent(JSON.parse(fs.readFileSync(f, "utf8")));
}
const writeAgent = (a) => { fs.writeFileSync(path.join(agentsDir(), `${a.id}.json`), agents.exportAgent(a), "utf8"); return a; };
function listAgents() {
  try {
    return fs.readdirSync(agentsDir()).filter((f) => f.endsWith(".json")).map((f) => {
      try { return agents.validateAgent(JSON.parse(fs.readFileSync(path.join(agentsDir(), f), "utf8"))); } catch { return null; }
    }).filter(Boolean);
  } catch { return []; }
}

/**
 * Fetches a page and returns its readable text. Shared by the agent's read_page
 * tool and by the chat's browse block, so there is one place where the refusal
 * of local addresses and the size cap live.
 */
async function fetchReadable(rawUrl) {
  const url = openWeb.checkPageUrl(rawUrl);
  const res = await get(url, { Accept: "text/html,*/*" });
  if (res.statusCode !== 200) { res.resume(); throw new Error(`That page answered HTTP ${res.statusCode}.`); }
  let html = "";
  let size = 0;
  res.setEncoding("utf8");
  await new Promise((resolve, reject) => {
    res.on("data", (c) => { size += c.length; if (size > 3_000_000) { res.destroy(); resolve(); return; } html += c; });
    res.on("end", resolve);
    res.on("error", reject);
  });
  return { url, text: String(openWeb.readablePageText(html) || "").slice(0, 12000) };
}

/**
 * Renders HTML to PDF with Electron's print engine. Writing a PDF by hand would
 * produce a worse file than the browser already makes, and this way the output
 * matches what the preview shows.
 */
async function renderPdf(html) {
  const { BrowserWindow: BW } = require("electron");
  const w = new BW(documents.PDF_WINDOW);
  try {
    await w.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    return await w.webContents.printToPDF(documents.PDF_OPTIONS);
  } finally {
    try { w.destroy(); } catch { /* already gone */ }
  }
}

let idleTimer = null;
function touchEngine() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { if (engine.proc) stopEngine(); }, IDLE_UNLOAD_MS);
}
async function ensureEngine({ modelFile }) {
  if (engine.proc && engine.model_file === modelFile) { touchEngine(); return status(); }
  return startEngine({ modelFile });
}
let win = null;
const setWin = (w) => { win = w; };
const getWin = () => win;
/** Every Forge AI window open now. `win` is the one last in front: dialogs open over it. */
const windows = new Set();
/** Sends to every window: what the engine, a download or the shell is doing belongs to all of them. */
const everyone = {
  webContents: {
    send(channel, payload) {
      for (const w of windows) { try { if (!w.isDestroyed()) w.webContents.send(channel, payload); } catch { /* closing */ } }
    },
  },
};
async function startEngine({ modelFile }) {
  stopEngine();
  // Translocation alone is not a reason to refuse. macOS runs a quarantined app from a read-only
  // copy of the whole bundle, libraries included, so an engine whose libraries are present loads
  // there exactly as it does from Applications. What cannot work in that copy is updating, which
  // is handled where updates are offered. So only an engine that genuinely cannot load stops a
  // start — and when the app is also translocated the message says so, because moving it to
  // Applications is the one step that fixes a stale copy and clears the quarantine at once.
  const missingLibs = missingEngineLibraries(engineDir());
  if (missingLibs.length) {
    const names = [...new Set(missingLibs.map((m) => m.name.split("/").pop()))];
    const what = `${names.slice(0, 4).join(", ")}${names.length > 4 ? " and more" : ""} ${names.length === 1 ? "is" : "are"} missing from this copy of Forge AI`;
    throw new Error(
      translocated()
        ? `The AI engine cannot load: ${what}. Forge AI is running from a temporary copy, which is what macOS does with an app opened straight from Downloads. Quit Forge AI, drag it into your Applications folder, and open it from there. If it still cannot load, download the latest version from the Forge AI releases page.`
        : `The AI engine cannot load: ${what}. Download the latest version from the Forge AI releases page, or reinstall.`,
    );
  }
  const model = path.join(modelsDir(), safeName(modelFile));
  if (!fs.existsSync(model)) throw new Error("model file not found — download it first");
  if (!fs.existsSync(serverBin())) throw new Error("The AI engine is missing from this copy of Forge AI.");
  try {
    fs.accessSync(serverBin(), fs.constants.X_OK);
  } catch {
    throw new Error("The AI engine is not marked executable. Re-download Forge AI, or move it to your Applications folder and open it again.");
  }
  const size = fs.statSync(model).size;
  if (size < 1024 * 1024) throw new Error("That model file is far too small to be a model — the download was probably cut short. Delete it and download it again.");

  // The machine decides the defaults; anything the person has set
  // themselves still wins. One size for every computer was how an 8 GB
  // laptop came to reserve four conversations' worth of memory at 8192
  // tokens each while running one.
  const me = hardware();
  const tune = me.tier_settings;
  const asked = Number(settings.context_size) > 0 ? Number(settings.context_size) : tune.context;

  // Will it fit in what is free right now — not in what the machine has.
  let shape = null;
  try { shape = gguf.describeFile(model); } catch { /* an unreadable header is not a reason to refuse */ }
  const kvFor = (context) => hardware_.kvCacheBytes({
    block_count: shape?.block_count,
    embedding_length: shape?.embedding_length,
    head_count: shape?.head_count,
    head_count_kv: shape?.head_count_kv,
    context,
    kv_type: tune.kv_type,
  });
  // Short of room, a smaller context is a better answer than none: halve it,
  // down to 4096 tokens, before refusing.
  let ctx = asked;
  let kv = kvFor(ctx);
  let room = hardware_.fits({ model_bytes: size, kv_bytes: kv, free_bytes: me.free_bytes });
  while (!room.ok && ctx > 4096 && kv) {
    ctx = Math.max(4096, Math.floor(ctx / 2));
    kv = kvFor(ctx);
    room = hardware_.fits({ model_bytes: size, kv_bytes: kv, free_bytes: me.free_bytes });
  }
  if (!room.ok) ctx = asked;
  const shrunk = room.ok && ctx < asked ? `forge: memory is short, so the context is ${ctx.toLocaleString()} tokens this time instead of ${asked.toLocaleString()}.\n` : "";
  if (!room.ok) {
    const gb = (n) => `${(n / 1024 ** 3).toFixed(1)} GB`;
    throw new Error(
      `${modelFile} needs about ${gb(room.needed)} with a ${ctx.toLocaleString()}-token context, and `
      + `${gb(room.have)} is free on this machine right now — ${gb(room.short)} short. `
      + "Close something, choose a smaller model, or lower the context size in Settings.",
    );
  }

  const port = await freePort();

  // Other computers, checked before the engine is told about them: an
  // address nothing is listening on makes llama-server refuse to start, so
  // one laptop asleep would read as a broken app.
  const peerNotes = [];
  clusterUsing = [];
  if (settings.cluster_enabled && (settings.cluster_peers || []).length) {
    const peers = (settings.cluster_peers || []).map((t) => cluster.parsePeer(t)).filter(Boolean);
    const checked = await cluster.reachAll(peers);
    clusterUsing = checked.filter((p) => p.ok).map((p) => p.label);
    for (const p of checked) {
      peerNotes.push(p.ok ? `cluster: using ${p.label} (answered in ${p.ms}ms)` : `cluster: NOT using ${p.label} — ${p.why}`);
    }
    if (!clusterUsing.length) peerNotes.push("cluster: no other computer answered, so this model runs on this machine alone.");
  }

  const projector = path.join(modelsDir(), projectorName(safeName(modelFile)));
  // One builder, shared with the MCP server. Two code paths assembling the
  // same command line is how that server came to start engines with a
  // fixed 4096-token context and no access key.
  const plan = engineArgs.planEngine({
    modelPath: model,
    port,
    settings: { ...settings, context_size: ctx },
    machine: me,
    apiKey: engineKey,
    projectorPath: fs.existsSync(projector) ? projector : "",
    rpcPeers: clusterUsing,
  });
  const args = plan.args;
  const tuning = plan.tuning;
  const layers = engineArgs.layersFrom(settings, tune.gpu_layers);

  const log = openEngineLog(logFile());
  // What was chosen and why, in the log, so "is it using the GPU" can be
  // answered by reading rather than by inference. The key is not among
  // these: it is the one argument that must never be written down.
  log.write(
    `${engineArgs.describeEngine({ machine: me, contextTokens: ctx, layers })}\n`
    + `forge: ${(me.free_bytes / 1024 ** 3).toFixed(1)} GB free, model is ${(size / 1024 ** 3).toFixed(2)} GB`
    + `${kv ? `, conversation cache about ${(kv / 1024 ** 3).toFixed(2)} GB` : ""}.\n`,
  );
  if (shrunk) log.write(shrunk);
  for (const note of peerNotes) log.write(`${note}\n`);

  /**
   * One attempt at starting the engine, with a given set of extra flags.
   *
   * Separated out so it can be run twice: an engine that does not recognise
   * a tuning flag refuses to start rather than ignoring it, and a slower
   * answer is worth far more than no answer at all.
   */
  async function launch(extra) {
    const full = [...args, ...extra];
    const proc = spawn(serverBin(), full, { cwd: engineDir(), windowsHide: true, env: { ...process.env, PATH: engineDir() + path.delimiter + process.env.PATH } });
    // Both output streams feed one guarded log. The log is closed exactly once, on
    // close, and any later chunk is dropped rather than written to an ended stream.
    proc.stdout.on("data", (c) => log.write(c));
    proc.stderr.on("data", (c) => log.write(c));
    let exited = null;
    proc.on("exit", (code) => { exited = code; if (engine.proc === proc) engine = { proc: null, port: 0, model_file: null }; });
    proc.on("error", (e) => { exited = String(e); });
    engine = { proc, port, model_file: modelFile };
    // The log belongs to the attempt that succeeds and stays open for as
    // long as that engine runs. Closing it here would have ended the log
    // the moment the engine became ready, which is exactly when it starts
    // being worth reading.
    const own = () => proc.once("close", () => log.close());
    const started = Date.now();
    const deadline = started + 600_000; // a large model on a busy disk is slow
    while (Date.now() < deadline) {
      if (exited !== null) {
        return { ok: false, exited, tail: logTail() };
      }
      try {
        const ok = await new Promise((r) => http.get(`http://127.0.0.1:${port}/health`, (res) => { res.resume(); r(res.statusCode === 200); }).on("error", () => r(false)));
        if (ok) { touchEngine(); own(); return { ok: true }; }
      } catch {
        /* not listening yet */
      }
      try {
        everyone.webContents.send("engine://loading", { seconds: Math.round((Date.now() - started) / 1000), tail: logTail(2) });
      } catch {
        /* the window may be gone */
      }
      await new Promise((r) => setTimeout(r, 700));
    }
    stopEngine();
    return { ok: false, timeout: true, tail: logTail() };
  }

  let r = await launch(tuning);
  if (!r.ok && !r.timeout && tuning.length && /unknown argument|invalid argument|error while handling argument|unrecognized/i.test(r.tail || "")) {
    log.write(`\nThe engine refused one of ${tuning.join(" ")}, so it is being started again without them.\n`);
    r = await launch([]);
  }
  if (r.ok) return status();
  log.close();
  if (r.timeout) throw new Error(`the AI engine did not become ready within 10 minutes.\n${r.tail}`);
  throw new Error(`the AI engine stopped while loading (${r.exited}).\n${r.tail}`);
}

/** This application's MCP server, for the connector entries other apps run. */
const whoWeAre = () => ({
  execPath: process.execPath,
  serverPath: app.isPackaged
    ? path.join(process.resourcesPath, "app.asar", "electron", "mcp-server.cjs")
    : path.join(__dirname, "mcp-server.cjs"),
});

// ── the model server in the menu bar ─────────────────────────
let tray = null;

/** Sharing on, with a key, so the address answers. Server mode is pointless without it. */
async function ensureSharing() {
  if (settings.share_enabled && settings.share_token && shared) return;
  settings = { ...settings, share_enabled: true, share_token: settings.share_token || share.newToken() };
  saveSettings(settings);
  await restartShare();
}

function trayState() {
  const st = shareStatus();
  const list = (() => { try { return installed(); } catch { return []; } })();
  const isOn = (which) => { try { const p = connectClaude.plan(which, whoWeAre()); return Boolean(p.ok && p.same); } catch { return false; } };
  return {
    serving: st.running,
    urls: st.urls,
    error: st.error,
    model: engine.model_file ? engine.model_file.replace(/\.gguf$/i, "") : null,
    modelFile: engine.model_file,
    models: list.map((m) => ({ file: m.file_name, label: m.file_name.replace(/\.gguf$/i, "") })),
    loginItem: app.getLoginItemSettings({ args: ["--server"] }).openAtLogin,
    serverMode: Boolean(settings.server_mode),
    connected: { claude: isOn("claude"), vscode: isOn("vscode"), cursor: isOn("cursor"), chatgpt: isOn("chatgpt") },
  };
}

function refreshTray() {
  if (!tray) return;
  const template = serverMode.bind(serverMode.menuFor(trayState()), (id) => void trayAction(id));
  tray.setContextMenu(Menu.buildFromTemplate(template));
  tray.setToolTip(shared ? `Forge AI · serving at ${shared.urls[0]}` : "Forge AI");
}

async function trayAction(id) {
  try {
    if (id === "copy-address" && shared) clipboard.writeText(shared.urls[0]);
    else if (id === "copy-token" && settings.share_token) clipboard.writeText(settings.share_token);
    else if (id.startsWith("model:")) await ensureEngine({ modelFile: id.slice(6) });
    else if (id === "unload") stopEngine();
    else if (id.startsWith("connect:")) {
      const which = id.slice(8);
      const p = connectClaude.plan(which, whoWeAre());
      if (p.ok && p.same) connectClaude.disconnect(which);
      else connectClaude.connect(which, whoWeAre());
    } else if (id === "copy-claude-code") clipboard.writeText(connectClaude.command(whoWeAre()));
    else if (id === "open") openWindow();
    else if (id === "login") {
      const on = app.getLoginItemSettings({ args: ["--server"] }).openAtLogin;
      app.setLoginItemSettings({ openAtLogin: !on, args: ["--server"] });
    } else if (id === "server-mode") {
      settings = { ...settings, server_mode: !settings.server_mode };
      saveSettings(settings);
    } else if (id === "quit") { tray?.destroy(); tray = null; app.quit(); return; }
  } catch (e) {
    dialog.showErrorBox("Forge AI", e instanceof Error ? e.message : String(e));
  }
  refreshTray();
}

async function startTray() {
  if (tray) return refreshTray();
  const icon = nativeImage.createFromPath(path.join(__dirname, "tray.png"));
  tray = new Tray(icon);
  tray.on("click", () => { if (process.platform !== "darwin") openWindow(); });
  await ensureSharing();
  refreshTray();
  // Engine and sharing change underneath the menu; keep what it says true.
  setInterval(refreshTray, 15_000).unref();
}

/** The full app, opened from the menu bar (or a second launch). */
function openWindow() {
  const existing = win && !win.isDestroyed() ? win : [...windows][0];
  if (existing) { if (existing.isMinimized()) existing.restore(); existing.show(); existing.focus(); return existing; }
  if (process.platform === "darwin") app.dock?.show();
  const w = createWindow();
  win = w;
  // Serving from the menu bar: once the last window closes, the Dock icon goes with it.
  w.on("closed", () => { if (!windows.size && tray && process.platform === "darwin") app.dock?.hide(); });
  return w;
}

// ── IPC ─────────────────────────────────────────────────────
function register() {
  const h = (name, fn) => ipcMain.handle("forge:" + name, async (e, a) => {
    // Every command comes from the app page itself, or it is refused.
    if (!isTrustedSender(e, path.join(__dirname, "..", "dist", "index.html"))) throw new Error("refused: this message did not come from the Forge AI window");
    // What this machine was set up to do is checked here, for every command, not only by hiding buttons.
    if (!roles.allows(name)) throw new Error(roles.refusal(name));
    try { return await fn(a || {}, e); } catch (err) { throw new Error(err?.message || String(err)); }
  });
  h("preview_register", ({ html }) => preview.register(html));

  // ── code: git and GitHub on repositories the person opened ──
  // The renderer names a repository by path, but only one chosen through the
  // folder dialog (and so listed in code_repos) is accepted.
  // Kept in a file of its own, not settings.json: the renderer saves settings
  // whole, so a list there could be written by the page rather than added to
  // only by the folder dialog.
  const reposFile = () => path.join(root(), "code-repos.json");
  const loadRepos = () => { try { const l = JSON.parse(fs.readFileSync(reposFile(), "utf8")); return Array.isArray(l) ? l.filter((x) => typeof x === "string") : []; } catch { return []; } };
  const saveRepos = (l) => { fs.writeFileSync(reposFile(), JSON.stringify(l, null, 2)); return l; };
  const knownRepo = (repo) => {
    const p = path.resolve(String(repo || ""));
    if (!loadRepos().includes(p)) throw new Error("Open that repository in the Code view first.");
    const allowed = roles.status().projects;
    if (allowed.length && !allowed.includes(path.basename(p))) throw new Error(`This Forge AI is set up for ${allowed.join(", ")} only.`);
    return p;
  };
  h("code_repos", () => {
    const allowed = roles.status().projects;
    return loadRepos().filter((p) => fs.existsSync(p) && (!allowed.length || allowed.includes(path.basename(p))));
  });
  h("code_open", async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(win, { properties: ["openDirectory"], title: "Open a git repository" });
    if (canceled || !filePaths?.[0]) return { cancelled: true };
    const repo = await gitOps.open(filePaths[0]);
    return { repo, repos: saveRepos([repo, ...loadRepos().filter((x) => x !== repo)].slice(0, 40)) };
  });
  h("code_forget", ({ repo }) => saveRepos(loadRepos().filter((x) => x !== repo)));
  // Moving between Forge AI, VS Code and the Claude app: each opens on the same project.
  h("code_open_in", async ({ repo, app: which }) => {
    const r = knownRepo(repo);
    const fileUrl = (scheme) => `${scheme}://file${process.platform === "win32" ? "/" : ""}${r.split(path.sep).map(encodeURIComponent).join("/")}`;
    if (which === "vscode") await shell.openExternal(fileUrl("vscode"));
    else if (which === "cursor") await shell.openExternal(fileUrl("cursor"));
    else if (which === "claude") await shell.openExternal("claude://");
    else if (which === "finder") shell.showItemInFolder(r);
    else throw new Error("unknown app");
    return true;
  });
  // Projects found in the usual folders. Adding one is only ever one of these,
  // found by the main process: the page cannot name any other folder.
  h("code_projects", () => {
    const known = new Set(loadRepos());
    const allowed = roles.status().projects;
    return gitOps.findProjects().filter((p) => !allowed.length || allowed.includes(p.name)).map((p) => ({ ...p, added: known.has(p.path) }));
  });
  h("code_add", async ({ repo }) => {
    const p = path.resolve(String(repo || ""));
    if (!gitOps.findProjects().some((x) => x.path === p)) throw new Error("That folder isn't one of the projects found on this computer. Use Open a folder… instead.");
    const allowed = roles.status().projects;
    if (allowed.length && !allowed.includes(path.basename(p))) throw new Error(`This Forge AI is set up for ${allowed.join(", ")} only.`);
    const r = await gitOps.open(p);
    return { repo: r, repos: saveRepos([r, ...loadRepos().filter((x) => x !== r)].slice(0, 40)) };
  });
  h("code_status", ({ repo }) => gitOps.status(knownRepo(repo)));
  h("code_diff", ({ repo, file, staged }) => gitOps.diff(knownRepo(repo), file, { staged: Boolean(staged) }));
  h("code_log", ({ repo, ref, count }) => gitOps.log(knownRepo(repo), { ref, count }));
  h("code_show", ({ repo, hash }) => gitOps.show(knownRepo(repo), hash));
  h("code_branches", ({ repo }) => gitOps.branches(knownRepo(repo)));
  h("code_files", ({ repo }) => gitOps.files(knownRepo(repo)));
  h("code_read", ({ repo, file }) => gitOps.read(knownRepo(repo), file));
  h("code_write", ({ repo, file, text }) => gitOps.write(knownRepo(repo), file, text));
  h("code_open_file", ({ repo, file }) => gitOps.openForEdit(knownRepo(repo), file));
  h("code_save_file", ({ repo, file, text, mtime }) => gitOps.saveFromEdit(knownRepo(repo), file, String(text ?? ""), Number(mtime)));
  h("code_stage", ({ repo, paths }) => gitOps.stage(knownRepo(repo), paths));
  h("code_unstage", ({ repo, paths }) => gitOps.unstage(knownRepo(repo), paths));
  h("code_discard", ({ repo, file }) => gitOps.discard(knownRepo(repo), file));
  h("code_commit", ({ repo, message }) => gitOps.commit(knownRepo(repo), message));
  h("code_pull", ({ repo }) => gitOps.pull(knownRepo(repo)));
  h("code_push", ({ repo }) => gitOps.push(knownRepo(repo)));
  h("code_fetch", ({ repo }) => gitOps.fetchAll(knownRepo(repo)));
  h("code_github", ({ repo }) => gitOps.github(knownRepo(repo)));
  // Claude Code working in the repository itself, with file tools only. Its edits land in the working tree.
  const claudeRuns = new Map();
  h("code_claude_status", () => require("./claude-code.cjs").find({ refresh: true }));
  h("code_claude_run", async ({ repo, task, model, runId }, ev) => {
    const r = knownRepo(repo);
    if (!/^[\w-]{1,64}$/.test(String(runId || ""))) throw new Error("invalid run id");
    const ac = new AbortController();
    claudeRuns.set(runId, ac);
    const send = (x) => { try { if (!ev.sender.isDestroyed()) ev.sender.send("code://claude", { runId, ...x }); } catch { /* window gone */ } };
    try {
      return await require("./claude-code.cjs").agent({ repo: r, task: String(task || "").slice(0, 20_000), model: typeof model === "string" ? model : "default", signal: ac.signal, onEvent: send });
    } finally {
      claudeRuns.delete(runId);
    }
  });
  h("code_claude_stop", ({ runId }) => { claudeRuns.get(runId)?.abort(); return true; });

  // ── windows and installing ──
  h("new_window", () => { newWindow(); return true; });
  h("install_state", () => ({
    mac: process.platform === "darwin",
    packaged: app.isPackaged,
    inApplications: process.platform === "darwin" && app.isPackaged ? app.isInApplicationsFolder() : true,
    translocated: translocated(),
  }));
  h("move_to_applications", () => moveToApplications());

  // ── Claude accounts: each signed in once, in a Claude Code config folder of its own ──
  const ccBinary = () => require("./claude-code.cjs").find().path;
  h("claude_accounts", async ({ refresh } = {}) => {
    if (refresh) {
      const bin = ccBinary();
      await Promise.all(claudeAccounts.list().accounts.map((a) => claudeAccounts.refresh(a.id, { binary: bin })));
    }
    return claudeAccounts.list();
  });
  h("claude_account_add", ({ label }) => claudeAccounts.add(label));
  h("claude_account_rename", ({ id, label }) => claudeAccounts.rename(String(id), label));
  h("claude_account_use", ({ id }) => claudeAccounts.use(String(id)));
  h("claude_account_auto", ({ on }) => claudeAccounts.setAuto(on));
  h("claude_account_remove", ({ id }) => claudeAccounts.remove(String(id), { binary: ccBinary() }));
  h("claude_account_login", ({ id, email }, ev) => claudeAccounts.login(String(id), {
    binary: ccBinary(),
    email: typeof email === "string" ? email : undefined,
    onLine: (line) => { try { if (!ev.sender.isDestroyed()) ev.sender.send("claude://login", { id, line: String(line).slice(0, 2000) }); } catch { /* window gone */ } },
  }));
  h("claude_account_code", ({ id, code }) => claudeAccounts.sendCode(String(id), String(code || "").slice(0, 400)));
  h("claude_account_cancel", ({ id }) => claudeAccounts.cancelLogin(String(id)));

  // ── who this Forge AI is set up for ──
  h("role_status", () => roles.status());
  h("role_change", (a) => {
    const r = roles.change({ role: String(a.role), pin: a.pin, newPin: a.newPin, name: a.name });
    everyone.webContents.send("role://changed", r);
    return r;
  });
  // Makes a setup file for someone else: their role and PIN, the packs, agents and projects they get.
  h("setup_make", async (a) => {
    const packIds = Array.isArray(a.packs) ? a.packs.map(String) : [];
    const agentIds = Array.isArray(a.agents) ? a.agents.map(String) : [];
    const packs = packIds.map((id) => JSON.parse(knowledge.exportPack(readPack(id))));
    const agentList = agentIds.map((id) => readAgent(id));
    // Agents carry the packs they read; any not in the file are dropped from them.
    const kept = new Set(packIds);
    const agentsOut = agentList.map((ag) => JSON.parse(agents.exportAgent({ ...ag, packs: (ag.packs || []).filter((x) => kept.has(x)) })));
    const text = roles.makeSetup({
      name: a.name, role: a.role, pin: a.pin, by: whoWeAre(),
      projects: Array.isArray(a.projects) ? a.projects.map(String) : [],
      connect: Array.isArray(a.connect) ? a.connect.map(String) : [],
      packs, agents: agentsOut,
    });
    const safe = String(a.name || "someone").replace(/[^\w .-]+/g, "_").slice(0, 60) || "someone";
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      defaultPath: path.join(app.getPath("downloads"), `${safe}.forgesetup`),
      filters: [{ name: "Forge AI setup", extensions: ["forgesetup"] }],
    });
    if (canceled || !filePath) return { cancelled: true };
    fs.writeFileSync(filePath, text, { encoding: "utf8", mode: 0o600 });
    return { saved: filePath, bytes: Buffer.byteLength(text) };
  });
  // Uses a setup file someone sent: imports its packs and agents, sets the role, adds its projects, connects its apps.
  h("setup_apply", async ({ pin } = {}) => {
    const { canceled, filePaths } = await dialog.showOpenDialog(win, { properties: ["openFile"], filters: [{ name: "Forge AI setup", extensions: ["forgesetup", "json"] }] });
    if (canceled || !filePaths?.[0]) return { cancelled: true };
    const setup = roles.readSetup(fs.readFileSync(filePaths[0], "utf8"));
    if (roles.status().role !== "full" && !roles.pinOk(pin)) throw new Error("This Forge AI is already set up for someone. Enter its PIN to replace that.");
    const idMap = new Map();
    let packCount = 0, agentCount = 0;
    for (const raw of setup.packs) {
      const pack = knowledge.importPack(JSON.stringify(raw));
      // The same pack again replaces the one from last time, rather than sitting beside it.
      for (const old of listPacks()) if (old && old.name === pack.name) { try { fs.rmSync(packPath(old.id)); } catch { /* gone */ } }
      writePack(pack);
      if (raw && typeof raw.id === "string") idMap.set(raw.id, pack.id);
      packCount++;
    }
    for (const raw of setup.agents) {
      const ag = agents.importAgent(JSON.stringify({ ...raw, packs: (raw.packs || []).map((x) => idMap.get(x)).filter(Boolean) }));
      for (const old of listAgents()) if (old && old.name === ag.name) { try { fs.rmSync(path.join(agentsDir(), `${old.id}.json`)); } catch { /* gone */ } }
      writeAgent(ag);
      agentCount++;
    }
    const r = roles.applyRole(setup, { pin });
    const found = gitOps.findProjects().filter((p) => setup.projects.includes(p.name)).map((p) => p.path);
    if (found.length) saveRepos([...found, ...loadRepos().filter((x) => !found.includes(x))].slice(0, 40));
    const connected = [];
    for (const which of setup.connect) { try { connectClaude.connect(which, whoWeAre()); connected.push(which); } catch { /* that app isn't installed */ } }
    everyone.webContents.send("role://changed", r);
    return {
      ...r, by: setup.by, packs: packCount, agents: agentCount, connected,
      projectsFound: found.map((p) => path.basename(p)),
      projectsMissing: setup.projects.filter((n) => !found.some((p) => path.basename(p) === n)),
    };
  });
  h("code_reveal", ({ repo }) => shell.openPath(knownRepo(repo)));
  h("code_open_url", ({ url }) => {
    const u = new URL(String(url));
    if (u.protocol !== "https:" || u.hostname !== "github.com") throw new Error("Only github.com links open from here.");
    return shell.openExternal(u.toString());
  });
  h("preview_forget", ({ id }) => { preview.forget(id); return null; });
  h("server_mode_status", () => ({
    server_mode: Boolean(settings.server_mode),
    tray: Boolean(tray),
    login_item: app.getLoginItemSettings({ args: ["--server"] }).openAtLogin,
  }));
  h("server_mode_set", async ({ server_mode, login_item }) => {
    if (typeof server_mode === "boolean") {
      settings = { ...settings, server_mode };
      saveSettings(settings);
      // Switching it on puts the icon up now, so closing the window keeps the server running.
      if (server_mode) await startTray();
    }
    if (typeof login_item === "boolean") app.setLoginItemSettings({ openAtLogin: login_item, args: ["--server"] });
    refreshTray();
    return { server_mode: Boolean(settings.server_mode), tray: Boolean(tray), login_item: app.getLoginItemSettings({ args: ["--server"] }).openAtLogin };
  });
  // What is true right now, for the prompt. The weather is only fetched when
  // the person has set a location themselves; see electron/environment.cjs.
  // ── other tools, over MCP ──────────────────────────────
  // Connecting is an inspection: the server is started, asked what it offers,
  // and stopped again. Nothing it offers is called.
  // ── letting Claude or ChatGPT use this machine ─────────
  // The server lives beside the app; the command is this app's own Electron,
  // so there is nothing for anybody to install.
  h("connect_plan", ({ app: which }) => ({
    ...connectClaude.plan(which || "claude", whoWeAre()),
    command: connectClaude.command(whoWeAre()),
  }));
  h("connect_apply", ({ app: which }) => connectClaude.connect(which || "claude", whoWeAre()));
  h("connect_remove", ({ app: which }) => connectClaude.disconnect(which || "claude"));

  h("mcp_list", () => (loadSettings().mcp_servers || []));
  h("mcp_inspect", async ({ command, args }) => mcpClient.inspect({
    name: command || "server",
    command: String(command || ""),
    args: Array.isArray(args) ? args.map(String) : [],
  }));
  h("mcp_save", ({ servers }) => {
    const clean = (Array.isArray(servers) ? servers : []).slice(0, 50).map((x) => ({
      id: String(x.id || Math.random().toString(36).slice(2)),
      name: String(x.name || "").slice(0, 120),
      command: String(x.command || "").slice(0, 600),
      args: (Array.isArray(x.args) ? x.args : []).slice(0, 40).map((a) => String(a).slice(0, 400)),
      enabled: x.enabled === true,
    }));
    const next = { ...loadSettings(), mcp_servers: clean };
    saveSettings(next);
    return clean;
  });

  h("environment-facts", async () => {
    const st = loadSettings();
    const place = st && st.location && typeof st.location.lat === "number" ? st.location : null;
    const sky = place ? await environment.weather(place, getJsonOverHttps) : null;
    const time = environment.now();
    const computer = environment.machine();
    return { brief: environment.brief({ time, computer, sky }), time, machine: computer, weather: sky };
  });

  h("health", () => ({ runtime_available: fs.existsSync(serverBin()), runtime_id: RUNTIME_ID, models_dir: modelsDir(), app_version: app.getVersion() }));
  h("detect_hardware", hardware);
  h("cpu_label", cpuLabel);
  h("get_settings", () => settings);
  h("set_settings", ({ settings: s }, ev) => {
    settings = { ...DEFAULTS, ...s };
    saveSettings(settings);
    // Another window saving its settings whole must not undo this one's: each is told.
    for (const w of windows) { try { if (w.webContents !== ev.sender && !w.isDestroyed()) w.webContents.send("settings://changed", settings); } catch { /* closing */ } }
  });
  h("catalogue", () => {
    const raw = JSON.parse(fs.readFileSync(path.join(__dirname, "catalogue.json"), "utf8"));
    // Each entry carries what its licence actually permits. The names were
    // always there and nothing read them, so a research-only model sat in
    // the library looking like any other.
    return { ...raw, models: licences.annotate(raw.models || []) };
  });
  h("installed_models", installed);
  h("download_model", (a) => downloadModel(everyone, { dir: modelsDir(), ...a }));
  // A .forge-model.json link: where someone's own model is, and the checksum it must match.
  h("model_link_read", ({ url }) => modelLink.fetchLink(get, url));
  h("model_link_open", async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(win, { properties: ["openFile"], filters: [{ name: "Forge AI model link", extensions: ["json"] }] });
    if (canceled || !filePaths[0]) return null;
    return modelLink.parseLink(fs.readFileSync(filePaths[0], "utf8"));
  });
  // Downloads that stopped and were never picked up. Resuming already works;
  // nothing ever said one was sitting there.
  h("partial_downloads", () => transfer.partials(modelsDir()));
  h("discard_partial", ({ part }) => transfer.discardPartial(modelsDir(), part));
  h("delete_model", ({ fileName }) => { const p = path.join(modelsDir(), safeName(fileName)); if (engine.model_file === fileName) stopEngine(); fs.rmSync(p, { force: true }); fs.rmSync(p + ".part", { force: true }); });
  h("start_engine", startEngine);
  h("ensure_engine", ensureEngine);
  h("resolve_artifact", resolveArtifact);
  h("resolve_projector", resolveProjector);
  h("search_hub", (a) => searchHub(a || {}));
  h("list_repo_files", (a) => listRepoFiles(a || {}));
  // ── attachments ───────────────────────────────────────────
  h("pick_files", async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      properties: ["openFile", "multiSelections"],
      filters: [
        { name: "Documents and code", extensions: ["pdf","docx","pptx","xlsx","txt","md","csv","tsv","json","html","css","js","ts","tsx","py","rs","go","java","c","cpp","sh","sql","xml","yml","yaml","log"] },
        { name: "Images", extensions: ["png","jpg","jpeg","webp","gif"] },
        { name: "All files", extensions: ["*"] },
      ],
    });
    if (canceled) return [];
    return Promise.all(filePaths.map(readAttachment));
  });
  h("read_files", ({ paths }) => Promise.all((Array.isArray(paths) ? paths : []).map(readAttachment)));
  // The window asks for a plan rather than carrying its own copy of this.
  // Two implementations of the same splitting is the arrangement that gave
  // this app two engine manifests and two command-line builders.
  h("chunk_plan", ({ text, question, contextTokens }) => {
    const plan = chunking.planFor(String(text || ""), Number(contextTokens) || 8192);
    return {
      needed: plan.needed,
      tokens: plan.tokens,
      budget: plan.budget,
      count: plan.parts.length,
      describe: chunking.describePlan(plan),
      prompts: plan.needed
        ? plan.parts.map((part, i) => chunking.mapPrompt(String(question || ""), part, i, plan.parts.length))
        : [],
    };
  });
  h("chunk_reduce", ({ question, notes }) => chunking.reducePrompt(String(question || ""), Array.isArray(notes) ? notes : []));

  h("build_context", ({ files, question, budget }) => {
    const list = Array.isArray(files) ? files : [];
    const cap = Math.max(2000, Number(budget) || 24000);
    const share = Math.floor(cap / Math.max(1, list.length));
    const parts = [];
    const report = [];
    for (const f of list) {
      const { text, trimmed } = selectRelevant(String(f.text || ""), String(question || ""), share);
      parts.push(`<<<FILE: ${f.name}${trimmed ? " (most relevant extracts)" : ""}>>>\n${text}\n<<<END ${f.name}>>>`);
      report.push({ name: f.name, trimmed, chars: text.length });
    }
    return { context: parts.join("\n\n"), report };
  });

  // ── reminders ─────────────────────────────────────────────
  h("parse_when", ({ text }) => parseWhen(text));
  h("reminders_list", () => reminders.list());
  h("reminder_create", ({ text, when, at, repeat }) => {
    if (Number.isFinite(at)) return reminders.create({ text, at, repeat: repeat ?? null });
    const parsed = parseWhen(when ?? text);
    if ("error" in parsed) throw new Error(parsed.error);
    return reminders.create({ text, at: parsed.at, repeat: parsed.repeat });
  });
  h("reminder_update", (patch) => reminders.update(patch || {}));
  h("reminder_delete", ({ id }) => reminders.remove(id));
  h("reminder_snooze", ({ id, minutes }) => reminders.snooze(id, minutes));

  // ── cloud providers ───────────────────────────────────────
  // Keys live only in the keychain and never go back to the renderer. Saved
  // (has a key), verified (last authenticated test passed) and failed are kept
  // as separate facts in provider-state.cjs.
  const PROVIDERS = providerState.PROVIDERS;
  const providerName = (p) => { if (!PROVIDERS.includes(p)) throw new Error("unknown provider"); return p; };
  const keyName = (p) => "provider:" + providerName(p);
  const providerStatus = () => {
    const snap = providerState.snapshot();
    // A keyless provider (a local server) counts as saved: there is no key to save.
    return PROVIDERS.map((p) => ({ provider: p, label: providers.SPECS[p].label, keyless: Boolean(providers.SPECS[p].keyless), saved: Boolean(providers.SPECS[p].keyless || secrets.get(keyName(p))), ...snap[p] }));
  };
  h("provider_status", () => providerStatus());
  h("provider_key_save", ({ provider, key }) => {
    const k = String(key || "").trim();
    if (k.length < 10 || k.length > 300 || /\s/.test(k)) throw new Error("That does not look like an API key. Paste the whole key, with no spaces.");
    secrets.set(keyName(provider), k);
    providerState.disconnect(providerName(provider));
    return providerStatus();
  });
  h("provider_test", async ({ provider }) => {
    const p = providerName(provider);
    const key = secrets.get(keyName(p)) || "";
    if (!key && !providers.SPECS[p].keyless) throw new Error("No key is saved for this provider yet.");
    try {
      const { models } = await providers.listModels(p, { apiKey: key });
      providerState.markVerified(p, models);
      return providerStatus();
    } catch (e) {
      const msg = providers.redact(e.message, key);
      providerState.markFailed(p, msg);
      throw new Error(msg);
    }
  });
  h("provider_disconnect", ({ provider }) => { providerState.disconnect(providerName(provider)); return providerStatus(); });
  h("provider_remove", ({ provider }) => {
    const p = providerName(provider);
    secrets.set(keyName(p), "");
    providerState.forget(p);
    return providerStatus();
  });
  h("provider_manual_add", ({ provider, id }) => { providerState.addManual(providerName(provider), id); return providerStatus(); });
  h("provider_manual_remove", ({ provider, id }) => { providerState.removeManual(providerName(provider), String(id)); return providerStatus(); });

  const providerRuns = new Map();
  h("provider_stream", async ({ requestId, provider, model, system, messages, maxTokens }, ev) => {
    const p = providerName(provider);
    if (!/^[\w-]{1,64}$/.test(String(requestId || ""))) throw new Error("invalid request id");
    if (providerRuns.has(requestId)) throw new Error("that request is already running");
    const row = providerState.get(p);
    const key = secrets.get(keyName(p)) || "";
    if (!key && !providers.SPECS[p].keyless) throw new Error("No key is saved for this provider.");
    // The model must come from this connection's own list, so a renderer cannot name arbitrary models.
    const listed = row.models.some((m) => m.id === model) || row.manual.includes(model);
    if (!listed) throw new Error("That model is not on this connection's list. Test the connection, or add the model name in Settings.");
    if (!Array.isArray(messages) || messages.length === 0 || messages.length > 500) throw new Error("invalid messages");
    const clean = messages.map((m) => {
      if (!["user", "assistant"].includes(m?.role) || typeof m.content !== "string") throw new Error("invalid message");
      return { role: m.role, content: m.content.slice(0, 200_000) };
    });
    const ac = new AbortController();
    providerRuns.set(requestId, ac);
    const wc = ev.sender;
    try {
      const result = await providers.stream(p, {
        apiKey: key, model,
        system: typeof system === "string" ? system.slice(0, 20_000) : undefined,
        // The chat's default stays; the coding assistant asks for room to write whole files.
        ...(Number.isFinite(maxTokens) ? { maxTokens: Math.min(32_000, Math.max(256, Math.floor(maxTokens))) } : {}),
        messages: clean, signal: ac.signal,
        onToken: (text) => { if (!ac.signal.aborted) wc?.send("provider://token", { requestId, text }); },
      });
      return { ...result, cancelled: false };
    } catch (e) {
      if (e.kind === "cancelled") return { tokens: 0, stopReason: "cancelled", usage: { input: null, output: null }, cancelled: true };
      throw new Error(providers.redact(e.message, key));
    } finally {
      providerRuns.delete(requestId);
    }
  });
  h("provider_cancel", ({ requestId }) => { const ac = providerRuns.get(requestId); if (ac) ac.abort(); return { cancelled: Boolean(ac) }; });

  // ── skills ────────────────────────────────────────────────
  h("skills_list", () => skills.list());
  h("skills_add", (s) => skills.add(s || {}));
  h("skills_update", (s) => skills.update(s || {}));
  h("skills_delete", ({ id }) => skills.remove(id));
  h("skills_for_prompt", () => skills.forPrompt());
  h("skills_export", async () => {
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      defaultPath: path.join(app.getPath("downloads"), "forge-ai-skills.json"),
    });
    if (canceled || !filePath) return null;
    fs.writeFileSync(filePath, JSON.stringify(skills.exportAll(), null, 2));
    return filePath;
  });
  h("skills_import", async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(win, { properties: ["openFile"], filters: [{ name: "JSON", extensions: ["json"] }] });
    if (canceled || !filePaths[0]) return null;
    const stat = fs.statSync(filePaths[0]);
    if (stat.size > 2 * 1024 * 1024) throw new Error("That file is too large to be a skills file.");
    return skills.importAll(JSON.parse(fs.readFileSync(filePaths[0], "utf8")));
  });

  // ── connectors ────────────────────────────────────────────
  // The token is written to the keychain and never sent back to the renderer.
  h("connectors_list", () => connectors.list());
  h("connectors_add", (c) => connectors.add(c || {}));
  h("connectors_update", (c) => connectors.update(c || {}));
  h("connectors_delete", ({ id }) => connectors.remove(id));
  h("connectors_call", ({ id, path: p, method, body }) => connectors.call(id, { path: p, method, body }));

  // ── memory ────────────────────────────────────────────────
  h("memory_list", () => memory.list());
  h("memory_add", (m) => memory.add(m || {}));
  h("memory_update", (m) => memory.update(m || {}));
  h("memory_delete", ({ id }) => memory.remove(id));
  h("memory_for_prompt", ({ project } = {}) => memory.forPrompt({ project }));
  h("default_browser_status", () => defaultBrowserStatus());
  h("default_browser_request", () => {
    // Asked for by the person's own button press. The operating system may show its own prompt.
    for (const p of WEB_PROTOCOLS) app.setAsDefaultProtocolClient(p);
    return defaultBrowserStatus();
  });
  h("default_browser_settings", () => {
    // Windows has a settings page for this. macOS and Linux do not expose a reliable link to it.
    if (process.platform !== "win32") return { opened: false };
    shell.openExternal("ms-settings:defaultapps");
    return { opened: true };
  });
  // Saves a PNG from the built-in browser to a place the person chooses.
  h("save_screenshot", async ({ dataUrl }) => {
    const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ""));
    if (!m) throw new Error("That is not a PNG image.");
    const buf = Buffer.from(m[1], "base64");
    if (buf.length > 25 * 1024 * 1024) throw new Error("That screenshot is too large to save.");
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      defaultPath: path.join(app.getPath("pictures"), "forge-screenshot.png"),
      filters: [{ name: "PNG image", extensions: ["png"] }],
    });
    if (canceled || !filePath) return null;
    fs.writeFileSync(filePath, buf);
    return filePath;
  });
  h("memory_export", async () => {
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      defaultPath: path.join(app.getPath("downloads"), "forge-ai-memory.json"),
    });
    if (canceled || !filePath) return null;
    fs.writeFileSync(filePath, JSON.stringify(memory.exportAll(), null, 2));
    return filePath;
  });
  h("memory_import", async ({ replace } = {}) => {
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      properties: ["openFile"],
      filters: [{ name: "Memory export", extensions: ["json"] }],
    });
    if (canceled || !filePaths[0]) return null;
    return memory.importAll(JSON.parse(fs.readFileSync(filePaths[0], "utf8")), { replace });
  });

  // ── integrations ──────────────────────────────────────────
  h("secret_status", () => ({ available: secrets.available(), providers: secrets.status() }));
  h("secret_clear", ({ provider }) => secrets.set(provider, ""));
  /** Saves a key only after a real call to that provider accepts it. */
  h("secret_connect", async ({ provider, key }) => {
    const value = String(key || "").trim();
    if (!value) throw new Error("paste a key first");
    const result = await research.verify(provider, value);
    secrets.set(provider, value);
    secrets.markVerified(provider, true, result.detail);
    return { connected: true, detail: result.detail };
  });

  // ── web research ──────────────────────────────────────────
  h("research_run", async ({ query, provider }) => {
    const want = provider && provider !== "auto" ? provider : null;
    const px = secrets.get("perplexity");
    const fc = secrets.get("firecrawl");
    const chosen = want ?? (px ? "perplexity" : fc ? "firecrawl" : null);
    // No key saved: answer from open sources instead of failing, and say so in the result.
    if (!chosen) return openWeb.wikipediaSearch(query);
    const key = chosen === "perplexity" ? px : fc;
    if (!key) throw new Error(`${chosen} is not connected.`);
    return chosen === "perplexity"
      ? research.perplexity({ key, query })
      : research.firecrawlSearch({ key, query });
  });
  // Keyless lookups: Wikipedia's public API. No key, and every result carries its source URL.
  /**
   * Saves a search key only after it has answered a real search. A key that is
   * stored and then fails on first use is worse than one that was refused now.
   */
  h("search_key_save", async (a) => {
    const provider = String(a?.provider || "");
    const key = String(a?.key || "").trim();
    if (!search.PROVIDERS[provider] || search.PROVIDERS[provider].needs !== "key") {
      return { ok: false, error: `${provider} does not take a key.` };
    }
    if (!key) return { ok: false, error: "Paste a key first." };
    try {
      const run = await search.search(provider, "forge ai test query", { key });
      secrets.set(provider, key);
      secrets.markVerified(provider, true, `${run.found} result(s) on a test search`);
      return { ok: true, detail: `Working: the test search returned ${run.found} result(s).` };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });

  h("search_key_clear", (a) => { secrets.set(String(a?.provider || ""), null); return { ok: true }; });

  h("search_providers", () => ({
    providers: Object.entries(search.PROVIDERS).map(([id, p]) => ({
      id,
      label: p.label,
      keyless: p.keyless,
      needs: p.needs,
      // Whether it could actually run right now, so the UI never offers a
      // provider that would fail the moment it is used.
      ready: p.needs === null ? true : p.needs === "instance" ? Boolean(settings.searxng_instance) : Boolean(secrets.get(id)),
    })),
    chosen: settings.search_provider || "wikipedia",
    instance: settings.searxng_instance || "",
  }));

  /**
   * One search, with the chosen engine. A failure is returned as a failure —
   * never as an empty success, and never by quietly trying a different engine.
   */
  h("web_search", async (a) => {
    const provider = String(a?.provider || settings.search_provider || "wikipedia");
    try {
      const run = await search.search(provider, String(a?.query || ""), {
        key: secrets.get(provider),
        instance: settings.searxng_instance,
        wikipedia: (q) => openWeb.wikipediaSearch(q),
      });
      return { ok: true, ...run, context: search.asContext(run) };
    } catch (e) {
      return {
        ok: false,
        provider,
        query: String(a?.query || ""),
        results: [],
        found: 0,
        error: e instanceof Error ? e.message : String(e),
        kind: e?.kind || "failed",
      };
    }
  });
  h("web_article", ({ title }) => openWeb.wikipediaSummary(title));
  h("research_scrape", ({ url }) => {
    const key = secrets.get("firecrawl");
    if (!key) throw new Error("Reading a page needs a Firecrawl key, added in Settings → Integrations.");
    if (!/^https?:\/\//.test(String(url))) throw new Error("that is not a web address");
    return research.firecrawlScrape({ key, url });
  });

  // ── updates ───────────────────────────────────────────────
  h("check_update", async (a) => {
    const info = await updater.checkForUpdate(a || {});
    if (translocated()) {
      return {
        ...info,
        installable: false,
        reason:
          "This copy of Forge AI is running from outside your Applications folder, so it can't update itself. Move it to Applications (it replaces any older copy there) and updates will install themselves.",
      };
    }
    return info;
  });
  h("download_update", async ({ info }) => {
    const r = await updater.fetchUpdate(info, (p) => everyone.webContents.send("update://progress", p));
    return r;
  });
  h("apply_update", ({ file }) => updater.applyUpdate({ file }));
  h("reveal_update", ({ file }) => updater.revealUpdate(file));

  // ── publisher avatars ─────────────────────────────────────
  // Shown from Hugging Face at display time; nothing is copied into the app.
  h("publisher_avatar", async ({ author }) => {
    const a = String(author || "").trim();
    if (!/^[\w.-]+$/.test(a)) return { avatar: null };
    for (const url of [
      `https://huggingface.co/api/organizations/${a}/overview`,
      `https://huggingface.co/api/users/${a}/overview`,
    ]) {
      try {
        const d = await getJSON(url);
        const avatar = d && (d.avatarUrl || d.avatar_url || (d.user && d.user.avatarUrl));
        if (typeof avatar === "string" && avatar.startsWith("https://")) return { avatar };
      } catch {
        /* try the next shape, then give up quietly and use the built-in mark */
      }
    }
    return { avatar: null };
  });

  h("open_external", ({ url }) => {
    if (!/^https?:\/\//.test(String(url))) throw new Error("only http(s) links can be opened");
    return shell.openExternal(url);
  });
  h("preview_in_browser", async ({ html, name }) => {
    const dir = path.join(os.tmpdir(), "forge-ai-preview");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, (String(name || "page").replace(/[^a-zA-Z0-9._-]/g, "") || "page") + ".html");
    fs.writeFileSync(file, String(html ?? ""), "utf8");
    await shell.openPath(file);
    return file;
  });
  h("save_text_file", async ({ suggestedName, content }) => {
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      defaultPath: path.join(app.getPath("downloads"), String(suggestedName || "forge-ai.html")),
    });
    if (canceled || !filePath) return null;
    fs.writeFileSync(filePath, String(content ?? ""), "utf8");
    return filePath;
  });
  h("stop_engine", stopEngine);
  h("engine_status", status);
  /**
   * The renderer writing into the same log as the engine.
   *
   * A failure in the app and the engine's own account of the same moment used
   * to live in two places, and only one of them could be copied. A request
   * that fails now leaves its line in engine.log beside the engine's, so one
   * paste shows both sides.
   */
  h("note_failure", ({ text }) => {
    try {
      const line = `${new Date().toISOString()} APP  ${String(text || "").slice(0, 600)}\n`;
      fs.appendFileSync(logFile(), line);
    } catch { /* the log is a convenience, never a dependency */ }
    return true;
  });
  h("engine_log", () => logTail(200));
  h("open_engine_log", () => shell.showItemInFolder(logFile()));
  h("environment", () => ({
    translocated: translocated(),
    app_path: process.platform === "darwin" ? path.resolve(process.execPath, "..", "..", "..") : process.execPath,
    in_applications: process.execPath.startsWith("/Applications/"),
    models_dir: modelsDir(),
    free_disk_bytes: (() => {
      try {
        const s = fs.statfsSync(modelsDir());
        return s.bavail * s.bsize;
      } catch {
        return 0;
      }
    })(),
    total_memory_bytes: os.totalmem(),
  }));
  // ── email ────────────────────────────────────────────────
  // ── people ───────────────────────────────────────────────
  h("contacts_list", (a) => contacts.list({ onlyPending: Boolean(a?.pending_only) }));
  h("contacts_decide", (a) => contacts.decide(String(a?.email || ""), String(a?.fact_id || ""), String(a?.state || "")));
  h("contacts_state", (a) => contacts.state(String(a?.email || ""), String(a?.field || ""), String(a?.value || "")));
  h("contacts_forget", (a) => ({ forgotten: contacts.forget(String(a?.email || "")) }));

  /**
   * Reads the inbox and learns who wrote. Everything found is a suggestion;
   * nothing becomes known without a person saying so.
   */
  h("contacts_scan", async (a) => {
    if (!settings.imap_host) return { ok: false, error: "No incoming mail account is set up, so there is nobody to learn about." };
    try {
      const session = await imap.connect({
        host: settings.imap_host,
        port: Number(settings.imap_port) || 993,
        user: settings.mail_user || settings.mail_from,
        pass: secrets.get("mail") || "",
      });
      try {
        const r = await imap.recent(session, "INBOX", Math.min(Number(a?.count) || 40, 100));
        let people = 0;
        for (const m of r.messages) {
          if (contacts.fromMessage({ from: m.from, date: m.date, subject: m.subject })) people++;
        }
        return { ok: true, read: r.messages.length, people };
      } finally {
        await imap.close(session);
      }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });

  /** Reads one message's signature for things worth asking about. */
  h("contacts_learn_from", async (a) => {
    try {
      const session = await imap.connect({
        host: settings.imap_host,
        port: Number(settings.imap_port) || 993,
        user: settings.mail_user || settings.mail_from,
        pass: secrets.get("mail") || "",
      });
      try {
        const m = await imap.message(session, "INBOX", Number(a?.uid));
        contacts.fromMessage({ from: m.from, date: m.date, subject: m.subject });
        const found = contacts.suggestFromBody(m.from, m.text, `their email "${String(m.subject).slice(0, 60)}"`);
        return { ok: true, suggested: found.length, email: contacts.normalise(m.from) };
      } finally {
        await imap.close(session);
      }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });

  h("mail_providers", () => mail.PROVIDERS);
  /**
   * Who hosts an address. Only the domain is looked up, and only in DNS —
   * the address itself never leaves this computer.
   */
  h("mail_detect", async ({ address }) =>
    mail.detectProvider(address, (domain) => require("node:dns").promises.resolveMx(domain)));

  /** What is actually connected, measured each time it is asked. */
  h("system_status", () => sysStatus.snapshot({
    engine,
    shared: { ...shareStatus(), mesh_enabled: Boolean(settings.share_mesh) },
    settings,
    secrets,
    models: installed(),
    packs: listPacks().length,
    agents: listAgents().length,
    meshAddress,
  }));

  /** Weak points in how Forge AI is set up here. It never changes anything. */
  h("security_audit", () => security.audit({
    settings,
    secrets,
    shared: { ...shareStatus(), mesh_enabled: Boolean(settings.share_mesh) },
    meshAddress,
    engineMissing: () => { try { return missingEngineLibraries(engineDir()); } catch { return []; } },
    version: app.getVersion(),
    latest: settings.last_seen_version || null,
  }));

  /** Opens the mailbox, does one thing, and always closes. */
  async function withMailbox(fn) {
    const host = settings.imap_host;
    if (!host) throw new Error("No incoming mail server is set up. Add one in Settings, under Email.");
    const session = await imap.connect({
      host,
      port: Number(settings.imap_port) || 993,
      user: settings.mail_user || settings.mail_from,
      pass: secrets.get("mail") || "",
    });
    try { return await fn(session); } finally { await imap.close(session); }
  }

  h("mail_check", async () => {
    try {
      const boxes = await withMailbox((s) => imap.listMailboxes(s));
      return { ok: true, mailboxes: boxes.map((b) => b.name) };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e), stage: e?.stage || "read" };
    }
  });

  h("mail_inbox", async (a) => {
    try {
      const r = await withMailbox((s) => imap.recent(s, String(a?.mailbox || "INBOX"), Number(a?.count) || 25));
      return { ok: true, ...r };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e), messages: [], total: 0 };
    }
  });

  h("mail_read", async (a) => {
    try {
      const m = await withMailbox((s) => imap.message(s, String(a?.mailbox || "INBOX"), Number(a?.uid)));
      return { ok: true, ...m };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });

  h("mail_status", () => ({
    configured: Boolean(settings.mail_host && settings.mail_from),
    host: settings.mail_host || "",
    port: Number(settings.mail_port) || 587,
    secure: Boolean(settings.mail_secure),
    user: settings.mail_user || "",
    from: settings.mail_from || "",
    has_password: Boolean(secrets.get("mail")),
    provider: settings.mail_provider || "other",
    imap_host: settings.imap_host || "",
    imap_port: Number(settings.imap_port) || 993,
    can_read: Boolean(settings.imap_host && secrets.get("mail")),
  }));

  h("mail_save", (a) => {
    settings = {
      ...settings,
      mail_host: String(a?.host || "").trim(),
      mail_port: Number(a?.port) > 0 ? Number(a.port) : 587,
      mail_secure: Boolean(a?.secure),
      mail_user: String(a?.user || "").trim(),
      mail_from: String(a?.from || "").trim(),
      mail_provider: String(a?.provider || settings.mail_provider || "other"),
      imap_host: String(a?.imap_host || "").trim(),
      imap_port: Number(a?.imap_port) > 0 ? Number(a.imap_port) : 993,
    };
    saveSettings(settings);
    if (typeof a?.password === "string" && a.password) secrets.set("mail", a.password);
    return { ok: true };
  });

  /** Builds the message and says what would be sent. Nothing leaves here. */
  h("mail_preview", (a) => {
    try {
      const m = mail.buildMessage({
        from: settings.mail_from,
        to: a?.to,
        cc: a?.cc,
        subject: a?.subject,
        text: a?.text,
      });
      return { ok: true, envelope: m.envelope, headers: m.data.split("\r\n\r\n")[0] };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });

  /**
   * Sends one message. `approved` must be true, and it can only be true
   * because a person pressed the button: the model cannot set it, since it
   * never reaches this handler. A failure is never reported as a send.
   */
  h("mail_send", async (a) => {
    if (a?.approved !== true) return { ok: false, error: "A message is only sent when you approve it." };
    if (!settings.mail_host || !settings.mail_from) {
      return { ok: false, error: "No outgoing mail account is set up. Add one in Settings, under Email." };
    }
    try {
      const message = mail.buildMessage({
        from: settings.mail_from,
        to: a?.to,
        cc: a?.cc,
        subject: a?.subject,
        text: a?.text,
      });
      const r = await mail.sendMail({
        host: settings.mail_host,
        port: Number(settings.mail_port) || 587,
        secure: Boolean(settings.mail_secure),
        user: settings.mail_user || "",
        pass: secrets.get("mail") || "",
        message,
      });
      return { ok: true, recipients: r.recipients, response: r.response };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e), stage: e?.stage || "send" };
    }
  });

  // ── documents and websites ───────────────────────────────
  /**
   * Writes a real file of the kind asked for. The person always chooses where
   * it goes, so nothing is ever written somewhere they did not pick.
   */
  h("save_document", async (a) => {
    const kind = String(a?.kind || "md").toLowerCase();
    const title = String(a?.title || "Document").slice(0, 120);
    const text = String(a?.text || "");
    const safe = title.replace(/[^\w .-]+/g, "_").trim() || "Document";
    const exts = { pdf: "pdf", docx: "docx", md: "md", txt: "txt", csv: "csv", html: "html" };
    const ext = exts[kind];
    if (!ext) return { ok: false, error: `Forge AI cannot write a ${kind} file.` };

    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      defaultPath: path.join(app.getPath("downloads"), `${safe}.${ext}`),
      filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
    });
    if (canceled || !filePath) return { ok: false, cancelled: true };

    try {
      const blocks = documents.blocksFromMarkdown(text);
      if (kind === "md" || kind === "txt") {
        fs.writeFileSync(filePath, kind === "md" ? text : blocks.map((b) => b.text).join("\n"), "utf8");
      } else if (kind === "csv") {
        // Rows come as JSON when the caller has them; otherwise each line is a row.
        let rows;
        try { rows = JSON.parse(text); } catch { rows = null; }
        if (!Array.isArray(rows)) rows = text.split(/\r?\n/).filter(Boolean).map((l) => l.split(","));
        fs.writeFileSync(filePath, documents.csv(rows), "utf8");
      } else if (kind === "html") {
        fs.writeFileSync(filePath, documents.htmlDocument(title, blocks), "utf8");
      } else if (kind === "docx") {
        fs.writeFileSync(filePath, documents.docx(blocks));
      } else if (kind === "pdf") {
        const pdf = await renderPdf(documents.htmlDocument(title, blocks));
        fs.writeFileSync(filePath, pdf);
      }
      const bytes = fs.statSync(filePath).size;
      if (!bytes) { fs.rmSync(filePath, { force: true }); return { ok: false, error: "The file came out empty, so it was not kept." }; }
      return { ok: true, path: filePath, bytes };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });

  /** Finds the pages in a reply. One parser, in one place, for the whole app. */
  h("site_parse", (a) => {
    const files = website.parseSite(String(a?.text || ""));
    const report = website.validateSite(files);
    return { files, report, summary: website.describe(report) };
  });

  /** Shows a whole site in the preview frame, with its internal links working. */
  h("site_preview", (a) => {
    const files = a?.files && typeof a.files === "object" ? a.files : {};
    const report = website.validateSite(files);
    const { id, url, files: served } = preview.registerSite(files);
    return { id, url, served, report, summary: website.describe(report) };
  });

  h("site_export", async (a) => {
    const files = a?.files && typeof a.files === "object" ? a.files : {};
    if (!Object.keys(files).length) return { ok: false, error: "There are no files to export." };
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      defaultPath: path.join(app.getPath("downloads"), `${String(a?.name || "website").replace(/[^\w .-]+/g, "_")}.zip`),
      filters: [{ name: "ZIP", extensions: ["zip"] }],
    });
    if (canceled || !filePath) return { ok: false, cancelled: true };
    try {
      fs.writeFileSync(filePath, website.siteZip(files));
      return { ok: true, path: filePath, bytes: fs.statSync(filePath).size, files: Object.keys(files).length };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });

  /** Reads a page for the chat, when the model asks to look one up. */
  h("read_url", async (a) => {
    try {
      const r = await fetchReadable(String(a?.url || ""));
      return { ok: true, url: r.url, text: r.text };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });

  // ── agents ───────────────────────────────────────────────
  h("agent_tools", () => agents.TOOLS);
  h("agent_list", () => listAgents());
  /** Creates the built-in assistant over a model that is installed here. */
  h("agent_create_forge", (a) => {
    const list = installed();
    const file = String(a?.model_file || "") || (list[0]?.file_name ?? "");
    if (!file) throw new Error("No model is installed yet, so there is nothing to build the assistant on.");
    // The label comes from the model's own tensor shapes when they could be
    // read; only then does the name carry a size.
    const label = list.find((m) => m.file_name === file)?.meta?.parameters_label || "";
    return writeAgent(agents.forgeAssistant(file, label));
  });
  h("agent_save", (a) => writeAgent(agents.validateAgent(a?.agent || a)));
  h("agent_duplicate", (a) => writeAgent(agents.duplicateAgent(readAgent(String(a?.id || "")), listAgents())));
  h("agent_icons", () => agents.ICONS);
  h("agent_delete", (a) => {
    const f = agentPath(String(a?.id || ""));
    if (f && fs.existsSync(f)) fs.rmSync(f);
    return { deleted: true };
  });
  h("agent_prompt", (a) => ({ system: agents.systemPromptFor(readAgent(String(a?.id || ""))) }));
  h("agent_advice", (a) => agents.advice({ usableBytes: Number(a?.usable_bytes) || 0, modelBytes: Number(a?.model_bytes) || 0 }));
  h("agent_export", async (a) => {
    const agent = readAgent(String(a?.id || ""));
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      defaultPath: path.join(app.getPath("downloads"), `${agent.name.replace(/[^\w .-]+/g, "_")}.forgeagent.json`),
      filters: [{ name: "Forge AI agent", extensions: ["json"] }],
    });
    if (canceled || !filePath) return { cancelled: true };
    fs.writeFileSync(filePath, agents.exportAgent(agent), "utf8");
    return { saved: filePath };
  });
  h("agent_import", async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(win, { properties: ["openFile"], filters: [{ name: "Forge AI agent", extensions: ["json"] }] });
    if (canceled || !filePaths?.[0]) return { cancelled: true };
    return writeAgent(agents.importAgent(fs.readFileSync(filePaths[0], "utf8")));
  });

  /**
   * Runs one tool for an agent. Every call is checked here against what that
   * agent was granted — the renderer's opinion is never taken, and neither is
   * the model's. `approved` only covers a call this same check says needs it.
   */
  h("agent_act", async (a) => {
    const agent = readAgent(String(a?.id || ""));
    const tool = String(a?.tool || "");
    const input = String(a?.input || "");
    const verdict = agents.decide(agent, tool);
    if (!verdict.allow) {
      agentLog.record({ agent_id: agent.id, agent_name: agent.name, kind: "tool", tool, input, ok: false, detail: verdict.reason });
      return { ok: false, refused: true, error: verdict.reason };
    }
    if (verdict.approval && a?.approved !== true) {
      agentLog.record({ agent_id: agent.id, agent_name: agent.name, kind: "approval", tool, input });
      return { ok: false, needs_approval: true, error: verdict.reason };
    }

    const note = (ok, detail) =>
      agentLog.record({ agent_id: agent.id, agent_name: agent.name, kind: "tool", tool, input, ok, detail });

    // Wrapped so every outcome is recorded once, at one place. Recording at
    // each return meant only the failures were being logged, which would have
    // drawn an activity map where nothing ever succeeded.
    const run = async () => {
      if (tool === "web_search") {
        // The same engine the person chose, and the same honest failure.
        const run = await search.search(settings.search_provider || "wikipedia", input, {
          key: secrets.get(settings.search_provider || ""),
          instance: settings.searxng_instance,
          wikipedia: (q) => openWeb.wikipediaSearch(q),
        });
        return { ok: true, result: search.asContext(run), sources: run.results };
      }
      if (tool === "read_page") {
        // fetchReadable refuses local addresses, so an agent cannot be steered
        // into reading something on this machine's own network.
        const r = await fetchReadable(input);
        return { ok: true, result: r.text || "That page had no readable text." };
      }
      if (tool === "knowledge") {
        // An agent reads the packs it was given. With none chosen it falls back
        // to whatever is switched on globally, so an agent set up before packs
        // existed still works.
        const active = (Array.isArray(agent.packs) && agent.packs.length) ? agent.packs : (settings.knowledge_active || []);
        const parts = [];
        for (const id of active) {
          try { const t = knowledge.contextFor(readPack(id), input, 4); if (t) parts.push(t); } catch { /* skip an unreadable pack */ }
        }
        return { ok: true, result: parts.join("\n\n---\n\n") || "Nothing in your packs matched." };
      }
      if (tool === "create_reminder") {
        const when = require("./when.cjs").parseWhen(input);
        if (!when?.at) return { ok: false, error: "I could not work out a time from that." };
        const r = reminders.create({ text: input, at: when.at, repeat: when.repeat || null });
        return { ok: true, result: `Reminder set: ${r.text} at ${new Date(r.at).toLocaleString()}` };
      }
      if (tool === "read_email") {
        if (!settings.imap_host) return { ok: false, error: "No incoming mail account is set up, so there is nothing to read. Add one in Settings, under Email." };
        const session = await imap.connect({
          host: settings.imap_host,
          port: Number(settings.imap_port) || 993,
          user: settings.mail_user || settings.mail_from,
          pass: secrets.get("mail") || "",
        });
        try {
          // A number means one message; anything else lists what is recent.
          const uid = Number(String(input).trim());
          if (Number.isFinite(uid) && uid > 0) {
            const m = await imap.message(session, "INBOX", uid);
            return { ok: true, result: `From: ${m.from}\nDate: ${m.date}\nSubject: ${m.subject}\n\n${m.text}` };
          }
          const r = await imap.recent(session, "INBOX", 20);
          if (!r.messages.length) return { ok: true, result: "The inbox is empty." };
          return {
            ok: true,
            result: r.messages
              .map((m) => `[${m.uid}]${m.unread ? " UNREAD" : ""} ${m.from} — ${m.subject} (${m.date})`)
              .join("\n") + "\n\nAsk for one by its number in brackets to read it.",
          };
        } finally {
          await imap.close(session);
        }
      }
      if (tool === "draft_email") {
        // Drafting changes nothing, so it runs freely; the draft comes back for
        // a person to read, and sending is a separate permission.
        return { ok: true, result: `Draft ready. It has not been sent.\n\n${input}` };
      }
      if (tool === "send_email") {
        if (!settings.mail_host || !settings.mail_from) {
          return { ok: false, error: "No outgoing mail account is set up, so nothing can be sent. Add one in Settings, under Email." };
        }
        // The lines are the draft: To, Subject, blank, body.
        const lines = String(input).split(/\r?\n/);
        const to = (lines.find((l) => /^to:/i.test(l)) || "").replace(/^to:/i, "").trim();
        const subject = (lines.find((l) => /^subject:/i.test(l)) || "").replace(/^subject:/i, "").trim();
        const at = lines.findIndex((l) => l.trim() === "");
        const body = at >= 0 ? lines.slice(at + 1).join("\n") : "";
        if (!to || !body.trim()) return { ok: false, error: "That draft has no recipient or no message, so nothing was sent." };
        try {
          const message = mail.buildMessage({ from: settings.mail_from, to, subject, text: body });
          const r = await mail.sendMail({
            host: settings.mail_host,
            port: Number(settings.mail_port) || 587,
            secure: Boolean(settings.mail_secure),
            user: settings.mail_user || "",
            pass: secrets.get("mail") || "",
            message,
          });
          return { ok: true, result: `Sent to ${r.recipients} recipient(s). Server said: ${r.response}` };
        } catch (e) {
          return { ok: false, error: e instanceof Error ? e.message : String(e) };
        }
      }
      if (tool === "write_memory") {
        const m = memory.add({ text: input, scope: "personal" });
        return { ok: true, result: `Saved to memory: ${m.text}` };
      }
      if (tool === "read_files") {
        const { canceled, filePaths } = await dialog.showOpenDialog(win, { properties: ["openFile", "multiSelections"] });
        if (canceled || !filePaths?.length) return { ok: false, error: "No files were chosen." };
        const out = [];
        for (const f of filePaths) {
          try { const r = await readAttachment(f); out.push(`--- ${path.basename(f)} ---\n${String(r?.text || "").slice(0, 8000)}`); }
          catch (e) { out.push(`--- ${path.basename(f)} --- could not be read: ${e instanceof Error ? e.message : String(e)}`); }
        }
        return { ok: true, result: out.join("\n\n") };
      }
      if (tool === "write_file") {
        const { canceled, filePath } = await dialog.showSaveDialog(win, { defaultPath: path.join(app.getPath("downloads"), "forge-agent-output.txt") });
        if (canceled || !filePath) return { ok: false, error: "No file was chosen, so nothing was written." };
        fs.writeFileSync(filePath, input, "utf8");
        return { ok: true, result: `Written to ${filePath}` };
      }
      return { ok: false, error: `There is no tool called "${tool}".` };
    };

    try {
      const r = await run();
      note(Boolean(r.ok), r.ok ? String(r.result ?? "").slice(0, 120) : String(r.error ?? ""));
      return r;
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      note(false, why);
      return { ok: false, error: why };
    }
  });

  h("agent_event", (a) => agentLog.record({
    agent_id: String(a?.id || ""),
    agent_name: String(a?.name || ""),
    kind: String(a?.kind || "started"),
    detail: String(a?.detail || ""),
  }));

  h("agent_activity", () => ({
    ...agentLog.summary(listAgents()),
    recent: agentLog.recent(60),
  }));

  h("agent_activity_clear", () => { agentLog.clear(); return { cleared: true }; });

  // ── knowledge packs ──────────────────────────────────────
  h("knowledge_list", () => listPacks().map(packSummary));
  h("knowledge_create", (a) => {
    const pack = knowledge.emptyPack(a?.name, a?.description);
    writePack(pack);
    return packSummary(pack);
  });
  h("knowledge_delete", (a) => {
    const f = packPath(String(a?.id || ""));
    if (f && fs.existsSync(f)) fs.rmSync(f);
    settings = { ...settings, knowledge_active: (settings.knowledge_active || []).filter((x) => x !== a?.id) };
    saveSettings(settings);
    return { deleted: true };
  });
  h("knowledge_add_text", (a) => {
    const pack = readPack(String(a?.id || ""));
    const next = knowledge.addDocument(pack, { name: a?.name || "Pasted text", text: String(a?.text || ""), source: "typed" });
    writePack(next);
    return packSummary(next);
  });
  h("knowledge_add_files", async (a) => {
    const pack = readPack(String(a?.id || ""));
    const { canceled, filePaths } = await dialog.showOpenDialog(win, { properties: ["openFile", "multiSelections"] });
    if (canceled || !filePaths?.length) return { cancelled: true, pack: packSummary(pack) };
    let next = pack;
    const failed = [];
    for (const f of filePaths) {
      try {
        const read = await readAttachment(f);
        if (!read?.text?.trim()) { failed.push(`${path.basename(f)} (nothing readable in it)`); continue; }
        next = knowledge.addDocument(next, { name: path.basename(f), text: read.text, source: f });
      } catch (e) {
        failed.push(`${path.basename(f)} (${e instanceof Error ? e.message : String(e)})`);
      }
    }
    writePack(next);
    return { pack: packSummary(next), failed };
  });
  h("knowledge_remove_doc", (a) => {
    const next = knowledge.removeDocument(readPack(String(a?.id || "")), String(a?.doc_id || ""));
    writePack(next);
    return packSummary(next);
  });
  h("knowledge_export", async (a) => {
    const pack = readPack(String(a?.id || ""));
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      defaultPath: path.join(app.getPath("downloads"), `${pack.name.replace(/[^\w .-]+/g, "_")}.forgepack.json`),
      filters: [{ name: "Forge AI knowledge pack", extensions: ["json"] }],
    });
    if (canceled || !filePath) return { cancelled: true };
    fs.writeFileSync(filePath, knowledge.exportPack(pack), "utf8");
    return { saved: filePath };
  });
  h("knowledge_import", async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      properties: ["openFile"],
      filters: [{ name: "Forge AI knowledge pack", extensions: ["json"] }],
    });
    if (canceled || !filePaths?.[0]) return { cancelled: true };
    // Someone else's file: knowledge.importPack validates every field.
    const pack = knowledge.importPack(fs.readFileSync(filePaths[0], "utf8"));
    writePack(pack);
    return { pack: packSummary(pack) };
  });
  h("knowledge_search", (a) => {
    const id = String(a?.id || "");
    return knowledge.search(readPack(id), String(a?.query || ""), Number(a?.k) || 5);
  });
  /** The passages from every switched-on pack that match this question. */
  h("knowledge_context", (a) => {
    const active = settings.knowledge_active || [];
    if (!active.length) return { text: "", packs: [] };
    const used = [];
    const parts = [];
    for (const id of active) {
      try {
        const pack = readPack(id);
        const text = knowledge.contextFor(pack, String(a?.query || ""), Number(a?.k) || 4);
        if (text) { parts.push(text); used.push(pack.name); }
      } catch { /* a pack that will not read must not break the chat */ }
    }
    return { text: parts.join("\n\n---\n\n"), packs: used };
  });

  // ── sharing this machine's models ────────────────────────
  h("share_status", () => shareStatus());
  h("share_set", async (a) => {
    const next = {
      ...settings,
      share_enabled: Boolean(a?.enabled),
      share_port: Number(a?.port) > 0 ? Number(a.port) : settings.share_port,
      share_mesh: Boolean(a?.mesh),
    };
    // A token is made the first time sharing is switched on, never before.
    if (next.share_enabled && !next.share_token) next.share_token = share.newToken();
    settings = next;
    saveSettings(settings);
    await restartShare();
    return shareStatus();
  });
  h("share_new_token", async () => {
    settings = { ...settings, share_token: share.newToken() };
    saveSettings(settings);
    await restartShare();
    return shareStatus();
  });

  // ── one model across more than one computer ───────────
  //
  // Two halves that can be used in either direction: peers this machine
  // borrows, and a worker this machine lends. Nothing here contacts anything
  // until it is asked to.
  const clusterState = async (check = false) => {
    const peers = (settings.cluster_peers || []).map((t) => cluster.parsePeer(t)).filter(Boolean);
    const rows = check
      ? await cluster.reachAll(peers)
      : peers.map((p) => ({ ...p, label: cluster.peerLabel(p), ok: null }));
    return {
      available: fs.existsSync(rpcWorkerBin()),
      enabled: Boolean(settings.cluster_enabled),
      peers: rows,
      using: clusterUsing,
      engine_running: Boolean(engine.proc),
      worker: {
        running: Boolean(workerProc),
        host: settings.worker_host,
        port: Number(settings.worker_port) || cluster.DEFAULT_PORT,
        log: workerLog.slice(-12),
      },
      addresses: cluster.localAddresses(),
    };
  };

  h("cluster_status", ({ check } = {}) => clusterState(Boolean(check)));

  h("cluster_set", async (a) => {
    const list = Array.isArray(a?.peers) ? a.peers : settings.cluster_peers;
    // Kept as text exactly as it parses, so a typo is refused here rather
    // than at the moment somebody is waiting for an answer.
    const clean = [];
    for (const entry of list || []) {
      const p = cluster.parsePeer(entry);
      if (!p) return { ok: false, why: `"${entry}" is not an address. Write it as a name or address, optionally with a port: studio.local:50052` };
      const label = cluster.peerLabel(p);
      if (!clean.includes(label)) clean.push(label);
    }
    settings = { ...settings, cluster_peers: clean, cluster_enabled: a?.enabled === undefined ? settings.cluster_enabled : Boolean(a.enabled) };
    saveSettings(settings);
    return { ok: true, ...(await clusterState(false)) };
  });

  h("cluster_check", () => clusterState(true));

  h("worker_set", async (a) => {
    const want = Boolean(a?.enabled);
    if (workerProc) {
      try { workerProc.kill(); } catch { /* already gone */ }
      workerProc = null;
    }
    if (!want) {
      settings = { ...settings, worker_enabled: false };
      saveSettings(settings);
      return { ok: true, ...(await clusterState(false)) };
    }
    if (!fs.existsSync(rpcWorkerBin())) {
      return { ok: false, why: "This copy of Forge AI has no worker in it. Re-download the app." };
    }
    const host = String(a?.host || settings.worker_host || "127.0.0.1");
    const port = Number(a?.port) > 0 ? Number(a.port) : Number(settings.worker_port) || cluster.DEFAULT_PORT;
    try {
      workerLog.length = 0;
      workerProc = cluster.startWorker({
        bin: rpcWorkerBin(),
        host,
        port,
        allowPublic: a?.allowPublic === true,
        cwd: engineDir(),
        env: { ...process.env, PATH: engineDir() + path.delimiter + process.env.PATH },
        onLine: (line) => { workerLog.push(line); if (workerLog.length > 200) workerLog.shift(); },
      });
      workerProc.on("exit", (code) => {
        workerLog.push(`the worker stopped (${code})`);
        workerProc = null;
      });
    } catch (e) {
      workerProc = null;
      return { ok: false, why: e.message };
    }
    settings = { ...settings, worker_enabled: true, worker_host: host, worker_port: port };
    saveSettings(settings);
    return { ok: true, ...(await clusterState(false)) };
  });

  // ── the shell ─────────────────────────────────────────
  //
  // Nothing here runs a command that the person has not pressed Run on. The
  // assistant can put a command on screen; it cannot execute one. See the
  // rules at the top of electron/terminal.cjs.
  const shellState = () => ({
    open: Boolean(shellSession && !shellSession.closed),
    cwd: shellSession ? shellSession.cwd : terminal.defaultCwd(),
    platform: process.platform,
  });

  h("shell_status", () => shellState());

  h("shell_open", ({ cwd } = {}) => {
    if (shellSession && !shellSession.closed) return { ok: true, ...shellState() };
    let where = cwd ? String(cwd) : terminal.defaultCwd();
    if (!fs.existsSync(where) || !fs.statSync(where).isDirectory()) {
      return { ok: false, why: `${where} is not a folder on this computer.` };
    }
    shellSession = new terminal.Session({
      cwd: where,
      env: process.env,
      onData: (chunk) => { try { everyone.webContents.send("shell://data", { chunk }); } catch { /* window gone */ } },
    });
    return { ok: true, ...shellState() };
  });

  h("shell_run", async ({ command }) => {
    // Checked here and not only in the interface: this is the handler
    // anything on the page could reach, so the refusal has to live at the
    // door rather than in front of it.
    const why = terminal.refuse(command);
    if (why) return { ok: false, refused: true, why };
    if (!shellSession || shellSession.closed) return { ok: false, why: "The shell is not open." };
    const r = await shellSession.run(String(command));
    return { ...r, ...shellState() };
  });

  h("shell_interrupt", () => ({ ok: Boolean(shellSession && shellSession.interrupt()) }));

  h("shell_close", () => {
    if (shellSession) shellSession.stop();
    shellSession = null;
    return { ok: true, ...shellState() };
  });

  /** Says whether a command would be refused, without running it. */
  h("shell_check", ({ command }) => {
    const why = terminal.refuse(command);
    return { allowed: !why, why: why || null };
  });

  h("shell_pick_folder", async () => {
    const r = await dialog.showOpenDialog(win, { properties: ["openDirectory"], title: "Where should the shell run?" });
    if (r.canceled || !r.filePaths[0]) return { ok: false };
    return { ok: true, cwd: r.filePaths[0] };
  });

  // ── making a model from one you already have ──────────
  const shopEnv = () => ({ ...process.env, PATH: engineDir() + path.delimiter + process.env.PATH });
  const shopState = () => ({
    formats: workshop.FORMATS,
    can_shrink: fs.existsSync(exe("llama-quantize")),
    can_combine: fs.existsSync(exe("llama-export-lora")),
    // Why not, when not. A disabled button with no explanation is the same
    // as a broken one: llama.cpp does not publish llama-export-lora for
    // Windows, so on Windows this will never be there however many times
    // somebody re-downloads the app.
    why_no_combine: fs.existsSync(exe("llama-export-lora"))
      ? null
      : process.platform === "win32"
        ? "The tool that does this is not published for Windows by the engine's authors, so Forge AI cannot ship it. It works on macOS."
        : "This copy of Forge AI was built without that tool. Re-download the app.",
    job: shopJob
      ? { kind: shopJob.kind, out: shopJob.out, started: shopJob.started, log: shopJob.log.slice(-14) }
      : null,
  });

  h("workshop_status", () => shopState());
  h("workshop_suggest", ({ source, format }) => workshop.suggestName(String(source || ""), String(format || "Q4_K_M")));

  const begin = (kind, plan, bin, argsFor) => {
    if (shopJob) return { ok: false, why: "One job at a time. Wait for the current one, or stop it." };
    if (!plan.ok) return plan;
    if (!fs.existsSync(bin)) return { ok: false, why: `This copy of Forge AI has no ${path.basename(bin)} in it. Re-download the app.` };
    const control = new AbortController();
    shopJob = { kind, out: plan.out, started: Date.now(), log: [], control };
    const job = shopJob;
    // Deliberately not awaited: these take minutes, and the window must stay
    // answerable while one runs. Progress is read with workshop_status.
    void workshop
      .finishInto({
        dest: plan.dest,
        run: (part) =>
          workshop.runTool({
            bin,
            args: argsFor(part),
            cwd: engineDir(),
            env: shopEnv(),
            signal: control.signal,
            onLine: (line) => { job.log.push(line); if (job.log.length > 400) job.log.shift(); },
          }),
      })
      .then((r) => {
        job.log.push(r.ok ? `Finished: ${r.file}` : `Did not finish: ${r.why}`);
        job.done = r;
      })
      .finally(() => {
        // Kept briefly so the last lines can be read, then cleared.
        setTimeout(() => { if (shopJob === job) shopJob = null; }, 20_000);
      });
    return { ok: true, ...shopState() };
  };

  h("workshop_shrink", ({ source, format, name }) =>
    begin(
      "shrink",
      workshop.planShrink({ dir: modelsDir(), source, format, outName: name }),
      exe("llama-quantize"),
      // The source is read, never written: the output path is the second
      // argument and llama-quantize creates it.
      (part) => [path.join(modelsDir(), safeName(String(source))), part, String(format)],
    ),
  );

  h("workshop_combine", ({ source, adapter, name }) =>
    begin(
      "combine",
      workshop.planCombine({ dir: modelsDir(), source, adapter, outName: name }),
      exe("llama-export-lora"),
      (part) => ["-m", path.join(modelsDir(), safeName(String(source))), "-o", part, "--lora", String(adapter)],
    ),
  );

  h("workshop_stop", () => {
    if (!shopJob) return { ok: true, ...shopState() };
    try { shopJob.control.abort(); } catch { /* already finished */ }
    return { ok: true, ...shopState() };
  });

  // ── how fast this machine actually is ────────────────
  //
  // Measured once on the model that is loaded, and kept only while that is
  // still the model and the settings are still the settings. Every
  // reference speed in the catalogue is a placeholder, and a figure from
  // somebody else's computer would say nothing about this one.
  const speedFile = () => path.join(root(), "speed.json");
  h("speed_get", () => {
    const record = benchmark.load(speedFile());
    const here = { model_file: engine.model_file, tier: hardware().tier };
    return benchmark.stillValid(record, here)
      ? { ...record, valid: true, describe: benchmark.describe(record.tok_s) }
      : { valid: false, describe: benchmark.describe(0), for_model: record.model_file ?? null };
  });
  h("speed_measure", async () => {
    if (!engine.proc) return { ok: false, why: "Nothing is loaded to measure. Start a model first." };
    const r = await benchmark.measure({ baseUrl: `http://127.0.0.1:${engine.port}`, apiKey: engineKey });
    if (!r.ok) return r;
    const record = {
      tok_s: r.tok_s,
      counted: r.counted,
      model_file: engine.model_file,
      tier: hardware().tier,
      at: Date.now(),
    };
    benchmark.save(speedFile(), record);
    return { ok: true, ...record, valid: true, describe: benchmark.describe(r.tok_s) };
  });

  h("tiers", () => ({
    tiers: hardware_.TIERS,
    machine: hardware(),
  }));
  h("set_tier", ({ tier }) => {
    const id = tier ? String(tier) : null;
    if (id && !hardware_.tierById(id)) throw new Error(`There is no ${id} tier.`);
    settings = { ...settings, tier_override: id };
    saveSettings(settings);
    return hardware();
  });

  h("link_readiness", () => {
    let addr = null;
    for (const list of Object.values(os.networkInterfaces())) for (const i of list || []) {
      if (i.family === "IPv4") { const [a, b] = i.address.split(".").map(Number); if (a === 100 && b >= 64 && b <= 127) addr = i.address; }
    }
    return {
      mesh_interface_detected: !!addr,
      mesh_address: addr,
      distributed_inference_enabled: Boolean(settings.cluster_enabled && (settings.cluster_peers || []).length),
      explanation: settings.cluster_enabled && (settings.cluster_peers || []).length
        ? `Splitting a model across computers is switched on, with ${(settings.cluster_peers || []).length} other machine(s) listed. Each is checked when a model starts, and only the ones that answer are used.`
        : addr
          ? "A private mesh address was found on this machine. Splitting a model across computers is available and switched off, so every model runs here."
          : "Splitting a model across computers is available and switched off, so every model runs here.",
    };
  });
}

// ── default browser and incoming links ─────────────────────
// Forge AI asks the operating system to register it for web links only when the person
// presses the button in Settings. It never changes the setting on its own.
const WEB_PROTOCOLS = ["https", "http"];
const defaultBrowserStatus = () => ({
  is_default: WEB_PROTOCOLS.every((p) => app.isDefaultProtocolClient(p)),
  platform: process.platform,
});
// Links that arrive from outside (another app, or the OS) open in the built-in browser.
const pendingLinks = [];
function openLink(url) {
  try { openWeb.checkPageUrl(url); } catch { return; }
  const w = win && !win.isDestroyed() ? win : null;
  if (!w || !w.webContents || w.webContents.isLoading()) { pendingLinks.push(url); return; }
  w.webContents.send("browser://open", { url });
}
const linkFrom = (argv) => (Array.isArray(argv) ? argv.find((a) => /^https?:\/\//i.test(String(a))) : null);
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", (_event, argv) => {
    // A second launch while serving from the menu bar opens the window.
    if (app.isReady()) openWindow();
    const link = linkFrom(argv);
    if (link) openLink(link);
  });
}
app.on("open-url", (event, url) => { event.preventDefault(); openLink(url); });

let windowCount = 0;
function createWindow({ fresh = false } = {}) {
  // A new window opens on the screen the pointer is on, so it can be dragged to another desktop from there.
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const { workAreaSize, workArea } = display;
  const width = Math.min(1280, Math.round(workAreaSize.width * 0.9));
  const height = Math.min(840, Math.round(workAreaSize.height * 0.9));
  // Later windows step down and across, so they are not exactly on top of the first.
  const step = (windows.size % 6) * 28;
  const win = new BrowserWindow({
    width, height, minWidth: 820, minHeight: 560,
    x: workArea.x + Math.round((workArea.width - width) / 2) + step,
    y: workArea.y + Math.round((workArea.height - height) / 2) + step,
    show: false,
    title: "Forge AI", backgroundColor: "#f6f5f3",
    webPreferences: { preload: path.join(__dirname, "preload.cjs"), contextIsolation: true, nodeIntegration: false, sandbox: true, webviewTag: true },
  });
  win.once("ready-to-show", () => win.show());
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\//.test(url)) shell.openExternal(url); return { action: "deny" }; });
  windowCount += 1;
  // Every window after the first starts on a new chat, rather than on the one already open elsewhere.
  win.loadFile(path.join(__dirname, "..", "dist", "index.html"), { query: { window: String(windowCount), fresh: fresh ? "1" : "0" } });
  windows.add(win);
  win.on("focus", () => { setWin(win); });
  win.on("closed", () => {
    windows.delete(win);
    if (getWin() === win) setWin([...windows][0] || null);
  });
  // Links received before the page was ready are delivered once it has loaded.
  win.webContents.once("did-finish-load", () => {
    for (const url of pendingLinks.splice(0)) win.webContents.send("browser://open", { url });
  });
  const firstLink = linkFrom(process.argv);
  if (firstLink) pendingLinks.push(firstLink);
  return win;
}

// The built-in browser runs web pages in <webview> guests. Each guest is locked down before
// it loads: no preload script, no Node, sandboxed, a separate storage partition, https only,
// and no popups. A page cannot change these settings from its own code.
app.on("web-contents-created", (_event, contents) => {
  if (contents.getType() !== "webview") return;
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  const onlyPublicHttps = (event, url) => {
    try { openWeb.checkPageUrl(url); } catch { event.preventDefault(); }
  };
  contents.on("will-navigate", onlyPublicHttps);
  contents.on("will-redirect", onlyPublicHttps);
});
app.on("web-contents-created", (_event, contents) => {
  if (!contents || contents.getType() !== "window") return;
  contents.on("will-attach-webview", (event, webPreferences, params) => {
    // Strip anything the renderer asked for, and enforce the guest settings.
    delete webPreferences.preload;
    delete webPreferences.preloadURL;
    webPreferences.nodeIntegration = false;
    webPreferences.nodeIntegrationInSubFrames = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
    webPreferences.webSecurity = true;
    webPreferences.allowRunningInsecureContent = false;
    webPreferences.partition = "persist:forge-browser";
    try { openWeb.checkPageUrl(params.src || ""); } catch { event.preventDefault(); }
  });
});

/** Another Forge AI window, its own chat and view, to put on another screen or desktop. */
function newWindow() {
  if (process.platform === "darwin") app.dock?.show();
  const w = createWindow({ fresh: true });
  setWin(w);
  return w;
}

function setAppMenu() {
  const mac = process.platform === "darwin";
  const template = [
    ...(mac ? [{ role: "appMenu" }] : []),
    {
      label: "File",
      submenu: [
        { label: "New Window", accelerator: "CmdOrCtrl+Shift+N", click: () => newWindow() },
        { label: "Use a Setup File…", click: () => openWindow()?.webContents.send("nav://people", null) },
        { label: "Set Up Someone…", click: () => openWindow()?.webContents.send("nav://people", null) },
        { type: "separator" },
        mac ? { role: "close" } : { role: "quit" },
      ],
    },
    { role: "editMenu" },
    { role: "viewMenu" },
    { role: "windowMenu" },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/**
 * Opened from anywhere but Applications (Downloads, a zip, the disk image), a Mac
 * app runs from a read-only copy, cannot update itself, and leaves a second
 * "Forge AI" behind once a copy is put in Applications as well. So the first
 * thing it does there is offer to move itself, replacing any older copy.
 */
async function offerMoveToApplications() {
  if (process.platform !== "darwin" || !app.isPackaged) return;
  try { if (app.isInApplicationsFolder()) return; } catch { return; }
  if (settings.skip_move_prompt) return;
  const choice = await welcomeWindow();
  if (!choice.move) {
    if (choice.never) {
      settings = { ...settings, skip_move_prompt: true };
      saveSettings(settings);
      everyone.webContents.send("settings://changed", settings);
    }
    return;
  }
  moveToApplications();
}
/**
 * The welcome window: the orb is dragged into Applications (or the button
 * pressed) and Forge AI moves itself there. Resolves with what was chosen;
 * closing it is "not now".
 */
function welcomeWindow() {
  return new Promise((resolve) => {
    const w = new BrowserWindow({
      width: 560, height: 420, resizable: false, minimizable: false, maximizable: false, fullscreenable: false,
      titleBarStyle: "hidden", backgroundColor: "#181615", show: false, center: true, title: "Welcome to Forge AI",
      webPreferences: { preload: path.join(__dirname, "welcome-preload.cjs"), contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    let settled = false;
    const done = (c) => {
      if (settled) return;
      settled = true;
      ipcMain.removeListener("welcome:choice", onChoice);
      resolve(c);
      if (!w.isDestroyed()) w.close();
    };
    const onChoice = (e, c) => { if (e.sender === w.webContents) done({ move: Boolean(c?.move), never: Boolean(c?.never) }); };
    ipcMain.on("welcome:choice", onChoice);
    w.on("closed", () => done({ move: false, never: false }));
    w.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    w.webContents.on("will-navigate", (e) => e.preventDefault());
    w.once("ready-to-show", () => { w.show(); w.focus(); });
    w.loadFile(path.join(__dirname, "welcome.html"));
  });
}

function moveToApplications() {
  try {
    return app.moveToApplicationsFolder({
      conflictHandler: (kind) => {
        // An older copy in Applications is replaced. One that is running there right now is
        // left alone: quit it first, then move this one.
        if (kind === "existsAndRunning") {
          dialog.showMessageBoxSync({ type: "info", message: "Forge AI is already open from Applications.", detail: "Quit the copy that is open from Applications, then try again." });
          return false;
        }
        return true;
      },
    });
  } catch (e) {
    dialog.showErrorBox("Forge AI", `Forge AI couldn't move itself: ${e instanceof Error ? e.message : String(e)}. Drag it into your Applications folder instead.`);
    return false;
  }
}

app.whenReady().then(() => {
  protocol.handle(preview.SCHEME, (req) => {
    const r = preview.respond(req.url);
    return new Response(r.body, { status: r.status, headers: r.headers });
  });
  settings = loadSettings();
  agentLog.load(root());
  contacts.load(root());
  // Sharing survives a restart when it was left on, so another machine or app
  // does not silently lose its endpoint.
  void restartShare();
  updater.cleanupOldBundles();
  secrets.load(root());
  memory.load(root());
  skills.load(root());
  providerState.load(root());
  connectors.load(root());
  // The renderer is a file:// page; let it read the loopback engine's streamed replies.
  session.defaultSession.webRequest.onHeadersReceived({ urls: ["http://127.0.0.1/*"] }, (d, cb) => {
    const h = d.responseHeaders || {};
    for (const k of Object.keys(h)) if (k.toLowerCase().startsWith("access-control-")) delete h[k];
    h["Access-Control-Allow-Origin"] = ["*"]; h["Access-Control-Allow-Headers"] = ["*"]; h["Access-Control-Allow-Methods"] = ["GET, POST, OPTIONS"];
    cb({ responseHeaders: h, statusLine: d.method === "OPTIONS" ? "HTTP/1.1 204 No Content" : d.statusLine });
  });
  register();
  setAppMenu();
  // ⌘⌥F (Ctrl+Alt+F) from any app brings Forge AI to the front, the way the Claude app has its own key.
  try { globalShortcut.register("CommandOrControl+Alt+F", () => { const w = openWindow(); w?.show(); w?.focus(); app.focus?.({ steal: true }); }); } catch { /* taken by another app */ }
  claudeAccounts.load(root());
  roles.load(root());
  require("./claude-code.cjs").useAccounts(claudeAccounts);
  // Every window shows which account is in use, and says so when one ran out and the next took over.
  claudeAccounts.onChange(() => everyone.webContents.send("claude://accounts", claudeAccounts.list()));
  require("./claude-code.cjs").onSwitched(({ from, to }) => {
    const l = claudeAccounts.list().accounts;
    const name = (id) => l.find((a) => a.id === id)?.label || id;
    everyone.webContents.send("claude://switched", { from: name(from), to: name(to) });
  });
  void offerMoveToApplications();
  if (serverMode.wanted(process.argv, settings)) {
    // The server only: the menu bar icon, the engine and the shared address. No window until asked for.
    if (process.platform === "darwin") app.dock?.hide();
    void startTray();
  } else {
    win = createWindow();
    if (settings.server_mode) void startTray();
  }
  reminders.load(root(), (r, late) => {
    try {
      (win && !win.isDestroyed() ? win : everyone).webContents.send("reminder://fired", { reminder: r, late });
    } catch {
      /* the window may be gone; the notification already fired */
    }
  });
  reminders.schedule();
  app.on("activate", () => { if (windows.size === 0) openWindow(); });
});
/**
 * Closing the app stops lending this machine out.
 *
 * A worker left listening after the window closed would be a port on the
 * network belonging to a program the person believes they have quit.
 */
function stopWorker() {
  if (workerProc) {
    try { workerProc.kill(); } catch { /* already gone */ }
    workerProc = null;
  }
}
/** Closing the app closes the shell with it, and whatever it was running. */
function stopShell() {
  if (shellSession) { try { shellSession.stop(); } catch { /* already gone */ } }
  shellSession = null;
}
app.on("window-all-closed", () => {
  // Serving from the menu bar: closing the window leaves the server running.
  if (tray) return;
  stopEngine(); stopWorker(); stopShell(); reminders.stop(); app.quit();
});
app.on("will-quit", () => { try { globalShortcut.unregisterAll(); } catch { /* not ready */ } });
app.on("before-quit", () => { stopEngine(); stopWorker(); stopShell(); });
