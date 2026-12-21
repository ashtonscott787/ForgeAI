/**
 * Decides whether an IPC message came from the app's own page. Only the
 * bundled index.html, loaded from the local file system, may call forge:* handlers.
 * Anything else (a navigated page, an embedded frame, a future remote URL) is refused.
 */
const { pathToFileURL } = require("node:url");

function trustedUrl(url, appIndexPath) {
  try {
    const u = new URL(url);
    // Each window loads the page with exactly ?window=N&fresh=0|1. That query, and only that, is allowed.
    if (u.hash) return false;
    if (u.search && !/^\?window=\d{1,4}&fresh=[01]$/.test(u.search)) return false;
    u.search = "";
    return u.protocol === "file:" && u.href === pathToFileURL(appIndexPath).href;
  } catch {
    return false;
  }
}

/** senderFrame is the frame that sent the message; it must be the main frame and the app page. */
function isTrustedSender(event, appIndexPath) {
  const frame = event && event.senderFrame;
  if (!frame || frame.parent !== null) return false;
  return trustedUrl(frame.url, appIndexPath);
}

module.exports = { isTrustedSender, trustedUrl };
