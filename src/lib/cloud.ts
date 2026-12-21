/**
 * Cloud models as they appear in the one model selector.
 *
 * A cloud model's value is `cloud:<provider>:<model id>`. Only models on a
 * connection's own list (from its last successful test, or typed in by hand)
 * are offered, so the selector cannot name a model the account cannot use.
 */
import type { ProviderId, ProviderStatus } from "./ipc";
import type { LocalModel } from "./models";

export const CLOUD_PREFIX = "cloud:";
export const PROVIDER_LABEL: Record<ProviderId, string> = {
  anthropic: "Anthropic (Claude)",
  openai: "OpenAI",
  google: "Google Gemini",
  mistral: "Mistral",
  groq: "Groq",
  openrouter: "OpenRouter",
  xai: "xAI (Grok)",
  deepseek: "DeepSeek",
  ollama: "Ollama",
  lmstudio: "LM Studio",
  claudecode: "Claude Code",
};
/** Same order as the shell's list in electron/providers.cjs. */
export const PROVIDER_ORDER: ProviderId[] = ["claudecode", "anthropic", "openai", "google", "mistral", "groq", "openrouter", "xai", "deepseek", "ollama", "lmstudio"];
/** Providers that run on this computer: a chat with them never leaves it. */
export const LOCAL_PROVIDERS: ProviderId[] = ["ollama", "lmstudio"];

/** The mark drawn beside a provider. Ones without a mark of their own get the generic one. */
export function providerMark(p: ProviderId): string {
  if (p === "claudecode") return "anthropic";
  if (p === "anthropic" || p === "openai" || p === "google" || p === "mistral" || p === "deepseek") return p;
  if (p === "openrouter") return "hf";
  return "generic";
}

export function cloudValue(provider: ProviderId, model: string): string {
  return `${CLOUD_PREFIX}${provider}:${model}`;
}

/** Splits a cloud value at the first colon after the provider. Model IDs may contain colons. */
export function parseCloud(value: string): { provider: ProviderId; model: string } | null {
  if (!value.startsWith(CLOUD_PREFIX)) return null;
  const rest = value.slice(CLOUD_PREFIX.length);
  const i = rest.indexOf(":");
  if (i < 0) return null;
  const provider = rest.slice(0, i);
  if (!(PROVIDER_ORDER as string[]).includes(provider)) return null;
  return { provider: provider as ProviderId, model: rest.slice(i + 1) };
}

/** Models a connection can actually use: its verified list plus manual IDs, without duplicates. */
export function usableModels(s: ProviderStatus): { id: string; label: string; manual: boolean }[] {
  const seen = new Set<string>();
  const out: { id: string; label: string; manual: boolean }[] = [];
  for (const m of s.models) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    out.push({ id: m.id, label: m.label, manual: false });
  }
  for (const id of s.manual) {
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id, label: id, manual: true });
  }
  return out;
}

/** Selector rows for every connected provider. Nothing is shown unless it was verified or typed in. */
export function cloudRows(statuses: ProviderStatus[]): LocalModel[] {
  const rows: LocalModel[] = [];
  for (const p of PROVIDER_ORDER) {
    const s = statuses.find((x) => x.provider === p);
    if (!s || !s.verified_at) continue;
    for (const m of usableModels(s)) {
      rows.push({
        value: cloudValue(p, m.id),
        name: m.label,
        family: `${PROVIDER_LABEL[p]} · ${p === "claudecode" ? "your Claude subscription" : LOCAL_PROVIDERS.includes(p) ? "this computer" : "cloud"}`,
        mark: providerMark(p),
        params: "API",
        iq: 0,
        tps: 0,
        // The API does not report context length here, so none is claimed.
        context: 0,
        bytes: 0,
        tag: undefined,
      });
    }
  }
  return rows;
}

/** Connection state in plain words. Saved credentials and verified connections are different things. */
export function connectionLabel(s: ProviderStatus): { text: string; tone: "ok" | "warn" | "bad" | "idle" } {
  if (!s.saved) return { text: "No key saved", tone: "idle" };
  if (s.keyless && !s.verified_at && !s.last_error) return { text: "Not checked yet · start it, then Test", tone: "idle" };
  if (s.last_error && !s.verified_at) return { text: "Key saved · last test failed", tone: "bad" };
  if (!s.verified_at) return { text: "Key saved · not verified yet", tone: "warn" };
  return { text: `Connected · ${usableModels(s).length} model${usableModels(s).length === 1 ? "" : "s"}`, tone: "ok" };
}
