/**
 * Monaco, the editor inside VS Code, set up for an app loaded from file://.
 *
 * Syntax colouring covers every language Monaco knows. The TypeScript, JSON,
 * CSS and HTML language services are left out at build time (see
 * vite.config.ts): they see one file at a time with none of the project's
 * packages, so they would mostly underline imports as missing. Real checking
 * is the terminal's job (`pnpm typecheck`, `tsc`, `ruff`), or Claude's.
 *
 * The one worker left (diffs, word highlights) is inlined as a blob: URL,
 * because a page loaded from file:// has an opaque origin and Chromium will
 * not start a worker from a file URL. The window's policy allows
 * `worker-src blob:` for this.
 */
import * as monaco from "monaco-editor";
import EditorWorker from "monaco-editor/editor/editor.worker?worker&inline";

(self as unknown as { MonacoEnvironment: monaco.Environment }).MonacoEnvironment = {
  getWorker() { return new EditorWorker(); },
};

/** Follows the app's light and dark theme. */
export function themeFor(dark: boolean) { return dark ? "vs-dark" : "vs"; }

export { monaco };
