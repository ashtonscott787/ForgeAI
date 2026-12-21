/**
 * Forge AI as a model server only: no window, an icon in the menu bar (the
 * tray on Windows), the engine and the shared OpenAI-compatible address kept
 * running, and the connector for Claude, ChatGPT, VS Code and Cursor one click
 * away. The full app opens from the same icon whenever it is wanted.
 *
 * It starts this way when `server_mode` is on in settings, or with --server on
 * the command line (which is what "Start when I log in" uses).
 *
 * The menu is built by `menuFor(state)`, a plain function of what is true now,
 * so what it says can be tested without Electron.
 */

/** True when this launch should start as the server only. */
function wanted(argv, settings) {
  return (Array.isArray(argv) && argv.includes("--server")) || Boolean(settings && settings.server_mode);
}

/**
 * The menu, as Electron menu-template items with an `id` in place of a click
 * handler. The caller maps ids to actions.
 *
 * state: { serving, urls, error, model, models: [{file,label}], loginItem, connected: {claude, vscode, cursor} }
 */
function menuFor(state) {
  const s = state || {};
  const items = [];
  items.push({ label: s.serving ? "Forge AI · serving" : "Forge AI · not serving", enabled: false });
  if (s.serving && s.urls && s.urls[0]) {
    items.push({ label: `Address: ${s.urls[0]}`, enabled: false });
    items.push({ id: "copy-address", label: "Copy address" });
    items.push({ id: "copy-token", label: "Copy key" });
  } else if (s.error) {
    items.push({ label: String(s.error).slice(0, 80), enabled: false });
  }
  items.push({ label: s.model ? `Model: ${s.model}` : "No model running", enabled: false });
  const models = Array.isArray(s.models) ? s.models : [];
  if (models.length) {
    items.push({
      label: "Load a model",
      submenu: models.slice(0, 30).map((m) => ({ id: `model:${m.file}`, label: m.label || m.file, type: "radio", checked: m.file === s.modelFile })),
    });
  } else {
    items.push({ label: "No models downloaded: open Forge AI to get one", enabled: false });
  }
  if (s.model) items.push({ id: "unload", label: "Unload the model" });
  items.push({ type: "separator" });
  const c = s.connected || {};
  items.push({
    label: "Connect to",
    submenu: [
      { id: "connect:claude", label: "Claude Desktop", type: "checkbox", checked: Boolean(c.claude) },
      { id: "connect:vscode", label: "VS Code", type: "checkbox", checked: Boolean(c.vscode) },
      { id: "connect:cursor", label: "Cursor", type: "checkbox", checked: Boolean(c.cursor) },
      { id: "connect:chatgpt", label: "ChatGPT", type: "checkbox", checked: Boolean(c.chatgpt) },
      { type: "separator" },
      { id: "copy-claude-code", label: "Copy the Claude Code command" },
    ],
  });
  items.push({ type: "separator" });
  items.push({ id: "open", label: "Open Forge AI" });
  items.push({ id: "login", label: "Start when I log in", type: "checkbox", checked: Boolean(s.loginItem) });
  items.push({ id: "server-mode", label: "Start as server only", type: "checkbox", checked: Boolean(s.serverMode) });
  items.push({ type: "separator" });
  items.push({ id: "quit", label: "Quit Forge AI" });
  return items;
}

/** Turns a template with ids into one with click handlers. */
function bind(template, onAction) {
  return template.map((item) => {
    const out = { ...item };
    if (item.submenu) out.submenu = bind(item.submenu, onAction);
    if (item.id) out.click = () => onAction(item.id);
    return out;
  });
}

module.exports = { wanted, menuFor, bind };
