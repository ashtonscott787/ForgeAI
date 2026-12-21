# Forge AI

A desktop app that runs open-weight AI models on your own computer. No account,
no cloud inference, no data leaving the machine. macOS and Windows.

## Download

| | |
| --- | --- |
| **macOS** (Apple Silicon) | [Forge-AI-macOS-arm64.dmg](https://github.com/ashtonscott787/ForgeAI/releases/latest/download/Forge-AI-macOS-arm64.dmg) |
| **Windows** (64-bit) | [Forge-AI-Windows-Setup.exe](https://github.com/ashtonscott787/ForgeAI/releases/latest/download/Forge-AI-Windows-Setup.exe) |

The links above always resolve to the newest release, currently **0.9.0**.

> **Use 0.5.3 or newer on macOS.** The 0.5.2 macOS build shipped an engine
> missing 104 library links, so no model would start — the error read
> `tried: …` with a temporary path. 0.5.3 fixes that, and the build now refuses
> to publish a macOS app whose engine cannot load. The Windows build was never
> affected.

**On macOS, open the disk image and drag Forge AI onto Applications.** The
window shows where. Neither build is code-signed, so macOS warns once on first
launch: right-click the app and choose Open. Opened from anywhere else (the disk
image, Downloads, an unzipped copy), Forge AI offers to move itself into
Applications, replacing any older copy there, so you never end up with two. On
Windows choose More info, then Run anyway. `site/download.html` is a download page with the
same links.

> **Status: 0.5.3, early.** Everything under *What works* has been built and
> exercised. For 0.5.3 specifically, a macOS runner installed the app into
> Applications and ran Gemma 2 2B Q4_K_M through the bundled engine to a real
> reply. What has *not* been checked on macOS is the app's own window and the
> in-app model download; those are exercised on Linux and in unit tests only.
> Everything under *Not built yet* is absent rather than stubbed.

## What works

- **Several Claude accounts, each signed in once.** Add each Claude account
  (Settings › Claude accounts) and Claude Code keeps every sign-in, in a config
  folder of its own. Switch from the title bar, or let Forge AI move to the next
  account when one reaches its plan's limit. A run that stopped before answering
  is asked again under the next account; half an answer never is.
- **Code like an editor.** Projects found in ~/code, ~/Code, ~/Developer and the
  like, opened with one click; a file tree, editor tabs (⌘S saves, and a file
  changed on disk since is never overwritten without asking), source control,
  history, GitHub, and a chat beside it marked Cloud or Local. One click opens
  the same project in VS Code, Cursor or the Claude app, and ⌘⌥F brings Forge AI
  back from anywhere.
- **As many windows as you like** (File › New Window, ⌘⇧N), each with its own
  chat, to spread across screens and desktops. Chats, settings and the Claude
  account stay in step between them.
- **Setting someone up.** Settings › People makes a setup file for a worker:
  *Ask questions*, *Developer (limited)* or full access, locked with a PIN, with
  the knowledge packs, agents, projects and connections (the Claude app, VS
  Code) you pick. They open it with File › Use a Setup File and sign in to
  Claude with their own account. The role is enforced for every command in the
  main process; it is guard rails for the people using it, not protection from
  someone who administers the computer.
- **Installs itself properly on a Mac.** The disk image shows where to drag it,
  and a copy opened from anywhere else offers to move itself into Applications,
  replacing an older copy, so there is never a second Forge AI.

- **Reminders** in plain language — "at 7pm", "in two hours", "every Friday at
  9am" — with native notifications, recurring schedules and snooze. A reminder
  due while the app is closed fires at the next launch and is marked late; the
  app cannot wake a sleeping machine and does not pretend otherwise.
- **Memory** the person controls. The model may propose a memory; only a person
  saves one. Pin, edit, forget, export and import. Pinned and recent memories
  go into the prompt, not the whole list.
- **Live web research** through Perplexity or Firecrawl with your own key. The
  model asks for a lookup mid-answer and gets back real results with sources,
  dates and a fetch time. No provider, no search — never an invented one.
- **Encrypted credentials.** Keys go into the OS key store via safeStorage; if
  that is unavailable the key is not saved at all. An integration reads
  Connected only after a real authenticated call has succeeded.
- **Updates itself.** Checks this repository's releases, shows what changed and
  how large the download is, verifies it against the release's SHA256SUMS.txt,
  and replaces the application in place. Integrity is checked, not authorship —
  neither build is signed, so anyone who can publish a release here can publish
  an update. Needs the repository (or a releases mirror) to be public; no token
  is embedded in the app.
- **Attachments.** PDF, DOCX, PPTX, XLSX, CSV, JSON, Markdown, HTML and source
  files are parsed and handed to the model. Office formats are unpacked without
  a dependency; PDFs go through pdf.js. A file that cannot be read says so
  rather than appearing to have been read. Documents larger than the context
  window are reduced by keyword relevance, not truncated from the top.
- **Measured response timing** under every answer: total from pressing Send,
  plus model loading, time to first token, tokens and tokens per second when
  expanded. Nothing on that panel is estimated.
- **Chat** with streaming replies, saved conversations, light and dark themes.
- **Cloud and local-server models** beside the downloaded ones, from your own key:
  Anthropic (Claude), OpenAI, Google Gemini, Mistral, Groq, OpenRouter, xAI (Grok)
  and DeepSeek, plus Ollama and LM Studio running on this computer, which take no
  key and keep the chat here. One table in `electron/providers.cjs`; all but
  Anthropic speak the OpenAI chat format.
- **Claude through your own subscription.** The Claude Code provider runs the
  Claude Code installed on this computer (the CLI, or the one inside the VS Code
  extension), signed in with your Claude Pro or Max plan or API key. Forge AI
  never sees that sign-in. In chat it answers as a model, with Claude Code's
  tools, settings and MCP servers switched off.
- **Offline, a local model takes over.** When a cloud model or Claude Code
  can't be reached, the message (or the coding task) goes to the best model
  installed here, and the reply says so.
- **Three chats side by side**, each its own conversation and model.
- **Code.** Open a git repository: its working tree with diffs, staging,
  discarding and committing (the model can write the message), history with
  each commit's patch, fetch, pull and push, and GitHub's pull requests and
  checks through `gh`. The coding assistant works two ways. Review each
  change: any model names the files it needs and writes edits, each shown as
  a diff and written only on Apply. Claude Code edits: your Claude Code works
  in the repository with file tools only (no shell, no web), and its edits
  appear in Changes to review.
- **Fourteen built-in assistants**: the five general ones plus Max (code), Ada
  (spreadsheets), Jules (SQL), Mia (meetings), Hana (plans), Grace
  (procedures), Luca (translation), Owen (teaching) and Ruby (marketing), each
  on the model it does best on.
- **A model server only.** Settings › Run as a model server (or `--server`):
  Forge AI lives in the menu bar with no window, keeps the model and its
  OpenAI-compatible address running, connects Claude, VS Code, Cursor and
  ChatGPT from the icon's menu, and can start when you log in. The full app
  opens from the same icon.
- **Use Forge AI from Claude, ChatGPT, VS Code or Cursor.** Settings › Connect
  writes Forge AI into that app's MCP list (VS Code's user `mcp.json`, under
  `servers`), touching nothing else in the file. Its tools hand work to the local
  model (`forge_ask`) and search your knowledge packs offline (`forge_knowledge`).
- **Local inference** through a bundled `llama-server` (llama.cpp `b12180`),
  bound to loopback on a free port. Metal on Apple Silicon; CPU on Windows.
- **Every GGUF model on Hugging Face.** The library has two tabs: a curated set
  across Qwen, Llama, Gemma, DeepSeek, Mistral, Phi, Granite and SmolLM, and a
  search over the whole of Hugging Face, filtered to repositories that publish
  GGUF files. Open any repository to see each quantization it offers with its
  real size and whether it fits your machine. Each download link is resolved from the Hugging Face repository at
  the moment you click Download, so a renamed upload cannot become a dead link.
  Downloads resume, check their SHA-256 when the repository publishes one, and
  refuse to start without the disk space.
- **Add from URL** for any GGUF file the catalogue does not list.
- **Automatic loading.** There is no Load button: sending a message starts the
  model if it is not already running, then sends. Idle models unload after 20
  minutes.
- **Auto model selection.** Picks among *installed* models by matching the
  request against each model's declared strengths and your free memory, and says
  which it chose and why. It never downloads anything and never calls out.
- **Hardware detection** drives the Recommended / Compatible / May be slow /
  Not enough memory labels. They come from measured memory, not guesses.
- **Live HTML preview.** Ask for a page and it renders in a sandboxed frame:
  Preview / Code / Split, three device widths, open in browser, export. The
  frame allows scripts and nothing else — no file access, no app access.
- **Interactive blocks.** A model can emit a `forge-ui` JSON block and get back
  real checkboxes, sliders, dropdowns and dates; your selections are sent as
  your next message. Validated against a strict schema, and anything malformed
  falls back to plain text. Small models mostly ignore the convention; 7B-class
  instruct models use it.
- **Email replies** render with separate copy buttons for recipients, subject
  and body.

## Not built yet

Email and calendar (next, over IMAP and CalDAV with an app-specific password, so
no OAuth application is needed), Google Workspace, Higgsfield, Zapier, agent
mode, computer control and terminal execution.

Machine clustering, invitation links, lightweight remote compute workers and
distributed inference. The planner and capability model for placement exist in
`core/` with unit tests, and the app detects a Tailscale-style mesh address, but
no inference is distributed and the feature ships off. Vision and multi-file
projects are also absent.

Distributing a model across machines raises the memory ceiling. It does not make
a model smarter or faster, and over a high-latency link it is slower than one
machine. The planner refuses to split a model that already fits.

## Layout

| Path | What it is |
| --- | --- |
| `src/` | React + TypeScript frontend |
| `electron/` | Desktop shell: IPC, engine supervision, downloads, reminders, memory, secrets, research |
| `core/` | Rust: hardware profiling, placement planner, catalogue validation (unit-tested) |
| `src-tauri/` | Earlier Tauri shell, kept for the Rust core and the icons |
| `site/` | The marketing and download site, published to GitHub Pages |
| `.github/workflows/` | CI, the installer builds, and the site |

## Building

```
pnpm install
pnpm build                 # type-check + bundle the frontend
pnpm exec electron-builder --mac   # or --win, on that OS
```

The engine is not in this repository. The workflow downloads it from the
llama.cpp release into `engine/` before packaging; do the same locally.

Pushing a tag beginning with `v` builds both platforms and attaches the
installers to a draft release. That workflow has not completed a run yet.

## Licence

MIT, see `LICENSE`. Bundled llama.cpp is MIT. Each model carries its own licence,
shown on its card before you download it.
