import type { ChatMessage } from "./chat";

export interface Conversation {
  id: string;
  title: string;
  messages: ChatMessage[];
  updated: number;
  /**
   * A temporary chat. Never written to storage and dropped as soon as it stops
   * being the open one, so closing the app or moving away ends it.
   */
  temporary?: boolean;
  /**
   * When a reply finished in a chat that was not on screen. Cleared the moment
   * the chat is opened. A model answering while you are on another page is
   * worth a mark: there is nothing else to tell you it happened.
   */
  unseen?: number;
  /**
   * Which workspace this chat belongs to. Absent means Personal: every chat
   * made before workspaces existed has no mark on it, and they belong
   * somewhere rather than nowhere.
   */
  space?: string;
  /**
   * The messages as they were before this chat was compacted, so compacting
   * can be undone. Cleared once another message is sent, because an undo that
   * silently discards what was said since would be worse than no undo.
   */
  before?: ChatMessage[];
}

export const KEY = "forge.conversations.v1";
/** Chats deleted in any window, by id and when, so another window does not write them back. */
const GONE = "forge.conversations.deleted.v1";

export function loadConversations(): Conversation[] {
  try {
    const raw = localStorage.getItem(KEY);
    const list = raw ? (JSON.parse(raw) as Conversation[]) : [];
    return Array.isArray(list) ? list.sort((a, b) => b.updated - a.updated) : [];
  } catch {
    return [];
  }
}

function loadGone(): Record<string, number> {
  try {
    const g = JSON.parse(localStorage.getItem(GONE) || "{}") as Record<string, number>;
    return g && typeof g === "object" ? g : {};
  } catch {
    return {};
  }
}

/** Records a chat as deleted, for every window. The newest 500 are kept. */
export function markDeleted(id: string) {
  try {
    const g = loadGone();
    g[id] = Date.now();
    const keep = Object.entries(g).sort((a, b) => b[1] - a[1]).slice(0, 500);
    localStorage.setItem(GONE, JSON.stringify(Object.fromEntries(keep)));
  } catch {
    /* storage unavailable */
  }
}

/**
 * Two lists of the same chats, as two windows hold them: each chat as it was
 * last changed in either, minus any deleted in either. Returns `mine` itself
 * when nothing differs, so a window that hears about its own write does nothing.
 */
export function mergeConversations(mine: Conversation[], stored: Conversation[], gone: Record<string, number> = loadGone()): Conversation[] {
  const byId = new Map(mine.map((c) => [c.id, c]));
  let changed = false;
  const out: Conversation[] = [];
  for (const c of mine) {
    if (gone[c.id] && !c.temporary) { changed = true; continue; }
    const s = stored.find((x) => x.id === c.id);
    if (s && s.updated > c.updated) { out.push({ ...s, before: c.before }); changed = true; } else out.push(c);
  }
  for (const s of stored) {
    if (byId.has(s.id) || gone[s.id]) continue;
    out.push(s);
    changed = true;
  }
  return changed ? out.sort((a, b) => b.updated - a.updated) : mine;
}

let lastWritten: string | null = null;

export function saveConversations(list: Conversation[]) {
  try {
    // `before` is a whole second copy of the conversation and only exists to
    // undo a compaction in this sitting, so it is not written to storage.
    // Merged with what is stored, so a second window's newer chats are kept, not overwritten.
    // Reading it back costs a parse of the whole history, so only when another window has written since.
    const cur = localStorage.getItem(KEY);
    const merged = cur === lastWritten ? list : mergeConversations(list, loadConversations());
    const keep = merged
      .filter((c) => c.messages.length > 0 && !c.temporary)
      .map(({ before: _before, ...c }) => c);
    const next = JSON.stringify(keep);
    if (cur !== next) localStorage.setItem(KEY, next);
    lastWritten = next;
  } catch {
    /* storage full or unavailable: history is a convenience, never fatal */
  }
}

export const newTempConversation = (space?: string): Conversation => ({
  ...newConversation(space),
  title: "Temporary chat",
  temporary: true,
});

export const newConversation = (space?: string): Conversation => ({
  id: Math.random().toString(36).slice(2) + Date.now().toString(36),
  title: "New chat",
  messages: [],
  updated: Date.now(),
  ...(space ? { space } : {}),
});

export const titleFrom = (text: string) => {
  const t = text.trim().replace(/\s+/g, " ");
  return t.length > 42 ? t.slice(0, 40) + "…" : t || "New chat";
};
