/**
 * The PATH a person's own terminal would have.
 *
 * An app opened from the Finder or the Dock gets a bare PATH
 * (/usr/bin:/bin:/usr/sbin:/sbin), so tools installed by Homebrew, nvm, pyenv
 * or the GitHub CLI installer are "not found" even though they work in
 * Terminal. This asks the person's login shell once, at most a few seconds,
 * and merges what it says with the usual install locations. On Windows the
 * inherited PATH is already the person's own.
 */
const { execFile } = require("node:child_process");
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");

const MARK = "__FORGE_PATH__";
let cached = null;

function commonDirs(home = os.homedir()) {
  return [
    "/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin",
    path.join(home, ".local", "bin"), path.join(home, "bin"),
    path.join(home, ".cargo", "bin"), path.join(home, ".bun", "bin"),
    "/usr/bin", "/bin", "/usr/sbin", "/sbin",
  ];
}

/** Joins PATH lists, keeping the first occurrence of each folder. */
function mergePaths(...lists) {
  const seen = new Set();
  const out = [];
  for (const l of lists) {
    for (const d of String(l || "").split(path.delimiter)) {
      if (d && !seen.has(d)) { seen.add(d); out.push(d); }
    }
  }
  return out.join(path.delimiter);
}

function askShell(timeoutMs) {
  return new Promise((resolve) => {
    const sh = process.env.SHELL || "/bin/zsh";
    execFile(sh, ["-ilc", `printf '${MARK}%s${MARK}' "$PATH"`], { timeout: timeoutMs, env: { ...process.env, TERM: "dumb" } }, (err, stdout) => {
      const m = String(stdout || "").match(new RegExp(`${MARK}(.*?)${MARK}`));
      resolve(m ? m[1] : "");
    });
  });
}

/** Resolves once; later calls are instant. */
async function loginPath({ timeoutMs = 4000 } = {}) {
  if (cached) return cached;
  if (process.platform === "win32") return (cached = process.env.PATH || "");
  const fromShell = await askShell(timeoutMs);
  const existing = commonDirs().filter((d) => { try { return fs.statSync(d).isDirectory(); } catch { return false; } });
  return (cached = mergePaths(fromShell, process.env.PATH, existing.join(path.delimiter)));
}

/** process.env with the person's PATH. */
async function env(extra = {}) {
  return { ...process.env, PATH: await loginPath(), ...extra };
}

module.exports = { loginPath, env, mergePaths, commonDirs };
