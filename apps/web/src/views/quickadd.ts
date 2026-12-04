// Quick-add text in the editor: splitting it into plain and highlighted pieces, and keeping the
// ranges the user chose to leave as text in place while they type. Parsing itself is the
// domain's job (`parseQuickAdd`).

import type { Context, Span, Token, TokenKind } from "@taskies/wasm";
import type { Defaults } from "@web/components/Shell/ui";

/** A run of the text: plain, or a recognised token. */
export type Piece = { text: string; start: number; token?: Token };

/** The text as pieces in order; tokens must not overlap (the parser never returns overlaps). */
export function pieces(text: string, tokens: Token[]): Piece[] {
  const result: Piece[] = [];
  let at = 0;
  for (const token of [...tokens].sort((a, b) => a.start - b.start)) {
    if (token.start < at) continue;
    if (token.start > at) result.push({ text: text.slice(at, token.start), start: at });
    result.push({ text: text.slice(token.start, token.end), start: token.start, token });
    at = token.end;
  }
  if (at < text.length) result.push({ text: text.slice(at), start: at });
  return result;
}

/**
 * Moves ignored ranges along with an edit from `before` to `after`: ranges after the edit shift
 * by its length, ranges the edit touches are dropped.
 */
export function shiftIgnored(before: string, after: string, ignored: Span[]): Span[] {
  if (before === after || ignored.length === 0) return ignored;
  let prefix = 0;
  const shortest = Math.min(before.length, after.length);
  while (prefix < shortest && before[prefix] === after[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < shortest - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix++;
  }
  const editEnd = before.length - suffix;
  const delta = after.length - before.length;
  return ignored.flatMap((span) => {
    if (span.end <= prefix) return [span];
    if (span.start >= editEnd) return [{ start: span.start + delta, end: span.end + delta }];
    return [];
  });
}

const KIND_NAMES: Record<TokenKind, string> = {
  project: "Project",
  section: "Section",
  label: "Label",
  priority: "Priority",
  date: "Due date",
  time: "Due time",
  recurrence: "Repeat",
  start: "Start date",
};

/** What a highlight means, for its tooltip and accessible name. */
export function kindName(kind: TokenKind): string {
  return KIND_NAMES[kind];
}

/** The domain's context for a new task added from a view. */
export function toContext(defaults: Defaults): Context {
  return {
    projectId: defaults.projectId,
    sectionId: defaults.sectionId,
    labels: defaults.labels,
    date: defaults.date,
    priority: defaults.priority,
    undated: defaults.undated,
  };
}
