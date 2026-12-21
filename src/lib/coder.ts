/**
 * The coding assistant in the Code view: a model changes files in a repository,
 * and the person sees every change as a diff before any of it is written.
 *
 * Two steps, because a small model cannot hold a whole repository:
 *
 * 1. Plan. The model is given the task and the list of tracked files, and names
 *    the files it needs to read (at most MAX_FILES). Only names on the list are
 *    kept, so it cannot ask for a file that is not there.
 * 2. Edit. It is given those files and writes its changes as SEARCH/REPLACE
 *    blocks. Each block must match its file exactly once; one that does not is
 *    reported, never guessed at. A new file is a block with an empty SEARCH.
 *
 * Nothing here writes. The Code view shows each file's diff and writes it only
 * when the person presses Apply; git then shows it in the working tree.
 */

export const MAX_FILES = 8;
/** Characters of each file given to the model. Longer files are cut, and the model is told. */
export const FILE_CHARS = 24_000;

export interface Edit {
  path: string;
  search: string;
  replace: string;
}

export interface FileChange {
  path: string;
  before: string;
  after: string;
  created: boolean;
  /** Blocks that could not be placed, with why. The rest of the file's blocks still apply. */
  problems: string[];
}

export function planPrompt(task: string, files: string[]): { system: string; user: string } {
  const list = files.length > 3000 ? [...files.slice(0, 3000), `… and ${files.length - 3000} more`] : files;
  return {
    system:
      "You are a careful software engineer. You will be given a task and the list of files in a repository. "
      + `Reply with only the paths of the files you need to read to do the task, one per line, at most ${MAX_FILES}, `
      + "most important first. Include a file you will need to change, and one or two that show how similar code is written. "
      + "If the task needs a new file, also list the existing file closest to it. No other words.",
    user: `Task: ${task}\n\nFiles:\n${list.join("\n")}`,
  };
}

/** The file names in a plan reply that are really in the repository, in the model's order. */
export function parsePlan(reply: string, known: string[]): string[] {
  const set = new Set(known);
  const out: string[] = [];
  for (const raw of reply.split("\n")) {
    const p = raw.replace(/^[\s>*\-•\d.)`]+/, "").replace(/[`'",]+$/g, "").trim();
    if (p && set.has(p) && !out.includes(p)) out.push(p);
    if (out.length >= MAX_FILES) break;
  }
  return out;
}

export function editPrompt(task: string, files: { path: string; text: string }[], guidance = ""): { system: string; user: string } {
  const shown = files
    .map((f) => {
      const cut = f.text.length > FILE_CHARS;
      return `FILE: ${f.path}${cut ? ` (first ${FILE_CHARS} characters only)` : ""}\n\`\`\`\n${f.text.slice(0, FILE_CHARS)}\n\`\`\``;
    })
    .join("\n\n");
  return {
    system: [
      "You are a careful software engineer changing files in a repository. Follow the style of the code you are shown.",
      guidance ? `Rules for this repository:\n${guidance}` : "",
      "Write every change as one or more blocks in exactly this form:",
      "",
      "FILE: path/to/file.ext",
      "<<<<<<< SEARCH",
      "lines copied exactly from the file, enough to be unique",
      "=======",
      "the lines to put in their place",
      ">>>>>>> REPLACE",
      "",
      "The SEARCH part must match the file character for character, including indentation. Keep it short but unique.",
      "To create a new file, leave SEARCH empty and put the whole file in the replacement.",
      "Before the blocks, say in two or three sentences what you are changing and why. Do not repeat unchanged files.",
    ].filter(Boolean).join("\n"),
    user: `Task: ${task}\n\n${shown}`,
  };
}

const BLOCK = /FILE:\s*(.+?)\s*\n(?:```[^\n]*\n)?<{5,9} SEARCH\n([\s\S]*?)\n?={5,9}\n([\s\S]*?)\n?>{5,9} REPLACE/g;

export function parseEdits(reply: string): Edit[] {
  const out: Edit[] = [];
  for (const m of reply.matchAll(BLOCK)) {
    const p = m[1]!.replace(/^[`'"]+|[`'"]+$/g, "").trim();
    if (p) out.push({ path: p, search: m[2] ?? "", replace: m[3] ?? "" });
  }
  return out;
}

/** What the model said around the blocks: its explanation. */
export function explanation(reply: string): string {
  return reply.replace(BLOCK, "").replace(/```\s*```/g, "").trim();
}

function count(hay: string, needle: string): number {
  if (!needle) return 0;
  let n = 0;
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length)) n++;
  return n;
}

/**
 * Applies the blocks to the files' current text. `current` holds each file as it
 * is on disk, or null for a file that does not exist yet.
 */
export function applyEdits(current: Record<string, string | null>, edits: Edit[]): FileChange[] {
  const byPath = new Map<string, FileChange>();
  for (const e of edits) {
    let ch = byPath.get(e.path);
    if (!ch) {
      const before = current[e.path] ?? null;
      ch = { path: e.path, before: before ?? "", after: before ?? "", created: before === null, problems: [] };
      byPath.set(e.path, ch);
    }
    if (!e.search.trim()) {
      if (ch.after.trim() && !ch.created) {
        ch.problems.push("A block with an empty SEARCH would replace the whole of an existing file, so it was left out.");
      } else {
        ch.after = e.replace.endsWith("\n") ? e.replace : `${e.replace}\n`;
      }
      continue;
    }
    const n = count(ch.after, e.search);
    if (n === 1) {
      ch.after = ch.after.replace(e.search, () => e.replace);
    } else if (n === 0) {
      // Models often get trailing spaces wrong; try once with them trimmed from each line.
      const trim = (s: string) => s.split("\n").map((l) => l.trimEnd()).join("\n");
      const t = trim(ch.after);
      if (count(t, trim(e.search)) === 1) ch.after = t.replace(trim(e.search), () => e.replace);
      else ch.problems.push(`This text was not found in ${e.path}:\n${e.search.slice(0, 300)}`);
    } else {
      ch.problems.push(`This text appears ${n} times in ${e.path}, so where to change it is unclear:\n${e.search.slice(0, 300)}`);
    }
  }
  return [...byPath.values()];
}

export interface DiffLine {
  kind: "same" | "add" | "del" | "gap";
  text: string;
}

/**
 * A line diff for showing a change: the longest common subsequence, with
 * unchanged runs folded to `context` lines either side.
 */
export function lineDiff(before: string, after: string, context = 3): DiffLine[] {
  const a = before ? before.split("\n") : [];
  const b = after ? after.split("\n") : [];
  // Trim the common start and end first, so the table is only the changed middle.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length, endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const midA = a.slice(start, endA), midB = b.slice(start, endB);
  const rows: DiffLine[] = a.slice(0, start).map((t) => ({ kind: "same", text: t }));
  if (midA.length * midB.length > 4_000_000) {
    // Too big to align line by line: show it as removed then added.
    rows.push(...midA.map((t) => ({ kind: "del" as const, text: t })), ...midB.map((t) => ({ kind: "add" as const, text: t })));
  } else {
    const n = midA.length, m = midB.length;
    const L: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
      L[i]![j] = midA[i] === midB[j] ? L[i + 1]![j + 1]! + 1 : Math.max(L[i + 1]![j]!, L[i]![j + 1]!);
    }
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (midA[i] === midB[j]) { rows.push({ kind: "same", text: midA[i]! }); i++; j++; }
      else if (L[i + 1]![j]! >= L[i]![j + 1]!) rows.push({ kind: "del", text: midA[i++]! });
      else rows.push({ kind: "add", text: midB[j++]! });
    }
    while (i < n) rows.push({ kind: "del", text: midA[i++]! });
    while (j < m) rows.push({ kind: "add", text: midB[j++]! });
  }
  rows.push(...a.slice(endA).map((t) => ({ kind: "same" as const, text: t })));

  // Fold long unchanged runs.
  const out: DiffLine[] = [];
  const changed = rows.map((r) => r.kind !== "same");
  const near = (k: number) => {
    for (let d = -context; d <= context; d++) if (changed[k + d]) return true;
    return false;
  };
  let hidden = 0;
  rows.forEach((r, k) => {
    if (r.kind !== "same" || near(k)) {
      if (hidden) { out.push({ kind: "gap", text: `${hidden} unchanged line${hidden === 1 ? "" : "s"}` }); hidden = 0; }
      out.push(r);
    } else hidden++;
  });
  if (hidden) out.push({ kind: "gap", text: `${hidden} unchanged line${hidden === 1 ? "" : "s"}` });
  return out;
}

/** A unified-diff text (git's), split into lines with a kind each, for display. */
export function patchLines(patch: string): DiffLine[] {
  return patch.split("\n").map((t) => ({
    kind: t.startsWith("+") && !t.startsWith("+++") ? "add" : t.startsWith("-") && !t.startsWith("---") ? "del" : t.startsWith("@@") || t.startsWith("diff ") ? "gap" : "same",
    text: t,
  }));
}
