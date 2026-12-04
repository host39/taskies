// Task priorities as Todoist shows them: 1 is the highest and red, 4 is none and grey.

export type Priority = 1 | 2 | 3 | 4;

export const PRIORITIES: readonly { value: Priority; name: string }[] = [
  { value: 1, name: "Priority 1" },
  { value: 2, name: "Priority 2" },
  { value: 3, name: "Priority 3" },
  { value: 4, name: "Priority 4" },
];

/** A priority from stored data; anything out of range reads as 4 (none). */
export function toPriority(value: number): Priority {
  return value === 1 || value === 2 || value === 3 ? value : 4;
}

/** The CSS colour of a priority: a theme variable, or the default grey for none. */
export function priorityColor(value: number): string {
  const priority = toPriority(value);
  return priority === 4 ? "var(--faint)" : `var(--p${priority})`;
}

/** The short tag a picker button shows ("P1"), or the empty string for none. */
export function priorityTag(value: number): string {
  const priority = toPriority(value);
  return priority === 4 ? "" : `P${priority}`;
}
