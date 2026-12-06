#!/usr/bin/env node
/**
 * Make node-pty's macOS helper executable.
 *
 * node-pty starts every terminal through a small program, `spawn-helper`,
 * shipped in its prebuilds. Its own install script marks it executable, but
 * pnpm does not run dependency install scripts unless they are approved, and
 * approving this one would also let it fall back to compiling from source.
 * Without the executable bit every terminal fails with "posix_spawnp failed",
 * and electron-builder copies the file as it finds it, so a packaged app would
 * ship broken too.
 *
 * Runs after `pnpm install`. `--check` reports instead of fixing, and exits 1
 * if a helper is not executable, so a build can refuse.
 */
const fs = require("node:fs");
const path = require("node:path");

function helpers(root = path.join(__dirname, "..")) {
  let base;
  try {
    base = path.dirname(require.resolve("node-pty/package.json", { paths: [root] }));
  } catch {
    return [];
  }
  const dir = path.join(base, "prebuilds");
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((d) => d.startsWith("darwin-"))
    .map((d) => path.join(dir, d, "spawn-helper"))
    .filter((f) => fs.existsSync(f));
}

const isExecutable = (f) => (fs.statSync(f).mode & 0o111) === 0o111;

function fix(root) {
  const fixed = [];
  for (const f of helpers(root)) {
    if (!isExecutable(f)) { fs.chmodSync(f, 0o755); fixed.push(f); }
  }
  return fixed;
}

if (require.main === module) {
  const check = process.argv.includes("--check");
  const bad = helpers().filter((f) => !isExecutable(f));
  if (check) {
    if (bad.length) {
      console.error(`node-pty helper not executable, terminals would fail:\n  ${bad.join("\n  ")}\nRun: node scripts/fix-pty.cjs`);
      process.exit(1);
    }
    console.log("node-pty helpers: executable");
  } else {
    const fixed = fix();
    console.log(fixed.length ? `node-pty: marked ${fixed.length} helper(s) executable` : "node-pty helpers: executable");
  }
}

module.exports = { helpers, fix, isExecutable };
