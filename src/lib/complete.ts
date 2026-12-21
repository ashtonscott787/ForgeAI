/**
 * One request to whichever model is chosen, local or cloud, returning the
 * whole reply. Used by the Code view, which needs an answer rather than a chat.
 *
 * A local value is a model file (or "auto", meaning the first installed); the
 * engine is started for it if it is not already running. A cloud value is
 * `cloud:<provider>:<model>` and goes through the main process, which holds the key.
 */
import { api } from "./ipc";
import { parseCloud } from "./cloud";
import { streamChat } from "./chat";

export interface CompleteOptions {
  system: string;
  user: string;
  maxTokens?: number;
  onToken?: (text: string) => void;
  signal?: AbortSignal;
  /** Told when the cloud model could not be reached and a model on this computer answered instead. */
  onOffline?: (from: string) => void;
}

let seq = 0;

export async function complete(value: string, installedFiles: string[], o: CompleteOptions): Promise<string> {
  let cloud = parseCloud(value);
  // Offline, a cloud model (Claude Code included) hands the work to a model here, when there is one.
  if (cloud && navigator.onLine === false && installedFiles.length) {
    o.onOffline?.(cloud.provider);
    cloud = null;
    value = "auto";
  }
  if (cloud) {
    const requestId = `code${Date.now().toString(36)}${(seq++).toString(36)}`;
    let out = "";
    const off = api.onProviderToken(({ requestId: rid, text }) => {
      if (rid !== requestId) return;
      out += text;
      o.onToken?.(text);
    });
    const cancel = () => void api.providerCancel(requestId).catch(() => undefined);
    o.signal?.addEventListener("abort", cancel);
    try {
      await api.providerStream({
        requestId,
        provider: cloud.provider,
        model: cloud.model,
        system: o.system,
        maxTokens: o.maxTokens ?? 8192,
        messages: [{ role: "user", content: o.user }],
      });
      return out;
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      if (out || !installedFiles.length || !/could not reach|could not be reached|did not finish in time/i.test(why)) throw e;
      o.onOffline?.(cloud.provider);
      value = "auto";
    } finally {
      o.signal?.removeEventListener("abort", cancel);
      void off.then((f) => f()).catch(() => undefined);
    }
  }

  const file = value && value !== "auto" ? value : installedFiles[0];
  if (!file) throw new Error("No model is downloaded. Get one in Models, or connect a cloud model in Settings.");
  const st = await api.ensureEngine(file);
  if (!st.base_url) throw new Error("The model did not start.");
  return new Promise<string>((resolve, reject) => {
    let out = "";
    const h = streamChat(
      st.base_url,
      [{ role: "system", content: o.system }, { role: "user", content: o.user }],
      {
        onToken: (t) => { out += t; o.onToken?.(t); },
        onDone: () => resolve(out),
        onError: (e) => (out ? resolve(out) : reject(new Error(e))),
      },
      st.api_key,
    );
    o.signal?.addEventListener("abort", () => { h.cancel(); resolve(out); });
  });
}
