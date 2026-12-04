// Autocomplete for the filter query box: what the word at the caret could become (a project
// after `#` or `##`, a section after `/`, a label after `@`, or a keyword) and how picking a
// suggestion rewrites the query. It only looks at the word being typed; reading the whole query
// stays with the domain's `parseFilter`.

export type Suggestion = {
  /** What the list shows. */
  label: string;
  /** The text that replaces the word. */
  insert: string;
  /** A short hint after the label ("Project", "Due before a date"). */
  detail: string;
};

export type Completion = { start: number; end: number; items: Suggestion[] };

export type Names = { projects: string[]; sections: string[]; labels: string[] };

/** How many suggestions the list shows. */
export const SUGGESTION_LIMIT = 8;

const KEYWORDS: readonly [string, string][] = [
  ["today", "Due today"],
  ["tomorrow", "Due tomorrow"],
  ["yesterday", "Due yesterday"],
  ["overdue", "Past their due date"],
  ["no date", "Without a due date"],
  ["has date", "With a due date"],
  ["next 7 days", "Due this coming week"],
  ["this week", "Due Monday to Sunday"],
  ["next week", "Due next Monday to Sunday"],
  ["this month", "Due this calendar month"],
  ["due: ", "Due on a date"],
  ["due before: ", "Due before a date"],
  ["due after: ", "Due after a date"],
  ["created before: ", "Created before a date"],
  ["created after: ", "Created after a date"],
  ["modified before: ", "Changed before a date"],
  ["modified after: ", "Changed after a date"],
  ["p1", "Priority 1"],
  ["p2", "Priority 2"],
  ["p3", "Priority 3"],
  ["p4", "Priority 4"],
  ["no priority", "Priority 4"],
  ["no labels", "Without labels"],
  ["has labels", "With a label"],
  ["subtask", "Has a parent task"],
  ["parent", "Has subtasks"],
  ["has notes", "Notes are not blank"],
  ["completed", "Completed tasks"],
  ["open", "Open tasks"],
  ["search: ", "Title, notes or labels contain words"],
  ["recurring", "Tasks that repeat"],
  ["all", "Every task"],
];

const OPERATORS = "&|(),!";

/** `name` with the query language's special characters escaped (`R\&D`). */
export function escapeName(name: string): string {
  return name.replace(/[&|(),\\]/g, "\\$&");
}

function plain(text: string): string {
  return text.replace(/\\(.)/g, "$1");
}

function isOperator(query: string, index: number): boolean {
  const char = query[index];
  if (char === undefined || !OPERATORS.includes(char)) return false;
  let slashes = 0;
  for (let at = index - 1; at >= 0 && query[at] === "\\"; at -= 1) slashes += 1;
  return slashes % 2 === 0;
}

/** Where the word at `caret` starts and ends, without surrounding spaces. */
export function wordAt(query: string, caret: number): { start: number; end: number } {
  let start = caret;
  while (start > 0 && !isOperator(query, start - 1)) start -= 1;
  while (start < caret && /\s/.test(query[start] ?? "")) start += 1;
  let end = caret;
  while (end < query.length && !isOperator(query, end)) end += 1;
  while (end > caret && /\s/.test(query[end - 1] ?? "")) end -= 1;
  return { start, end };
}

function rank(names: string[], typed: string): string[] {
  const wanted = typed.toLowerCase();
  const unique = [...new Set(names)];
  const starts = unique.filter((name) => name.toLowerCase().startsWith(wanted));
  const contains = unique.filter(
    (name) => !name.toLowerCase().startsWith(wanted) && name.toLowerCase().includes(wanted)
  );
  return [...starts, ...contains].filter((name) => name.toLowerCase() !== wanted);
}

/** The suggestions for the word at `caret`, or `null` when there are none. */
export function complete(query: string, caret: number, names: Names): Completion | null {
  const { start, end } = wordAt(query, caret);
  const word = query.slice(start, caret);
  if (!word) return null;
  let items: Suggestion[];
  const prefix = word.startsWith("##")
    ? "##"
    : (["#", "/", "@"].find((sigil) => word.startsWith(sigil)) ?? "");
  if (prefix) {
    const typed = plain(word.slice(prefix.length));
    const [list, detail] =
      prefix === "/"
        ? [names.sections, "Section"]
        : prefix === "@"
          ? [names.labels, "Label"]
          : [
              ["Inbox", ...names.projects],
              prefix === "##" ? "Project and sub-projects" : "Project",
            ];
    items = rank(list, typed).map((name) => ({
      label: `${prefix}${name}`,
      insert: `${prefix}${escapeName(name)}`,
      detail,
    }));
  } else {
    const typed = word.toLowerCase().replace(/\s+/g, " ");
    items = KEYWORDS.filter(([keyword]) => keyword.startsWith(typed) && keyword !== typed).map(
      ([keyword, detail]) => ({ label: keyword.trim(), insert: keyword, detail })
    );
  }
  items = items.slice(0, SUGGESTION_LIMIT);
  return items.length ? { start, end, items } : null;
}

/** The query with the word replaced by a suggestion, and the caret after it. */
export function accept(
  query: string,
  completion: Completion,
  item: Suggestion
): { query: string; caret: number } {
  const before = query.slice(0, completion.start);
  const after = query.slice(completion.end);
  return { query: `${before}${item.insert}${after}`, caret: before.length + item.insert.length };
}
