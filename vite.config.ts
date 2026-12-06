import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

/**
 * The Code view's editor is Monaco with its syntax colouring for every
 * language, but without the TypeScript, JSON, CSS and HTML language services
 * or the language-server client. Those are the bulk of Monaco (the TypeScript
 * compiler alone is several megabytes), they need a worker each, and they see
 * one file at a time with none of the project's packages, so they mostly
 * underline imports as missing. Leaving them in also ran the build out of
 * memory on an 8 GB Mac. Each is replaced with an empty module.
 */
function slimMonaco(): Plugin {
  const STUB = "\0forge-monaco-stub";
  const heavy = /monaco-editor\/esm\/(vs\/languages\/features\/(typescript|json|css|html)\/register|external\/monaco-lsp-client\/out\/index)\.js$/;
  return {
    name: "forge-slim-monaco",
    enforce: "pre",
    async resolveId(source, importer, options) {
      if (!importer?.includes("monaco-editor")) return null;
      const r = await this.resolve(source, importer, { ...options, skipSelf: true });
      return r && heavy.test(r.id.split("?")[0]!.replace(/\\/g, "/")) ? STUB : null;
    },
    load(id) { return id === STUB ? "export {};" : null; },
  };
}

// Tauri serves the frontend from a fixed port in dev and from ../dist in release.
export default defineConfig({
  plugins: [react(), slimMonaco()],
  clearScreen: false,
  server: { port: 1420, strictPort: true, watch: { ignored: ["**/src-tauri/**"] } },
  base: "./",
  build: { target: "es2022", sourcemap: false },
});
