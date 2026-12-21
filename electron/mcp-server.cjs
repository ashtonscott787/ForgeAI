/**
 * Forge AI as a tool for Claude or ChatGPT.
 *
 * This is a Model Context Protocol server. Point Claude Code, the Claude
 * desktop app or ChatGPT's developer mode at it and they can hand work to the
 * model on this machine instead of doing it themselves — which is the point:
 * a question answered here costs nothing against a subscription's limits and
 * never leaves the computer.
 *
 * It runs on its own. The Forge AI window does not have to be open; this
 * starts its own copy of the engine from the installed app, uses a model
 * already downloaded, and stops it again when the conversation ends.
 *
 *   node electron/mcp-server.cjs
 *
 * In Claude Code:
 *   claude mcp add forge-ai -- node "/Applications/Forge AI.app/Contents/Resources/app.asar/electron/mcp-server.cjs"
 *
 * Overrides, for a development checkout or an unusual install:
 *   FORGE_ENGINE_DIR   where llama-server lives
 *   FORGE_MODELS_DIR   where the .gguf files live
 *   FORGE_MODEL        which model file to use by default
 */
const fs = require("node:fs");
const os = require("node:os");
const net = require("node:net");
const path = require("node:path");
const http = require("node:http");
const https = require("node:https");
const { spawn } = require("node:child_process");
const env = require("./environment.cjs");

const reasoning = require("./reasoning.cjs");
const hardware = require("./hardware.cjs");
const engineArgs = require("./engine-args.cjs");
const chunking = require("./chunking.cjs");

/** The context the engine was actually given, for the length check below. */
const settingsContext = (machine) => machine.tier_settings.context;

const PROTOCOL = "2025-06-18";
const NAME = "forge-ai";

// ── where things are ────────────────────────────────────────
function userData() {
  const n = "Forge AI";
  if (process.platform === "darwin") return path.join(os.homedir(), "Library", "Application Support", n);
  if (process.platform === "win32") return path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), n);
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), n);
}

const modelsDir = () => process.env.FORGE_MODELS_DIR || path.join(userData(), "models");
const dataDir = () => process.env.FORGE_DATA_DIR || userData();

// ── knowledge packs, read only ──────────────────────────────
// The packs the app keeps (one JSON file each in knowledge/). This server only
// reads them: importing, editing and switching packs on stay in the app.
function packs() {
  const dir = path.join(dataDir(), "knowledge");
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => /^[a-f0-9]{8,32}\.json$/i.test(f)); } catch { return []; }
  return files.map((f) => {
    try {
      const p = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
      return p && Array.isArray(p.chunks) ? p : null;
    } catch { return null; }
  }).filter(Boolean);
}

function activePackIds() {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(dataDir(), "settings.json"), "utf8"));
    return Array.isArray(s.knowledge_active) ? s.knowledge_active : [];
  } catch { return []; }
}

function engineDir() {
  if (process.env.FORGE_ENGINE_DIR) return process.env.FORGE_ENGINE_DIR;
  // Inside the packaged app this file sits in Resources/app.asar/electron,
  // and the engine is its sibling in Resources.
  const packaged = path.resolve(__dirname, "..", "..", "engine");
  if (fs.existsSync(packaged)) return packaged;
  return path.resolve(__dirname, "..", "engine-dev");
}

const serverBin = () => path.join(engineDir(), process.platform === "win32" ? "llama-server.exe" : "llama-server");

const isProjector = (f) => /^mmproj[-.]/i.test(f) || /[-.]mmproj[-.]/i.test(f);

function models() {
  const d = modelsDir();
  if (!fs.existsSync(d)) return [];
  return fs.readdirSync(d)
    .filter((f) => f.endsWith(".gguf") && !isProjector(f))
    .map((f) => ({ file: f, bytes: fs.statSync(path.join(d, f)).size }))
    .sort((a, b) => a.file.localeCompare(b.file));
}

/** One completion, for the internal passes of a long read. */
async function askOnce(e, file, messages, maxTokens) {
  const fields = reasoning.requestFields(file, maxTokens);
  const r = await postJson(`http://127.0.0.1:${e.port}/v1/chat/completions`, {
    messages, ...fields, temperature: 0.2, stream: false,
  }, 600_000, e.key);
  const choice = r && r.choices && r.choices[0];
  const text = choice && choice.message && typeof choice.message.content === "string" ? choice.message.content : "";
  return reasoning.stripStrayThink(text).trim();
}

// ── the engine ──────────────────────────────────────────────
const freePort = () => new Promise((res, rej) => {
  const s = net.createServer();
  s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); });
  s.on("error", rej);
});

let engine = null; // { proc, port, file }

/**
 * The machine as the engine's command line needs it: the tier's settings with
 * the GPU layers filled in, as the window works them out (electron/main.cjs).
 * describeMachine alone has no tier_settings, and planEngine read
 * tier_settings.context from it, so forge_ask failed before the engine started.
 * A tier chosen by hand in the app's settings is honoured here too.
 */
function machineForEngine(m = hardware.describeMachine()) {
  let override = null;
  try {
    const s = JSON.parse(fs.readFileSync(path.join(dataDir(), "settings.json"), "utf8"));
    override = s.tier_override ? hardware.tierById(s.tier_override) : null;
  } catch { /* no settings yet */ }
  const tier = hardware.settingsFor(override || hardware.tierById(m.tier), m.accelerated);
  return {
    ...m,
    gpu_name: m.gpu?.name,
    gpu_kind: m.gpu?.kind,
    tier_is_override: Boolean(override),
    tier_settings: tier,
  };
}

async function engineFor(file) {
  if (engine && engine.file === file) return engine;
  if (engine) stopEngine();
  const bin = serverBin();
  if (!fs.existsSync(bin)) throw new Error(`The engine is not where this expected it: ${bin}. Set FORGE_ENGINE_DIR.`);
  const model = path.join(modelsDir(), path.basename(file));
  if (!fs.existsSync(model)) throw new Error(`No such model: ${file}. Ask for forge_models to see what is here.`);

  const port = await freePort();
  // Its own key, made fresh here, for the same reason the app's engine has
  // one: 127.0.0.1 keeps other machines out and other programs on this one
  // in, and the engine answers any origin that asks.
  const key = require("node:crypto").randomBytes(24).toString("hex");
  // The same builder the window uses. This used to assemble its own command
  // line with a fixed --ctx-size 4096 and nothing else, so a ten-thousand
  // token prompt through Claude Code failed against a context a sixth the
  // size the window would have given it.
  const machine = machineForEngine();
  const plan = engineArgs.planEngine({
    modelPath: model,
    port,
    settings: {},
    machine,
    apiKey: key,
  });
  const proc = spawn(bin, [...plan.all, "--no-webui"], {
    cwd: engineDir(),
    windowsHide: true,
    stdio: ["ignore", "ignore", "pipe"],
    env: { ...process.env, PATH: engineDir() + path.delimiter + (process.env.PATH || "") },
  });
  let stderr = "";
  proc.stderr.on("data", (d) => { stderr = (stderr + d).slice(-4000); });
  proc.on("exit", () => { if (engine && engine.proc === proc) engine = null; });

  const deadline = Date.now() + 120_000;
  for (;;) {
    if (proc.exitCode !== null) throw new Error(`The engine stopped while starting.\n${stderr.trim().split("\n").slice(-6).join("\n")}`);
    if (Date.now() > deadline) { proc.kill("SIGKILL"); throw new Error("The engine did not become ready within two minutes."); }
    const ok = await new Promise((r) => {
      // /health needs no key; everything else does.
      const req = http.get(`http://127.0.0.1:${port}/health`, (res) => { res.resume(); r(res.statusCode === 200); });
      req.on("error", () => r(false));
      req.setTimeout(1500, () => { req.destroy(); r(false); });
    });
    if (ok) break;
    await new Promise((r) => setTimeout(r, 400));
  }
  engine = {
    proc, port, file: path.basename(file), key,
    context: Number(settingsContext(machine)),
    mine: true,
  };
  return engine;
}

function stopEngine() {
  if (!engine) return;
  try { engine.proc.kill(); } catch { /* already gone */ }
  engine = null;
}

function postJson(url, body, timeoutMs = 600_000, key = "") {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const data = JSON.stringify(body);
    const req = http.request({
      hostname: u.hostname, port: u.port, path: u.pathname, method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(data),
        ...(key ? { authorization: `Bearer ${key}` } : {}),
      },
    }, (res) => {
      let out = "";
      res.on("data", (c) => { out += c; });
      res.on("end", () => {
        try { resolve(JSON.parse(out)); } catch { reject(new Error(`The engine answered with something that is not JSON: ${out.slice(0, 200)}`)); }
      });
    });
    req.on("error", reject);
    req.setTimeout(timeoutMs, () => { req.destroy(new Error("The engine took too long to answer.")); });
    req.end(data);
  });
}

const getJson = (url) => new Promise((resolve, reject) => {
  const req = https.get(url, { headers: { accept: "application/json" } }, (res) => {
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

// ── the tools ───────────────────────────────────────────────
const TOOLS = [
  {
    name: "forge_ask",
    description:
      "Put a question or a piece of work to the language model running on this computer. "
      + "Use it to spend local compute instead of your own context or usage allowance: summarising, drafting, "
      + "rewriting, classifying, extracting, answering from text you paste in. The model is small, so prefer it "
      + "for bounded work and keep the hardest reasoning for yourself. Nothing sent here leaves the machine.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "What the local model should do." },
        system: { type: "string", description: "Optional instruction about how to answer." },
        model: { type: "string", description: "A file name from forge_models. Defaults to the only model, or FORGE_MODEL." },
        max_tokens: { type: "integer", description: "Upper bound on the length of the ANSWER, in tokens. Default 1024. A model that thinks before answering is given room for that on top of this, so this number is what you get back." },
        temperature: { type: "number", description: "0 for the same answer every time, higher for more variety. Default 0.7." },
        strict: { type: "boolean", description: "When true, an answer that had to be cut off at the limit is returned as an error instead of as a partial answer with a note. Default false." },
      },
      required: ["prompt"],
    },
  },
  {
    name: "forge_knowledge",
    description:
      "Search the knowledge packs on this computer (documents and code imported into Forge AI) and return the "
      + "passages that best match, each with the file it came from. Works offline. With no pack named, searches "
      + "the packs switched on in Forge AI, or every pack if none is. Use forge_knowledge with no query to list the packs.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "What to look for, in plain words or identifiers." },
        pack: { type: "string", description: "Only packs whose name contains this, e.g. \"Lookout\"." },
        k: { type: "integer", description: "How many passages to return. Default 6, at most 20." },
      },
    },
  },
  {
    name: "forge_models",
    description: "List the language models downloaded on this computer, with their file names and sizes.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "forge_machine",
    description: "Describe the computer this is running on: operating system, processor, cores, memory, uptime.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "forge_now",
    description: "The current date, time, weekday and time zone on this computer.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "forge_weather",
    description:
      "Current weather for a latitude and longitude. Forge AI never looks up where the user is; "
      + "coordinates must be supplied. This is the only tool here that uses the network.",
    inputSchema: {
      type: "object",
      properties: {
        lat: { type: "number" },
        lon: { type: "number" },
        label: { type: "string", description: "What to call the place in the answer." },
      },
      required: ["lat", "lon"],
    },
  },
];

function defaultModel() {
  if (process.env.FORGE_MODEL) return process.env.FORGE_MODEL;
  const list = models();
  if (!list.length) throw new Error("No models are downloaded. Open Forge AI and download one first.");
  return list[0].file;
}

async function call(name, args = {}) {
  switch (name) {
    case "forge_knowledge": {
      const knowledge = require("./knowledge.cjs");
      const all = packs();
      if (!all.length) return "No knowledge packs are on this computer. Import one in Forge AI › Knowledge.";
      const query = String(args.query ?? "").trim();
      if (!query) return all.map((p) => `${p.name} — ${p.documents?.length ?? 0} files, ${p.chunks.length} passages`).join("\n");
      const named = args.pack ? String(args.pack).toLowerCase() : "";
      const active = new Set(activePackIds());
      let use = named ? all.filter((p) => String(p.name).toLowerCase().includes(named))
        : all.filter((p) => active.has(p.id));
      if (!named && !use.length) use = all;
      if (!use.length) return `No pack's name contains "${args.pack}".`;
      const k = Math.min(20, Math.max(1, Number(args.k) || 6));
      const hits = use.flatMap((p) => knowledge.search(p, query, k).map((h) => ({ ...h, pack: p.name })));
      hits.sort((a, b) => b.score - a.score);
      const top = hits.slice(0, k);
      if (!top.length) return "Nothing in those packs matches. Try other words, or the exact name of a file or function.";
      return top.map((h) => `── ${h.document} (${h.pack})\n${h.text}`).join("\n\n");
    }
    case "forge_models": {
      const list = models();
      if (!list.length) return "No models are downloaded on this computer yet.";
      return list.map((m) => `${m.file} — ${(m.bytes / 1024 ** 3).toFixed(2)} GB`).join("\n");
    }
    case "forge_machine": {
      const m = env.machine();
      return Object.entries(m).map(([k, v]) => `${k.replace(/_/g, " ")}: ${v}`).join("\n");
    }
    case "forge_now": {
      const t = env.now();
      return `${t.date}, ${t.time} (${t.timezone}, UTC${t.utc_offset})`;
    }
    case "forge_weather": {
      const w = await env.weather({ lat: args.lat, lon: args.lon, label: args.label }, getJson);
      if (!w.known) return w.why;
      return `${w.place}: ${w.description}, ${w.temperature_c}°C (feels like ${w.feels_like_c}°C), `
        + `humidity ${w.humidity_pct}%, wind ${w.wind_kmh} km/h`;
    }
    case "forge_ask": {
      const file = args.model || defaultModel();
      const e = await engineFor(file);
      const base = `http://127.0.0.1:${e.port}`;
      const prompt = String(args.prompt ?? "");
      const budgetAhead = reasoning.budgetFor(file, args.max_tokens);

      // How long it really is, from the engine's own vocabulary where it
      // will answer. The estimate is out by a few percent on prose and far
      // more on code, and the difference decides whether this works at all.
      const counted = await chunking.countTokens({ baseUrl: base, apiKey: e.key, text: prompt });
      const tokens = counted ?? chunking.estimateTokens(prompt);
      const room = e.context - budgetAhead.max_tokens;

      if (tokens > room) {
        const plan = chunking.planFor(prompt, e.context);
        if (!plan.needed || plan.parts.length < 2) {
          // One thing that will not fit is not a document to read in
          // pieces. The person gets the two numbers, not the engine's JSON.
          throw new Error(chunking.tooLong({ tokens, contextTokens: e.context, answerTokens: budgetAhead.max_tokens }));
        }
        const question = args.system ? `${args.system}\n\n${"Answer the request above."}` : "Summarise what matters here.";
        const notes = [];
        for (let i = 0; i < plan.parts.length; i++) {
          const part = await askOnce(e, file, [{ role: "user", content: chunking.mapPrompt(question, plan.parts[i], i, plan.parts.length) }], 700);
          notes.push(part);
        }
        const joined = await askOnce(e, file, [{ role: "user", content: chunking.reducePrompt(question, notes) }], budgetAhead.answer_tokens);
        return [
          { type: "text", text: joined },
          { type: "text", text: `That prompt was about ${tokens.toLocaleString()} tokens, past this model's ${e.context.toLocaleString()}-token window, so it was read in ${plan.parts.length} parts and answered from the notes.` },
        ];
      }

      const messages = [];
      if (args.system) messages.push({ role: "system", content: String(args.system) });
      messages.push({ role: "user", content: prompt });
      // A reasoning model needs room to think and then answer. Asked for
      // 1024 tokens flat, the shipped R1 distill spent all of them thinking
      // and returned an empty string, which this tool passed on as the
      // answer.
      // The caller's limit is a limit on the answer. Room for thinking is
      // added on top of it, never instead of it: multiplying the caller's
      // number by four and taking a floor of 3072 turned max_tokens: 20
      // into roughly six hundred tokens ending mid-word.
      const fields = reasoning.requestFields(file, args.max_tokens);
      const budget = reasoning.budgetFor(file, args.max_tokens);
      const body = {
        messages,
        ...fields,
        temperature: Number.isFinite(args.temperature) ? args.temperature : 0.7,
        stream: false,
      };
      const r = await postJson(`http://127.0.0.1:${e.port}/v1/chat/completions`, body, 600_000, e.key);

      const choice = r && r.choices && r.choices[0];
      if (!choice) throw new Error(`The engine answered in an unexpected shape: ${JSON.stringify(r).slice(0, 300)}`);
      const message = choice.message || {};
      // A closing tag for a block that never opened, which the engine emits
      // when the thinking is ended before it starts.
      const raw = reasoning.stripStrayThink(typeof message.content === "string" ? message.content : "");
      // Whether the budget was honoured is read from the reply, not from
      // the absence of an error. An engine that does not know the field
      // ignores it and returns 200, so "no error" said nothing at all —
      // which is why the note it was meant to trigger never appeared.
      const honoured = reasoning.budgetHonoured({
        reasoning: message.reasoning_content,
        budget: fields[reasoning.BUDGET_FIELD],
      });
      // Never hand back an empty string as though it were an answer.
      const why = reasoning.explainEmpty({
        content: raw,
        reasoning: message.reasoning_content,
        finishReason: choice.finish_reason,
        modelLabel: file,
        maxTokens: budget.answer_tokens,
      });
      if (why) throw new Error(why);

      // Held to the length asked for whatever the engine did with the
      // budget, then reported if it had to be cut.
      const capped = reasoning.capAnswer(raw.trim(), budget.answer_tokens);
      const note = capped.cut
        ? `Answer was cut off at the ${budget.answer_tokens}-token limit.`
        : reasoning.explainTruncated({
          content: raw,
          finishReason: choice.finish_reason,
          answerTokens: budget.answer_tokens,
        });

      if (!note) return capped.text;
      // strict: true is for a caller that would rather fail than act on
      // half an answer. Everyone else gets the text and the warning.
      if (args.strict === true) throw new Error(`${note} Ask for more tokens, or set strict to false to receive the partial answer.`);
      return [
        { type: "text", text: capped.text },
        {
          type: "text",
          text: note
            + (budget.reasoning && honoured === false
              ? " (This engine ignored the thinking budget, so it thought for longer than asked and the limit was applied to the reply here instead.)"
              : ""),
        },
      ];
    }
    default:
      throw new Error(`No such tool: ${name}`);
  }
}

// ── the protocol ────────────────────────────────────────────
function handle(msg) {
  const { id, method, params } = msg;
  if (method === "initialize") {
    return {
      protocolVersion: PROTOCOL,
      capabilities: { tools: {} },
      serverInfo: { name: NAME, version: require("../package.json").version },
      instructions:
        "Forge AI runs a language model on this computer. Hand it work with forge_ask to spend local "
        + "compute rather than your own allowance, and nothing you send it leaves the machine.",
    };
  }
  if (method === "tools/list") return { tools: TOOLS };
  if (method === "ping") return {};
  if (method === "tools/call") {
    return call(params && params.name, (params && params.arguments) || {}).then(
      // A tool may answer with several content items — an answer and a note
      // that it was cut off, say — rather than only a string.
      (out) => ({
        content: Array.isArray(out)
          ? out.map((item) => (item && item.type ? item : { type: "text", text: String(item) }))
          : [{ type: "text", text: String(out) }],
      }),
      // A failed tool is reported to the caller as a result it can read and
      // act on, not as a protocol error, which is what the specification asks
      // for and what lets the model try something else.
      (e) => ({ content: [{ type: "text", text: e.message }], isError: true }),
    );
  }
  if (typeof id === "undefined") return undefined; // a notification
  const err = new Error(`Unknown method: ${method}`);
  err.code = -32601;
  throw err;
}

function serve(input = process.stdin, output = process.stdout) {
  let buf = "";
  const send = (o) => output.write(JSON.stringify(o) + "\n");
  input.setEncoding("utf8");
  input.on("data", (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch {
        send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
        continue;
      }
      let out;
      try { out = handle(msg); } catch (e) {
        if (typeof msg.id !== "undefined") send({ jsonrpc: "2.0", id: msg.id, error: { code: e.code || -32603, message: e.message } });
        continue;
      }
      if (out === undefined) continue;
      Promise.resolve(out).then(
        (result) => { if (typeof msg.id !== "undefined") send({ jsonrpc: "2.0", id: msg.id, result }); },
        (e) => { if (typeof msg.id !== "undefined") send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: e.message } }); },
      );
    }
  });
  input.on("end", () => { stopEngine(); });
  for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { stopEngine(); process.exit(0); });
}

module.exports = { TOOLS, handle, call, serve, models, modelsDir, engineDir, stopEngine, machineForEngine };

if (require.main === module) serve();
